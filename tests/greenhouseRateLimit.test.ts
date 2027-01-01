// tests/greenhouseRateLimit.test.ts
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  defaultSourceTiming, isGreenhouseCooldown, nextCooldown, noCooldown,
  retryAfterDelayMs, type GreenhouseCooldown
} from '../src/jobs/greenhouseCooldown.js';
import { WorkerInternalApiClient } from '../src/jobs/internalApiClient.js';
import { runCollectorPipeline } from '../src/jobs/runCollector.js';
import { GreenhouseSourceAdapter } from '../src/providers/sources/greenhouseSource.js';
import { SourceRateLimitError } from '../src/providers/sources/httpFetchHelper.js';
import { createWorkerApp, type WorkerEnv } from '../src/worker/index.js';
import { buildDailyReport, reportWindow } from '../src/worker/dailySearchReport.js';
import { InMemoryD1Database } from './helpers/inMemoryD1.js';

const start = Date.parse('2027-01-01T06:00:00Z');

function fixture() {
  let now = start;
  let state = noCooldown;
  const calls: Array<{ name: string; at: number }> = [];
  const statuses: Array<{ id: string; success: boolean; errorMessage?: string }> = [];
  const pruned: string[] = [];
  const finishes: Array<{ status: string; errorsCount: number; errorSummary: string }> = [];
  const sleeps: number[] = [];
  const saves: GreenhouseCooldown[] = [];
  const timing = {
    now: () => now,
    random: () => 0.5,
    sleep: async (ms: number) => { sleeps.push(ms); now += ms; }
  };
  const api = {
    acquireRunLock: async () => 'fixture',
    getSuppressedPatterns: async () => [],
    getGreenhouseCooldown: async () => state,
    setGreenhouseCooldown: async (value: GreenhouseCooldown) => { state = value; saves.push(value); },
    reportSourceStatus: async (detail: typeof statuses[number]) => { statuses.push(detail); },
    pruneSourceJobs: async (id: string) => { pruned.push(id); return { deleted: 0 }; },
    ingestJobsBatch: async () => ({ inserted: 0, updated: 0 }),
    claimPendingQueueBatch: async () => ({ items: [] }),
    getFeedbackSummary: async () => null,
    finishRunLock: async (detail: typeof finishes[number]) => { finishes.push(detail); }
  };
  const board = (name: string, replies: Array<string | null | number>) => new GreenhouseSourceAdapter({
    boardToken: name,
    companyDisplayName: name,
    fetchFn: async () => {
      calls.push({ name, at: now });
      const response = replies.shift();
      if (typeof response === 'number') return new Response('', { status: response });
      if (response === null) return new Response('', { status: 429 });
      if (typeof response === 'string') return new Response('', { status: 429, headers: { 'Retry-After': response } });
      return Response.json({ jobs: [{
        id: 1, title: 'Junior Frontend Developer',
        absolute_url: 'https://example.test/' + name,
        location: { name: 'Remote' }, content: 'React TypeScript frontend remote Ukraine'
      }] });
    }
  });
  const other = {
    sourceId: 'other', sourceName: 'Other', sourceType: 'api' as const,
    fetchLatestJobs: async () => { calls.push({ name: 'other', at: now }); return []; }
  };
  const run = (sources: Parameters<typeof runCollectorPipeline>[0]['sources']) =>
    runCollectorPipeline({ env: {}, apiClient: api as unknown as WorkerInternalApiClient, sources, sourceTiming: timing });
  return { run, board, other, api, timing, calls, statuses, sleeps, pruned, finishes, saves,
    advance(ms: number) { now += ms; } };
}

describe('Greenhouse shared rate limit', () => {
  it('reads delta seconds and HTTP dates, caps fallback backoff, treats invalid header as absent', async () => {
    assert.equal(retryAfterDelayMs(' 20 ', start), 20_000);
    assert.equal(retryAfterDelayMs(new Date(start + 60_000).toUTCString(), start), 60_000);
    assert.equal(retryAfterDelayMs(new Date(start - 60_000).toUTCString(), start), 0);
    for (const invalid of [null, '', '1.5', 'abc']) assert.equal(retryAfterDelayMs(invalid, start), null);
    assert.equal(retryAfterDelayMs('9999999999999999999999999', start), 8_640_000_000_000_000 - start);
    const t = fixture().timing;
    assert.equal(nextCooldown(noCooldown, null, t).untilMs - start, 22_500);
    assert.equal(nextCooldown({ untilMs: start, failures: 1 }, null, t).untilMs - start, 42_500);
    assert.equal(nextCooldown({ untilMs: start, failures: 5 }, null, t).untilMs - start, 300_000);
    assert.equal(nextCooldown(noCooldown, '0', t).untilMs - start, 1000);
    assert.equal(nextCooldown(noCooldown, '14400', t).untilMs - start, 14_400_000);
    assert.equal(isGreenhouseCooldown(noCooldown), true);
    for (const invalid of [null, {}, { failures: -1, untilMs: 1 }, { failures: 0, untilMs: 1 },
      { failures: 1, untilMs: -1 }, { failures: 6, untilMs: start }, { failures: 1, untilMs: 9e15 }]) {
      assert.equal(isGreenhouseCooldown(invalid), false);
    }
    await defaultSourceTiming.sleep(1);
  });

  it('preserves Retry-After header from the actual adapter', async () => {
    const b = fixture().board('epicgames', ['30']);
    await assert.rejects(b.fetchLatestJobs(), error => error instanceof SourceRateLimitError && error.retryAfter === '30');
  });

  it('continues other sources first, waits and retries once, then resumes deferred boards with pacing', async () => {
    const f = fixture();
    const result = await f.run([f.board('epicgames', ['5']), f.board('riotgames', []), f.other, f.board('remedy', [])]);
    assert.deepEqual(f.calls.map(c => c.name), ['epicgames', 'other', 'epicgames', 'riotgames', 'remedy']);
    assert.deepEqual(f.sleeps, [5000, 1000, 1000]);
    assert.equal(f.calls[2]!.at - f.calls[0]!.at, 5000);
    assert.equal(result.sourcesProcessed, 4);
    assert.equal(result.sourceFailures, 0);
    assert.equal(result.errorsCount, 0);
    assert.equal(result.jobsDiscovered, 3);
    assert.equal(f.statuses.length, 4);
    assert.ok(f.statuses.every(s => s.success));
    assert.deepEqual(f.pruned, ['greenhouse-epicgames', 'greenhouse-riotgames', 'greenhouse-remedy']);
    assert.deepEqual(f.saves, [{ untilMs: start + 5000, failures: 1 }, noCooldown]);
    assert.equal(f.finishes[0]!.status, 'completed');
  });

  it('stops the entire domain on the second 429, preserves vacancies and persists backoff', async () => {
    const f = fixture();
    const result = await f.run([f.board('epicgames', [null, null]), f.board('riotgames', []), f.other]);
    assert.deepEqual(f.calls.map(c => c.name), ['epicgames', 'other', 'epicgames']);
    assert.deepEqual(f.sleeps, [22_500]);
    assert.equal(result.sourcesProcessed, 3);
    assert.equal(result.sourceFailures, 2);
    assert.equal(result.errorsCount, 2);
    assert.equal(f.pruned.length, 0);
    assert.equal(f.statuses.filter(s => !s.success).length, 2);
    assert.match(f.finishes[0]!.errorSummary, /greenhouse-epicgames: HTTP 429/);
    assert.match(f.finishes[0]!.errorSummary, /greenhouse-riotgames: Отложен/);
    assert.equal(f.finishes[0]!.status, 'partial');
    assert.deepEqual(f.saves, [
      { untilMs: start + 22_500, failures: 1 },
      { untilMs: start + 65_000, failures: 2 }
    ]);
  });

  it('does not wait on a long Retry-After, honors it across separate collection runs', async () => {
    const f = fixture();
    const board = f.board('epicgames', [new Date(start + 4 * 3600_000).toUTCString()]);
    const sources = [board, f.board('riotgames', []), f.other];
    const first = await f.run(sources);
    assert.equal(first.errorsCount, 2);
    assert.equal(f.sleeps.length, 0);
    assert.deepEqual(f.calls.map(c => c.name), ['epicgames', 'other']);
    f.advance(3 * 3600_000);
    assert.equal((await f.run(sources)).errorsCount, 2);
    assert.equal(f.sleeps.length, 0);
    assert.deepEqual(f.calls.map(c => c.name), ['epicgames', 'other', 'other']);
    f.advance(1 * 3600_000);
    assert.equal((await f.run(sources)).errorsCount, 0);
    assert.deepEqual(f.calls.map(c => c.name), ['epicgames', 'other', 'other', 'epicgames', 'riotgames', 'other']);
    assert.deepEqual(f.saves.at(-1), noCooldown);
  });

  it('does not retry ordinary HTTP errors and does not slow the other sources', async () => {
    const f = fixture();
    const result = await f.run([f.board('epicgames', [503]), f.other, f.board('riotgames', [])]);
    assert.equal(result.errorsCount, 1);
    assert.deepEqual(f.calls.map(c => c.name), ['epicgames', 'other', 'riotgames']);
    assert.deepEqual(f.pruned, ['greenhouse-riotgames']);
    assert.equal(f.saves.length, 0);
  });

  it('fails closed for Greenhouse when persisted state is unavailable while other sources continue', async () => {
    for (const invalidState of [null, true]) {
      const f = fixture();
      f.api.getGreenhouseCooldown = async () => {
        if (invalidState) return { untilMs: NaN, failures: 0 };
        throw new Error('storage unavailable');
      };
      assert.equal((await f.run([f.board('epicgames', []), f.other])).errorsCount, 1);
      assert.deepEqual(f.calls.map(c => c.name), ['other']);
      assert.match(f.finishes[0]!.errorSummary, /хранилище паузы недоступно/);
    }
    const f = fixture();
    f.api.setGreenhouseCooldown = async () => { throw new Error('write failed'); };
    assert.equal((await f.run([f.board('epicgames', ['1']), f.board('riotgames', []), f.other])).errorsCount, 2);
    assert.deepEqual(f.calls.map(c => c.name), ['epicgames', 'other']);
    const afterRecovery = fixture();
    const save = afterRecovery.api.setGreenhouseCooldown;
    afterRecovery.api.setGreenhouseCooldown = async state => {
      if (!state.failures) throw new Error('clear failed');
      await save(state);
    };
    assert.equal((await afterRecovery.run([afterRecovery.board('epicgames', ['1']), afterRecovery.board('riotgames', []), afterRecovery.other])).errorsCount, 1);
    assert.deepEqual(afterRecovery.calls.map(c => c.name), ['epicgames', 'other', 'epicgames']);
    assert.deepEqual(afterRecovery.pruned, ['greenhouse-epicgames']);
  });

  it('keeps the cooldown in D1 behind the authenticated internal route; no write to unrelated settings', async () => {
    const db = new InMemoryD1Database();
    const env: WorkerEnv = {
      DB: db, TELEGRAM_BOT_TOKEN: 'test', TELEGRAM_ALLOWED_USER_ID: 'test',
      TELEGRAM_WEBHOOK_SECRET: 'test', INTERNAL_API_SECRET: 'internal-test'
    };
    const app = createWorkerApp();
    const baseUrl = 'https://fixture.test';
    const endpoint = baseUrl + '/internal/sources/greenhouse-cooldown';
    for (const method of ['GET', 'POST']) {
      assert.equal((await app.fetch(new Request(endpoint, { method }), env)).status, 401);
    }
    const client = new WorkerInternalApiClient({ baseUrl, internalApiSecret: 'internal-test',
      fetchFn: (url, init) => app.fetch(new Request(url, init), env) });
    assert.deepEqual(await client.getGreenhouseCooldown(), noCooldown);
    await assert.rejects(client.setGreenhouseCooldown({ failures: 6, untilMs: start }), /HTTP 400/);
    const value = { failures: 2, untilMs: start + 14_400_000 };
    await client.setGreenhouseCooldown(value);
    assert.deepEqual(await client.getGreenhouseCooldown(), value);
    assert.deepEqual(db.rawDatabase.prepare("SELECT setting_key FROM app_settings WHERE setting_key='greenhouse_source_cooldown'").get()?.setting_key, 'greenhouse_source_cooldown');
    await client.setGreenhouseCooldown(noCooldown);
    assert.deepEqual(await client.getGreenhouseCooldown(), noCooldown);
    assert.equal((await app.fetch(new Request(endpoint, {
      method: 'POST', headers: { Authorization: 'Bearer internal-test' }, body: '{'
    }), env)).status, 400);
    assert.equal((await app.fetch(new Request(endpoint, {
      method: 'PUT', headers: { Authorization: 'Bearer internal-test' }
    }), env)).status, 404);
    db.rawDatabase.exec("UPDATE app_settings SET setting_value='{}' WHERE setting_key='greenhouse_source_cooldown'");
    await assert.rejects(client.getGreenhouseCooldown(), /HTTP 500/);
  });

  it('displays all five historic 429 source names and separates them without lengthy URLs', async () => {
    const db = new InMemoryD1Database();
    const names = ['epicgames', 'riotgames', 'remedy', 'naughtydog', 'bungie'];
    const summary = names.map(name => 'greenhouse-' + name + ': HTTP 429 from https://boards-api.greenhouse.io/v1/boards/' + name + '/jobs?content=true').join(' | ');
    db.rawDatabase.prepare("INSERT INTO task_runs(id,run_type,status,started_at,finished_at,error_summary,errors_count,sources_count) VALUES('run','collector_and_ai','partial','2027-01-01 06:00:00','2027-01-01 06:04:00',?,5,13)").run(summary);
    const report = await buildDailyReport(db, reportWindow(start + 3600_000)!);
    for (const name of names) assert.ok(report.includes('⚠️ greenhouse-' + name + ': HTTP 429'));
    assert.ok(!report.includes('boards-api.greenhouse.io'));
    assert.match(report, /Количество ошибок: <b>5<\/b>/);
  });

  it('bounds unusually long error lists with an omission count and explains deferred metrics', async () => {
    const db = new InMemoryD1Database();
    const insert = db.rawDatabase.prepare("INSERT INTO task_runs(id,run_type,status,started_at,finished_at,error_summary,errors_count,sources_count) VALUES(?,'collector_and_ai','partial','2027-01-01 06:00:00','2027-01-01 06:04:00',?,5,13)");
    for (let i = 0; i < 30; i++) {
      insert.run(String(i), 'source' + i + ': ' + 'x'.repeat(200) + ' | ' + 'greenhouse-remedy: Отложен из-за HTTP 429 до 2027-01-01T07:00:00.000Z' + ' | ' + ' ');
    }
    const report = await buildDailyReport(db, reportWindow(start + 3600_000)!);
    assert.match(report, /Отложенные по лимиту/);
    assert.match(report, /Ещё сообщений об ошибках: \d+/);
    assert.ok(report.length < 4096);
  });
});
