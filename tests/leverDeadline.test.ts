// tests/leverDeadline.test.ts
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { AiRouter } from '../src/core/aiRouter.js';
import { parseAndValidateAiAnalysis } from '../src/core/aiAnalysisValidator.js';
import { WorkerInternalApiClient } from '../src/jobs/internalApiClient.js';
import { runCollectorPipeline } from '../src/jobs/runCollector.js';
import { LeverSourceAdapter } from '../src/providers/sources/leverSource.js';
import { createWorkerApp } from '../src/worker/index.js';
import { sendDailySearchReport } from '../src/worker/dailySearchReport.js';
import { createValidAiJsonString } from './helpers/aiTestFixtures.js';
import { InMemoryD1Database } from './helpers/inMemoryD1.js';

const sourceOptions = { companySlug: 'crytek', companyDisplayName: 'Crytek' };
const posting = { id: 'sample', text: 'Middle Frontend Developer (React, TypeScript)',
  hostedUrl: 'https://jobs.lever.co/crytek/sample', descriptionPlain: 'React and TypeScript. Remote from Ukraine.',
  workplaceType: 'remote', categories: { location: 'Remote (Ukraine)', commitment: 'Full time' } };

it('retries only the timed out read, preserves stored jobs after two timeouts and reports the final outcome once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const db = new InMemoryD1Database();
  const env = { DB: db, INTERNAL_API_SECRET: 'test', TELEGRAM_ALLOWED_USER_ID: '123',
    TELEGRAM_WEBHOOK_SECRET: 'test', TELEGRAM_BOT_TOKEN: 'test', GITHUB_TOKEN: 'test', GITHUB_OWNER: 'o', GITHUB_REPO: 'r' };
  const worker = createWorkerApp({ fetchFn: async () => Response.json({ ok: true, result: { message_id: 1 } }) });
  const paths: string[] = [];
  const apiClient = new WorkerInternalApiClient({ baseUrl: 'https://test.invalid', internalApiSecret: 'test',
    fetchFn: async (input, init) => {
      const req = new Request(input, init);
      paths.push(new URL(req.url).pathname);
      return worker.fetch(req, env);
    } });
  const aiRouter = new AiRouter([{ providerName: 'local', isEnabled: () => true, isConfigured: () => true,
    analyzeVacancy: async input => parseAndValidateAiAnalysis(createValidAiJsonString(), input, 'local') }]);
  const signals: AbortSignal[] = [];
  const options = { ...sourceOptions, fetchFn: async (url: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(url), 'https://api.lever.co/v0/postings/crytek?mode=json');
    assert.equal(init?.method, 'GET');
    const signal = init!.signal!;
    signals.push(signal);
    if (signals.length === 2) return Response.json([posting]);
    if (signals.length === 3) return new Promise<Response>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode('[{"id":"incomplete"'));
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    } }));
  } };
  const sources = [new LeverSourceAdapter(options)];
  const run = () => runCollectorPipeline({ env: { AI_INTER_ITEM_DELAY_MS: '0' }, apiClient, sources, aiRouter });
  const advance = async (ms: number) => { t.mock.timers.tick(ms); await setImmediate(); };
  const ok = run();
  await setImmediate();
  assert.equal(signals.length, 1);
  await advance(15000);
  await advance(749);
  assert.equal(signals.length, 1);
  assert.equal(signals[0]!.aborted, true);
  await advance(1);
  const r1 = await ok;
  assert.equal(signals.length, 2);
  assert.notEqual(signals[0], signals[1]);
  assert.equal(signals[1]!.aborted, false);
  assert.deepEqual([r1.errorsCount, r1.jobsDiscovered, r1.jobsIngestedNew], [0, 1, 1]);
  assert.equal(paths.filter(p => p === '/internal/jobs/ingest').length, 1);
  assert.equal(paths.filter(p => p === '/internal/jobs/prune-source').length, 1);
  const stored = () => db.rawDatabase.prepare('SELECT id, external_id FROM jobs ORDER BY id').all();
  const before = stored();
  assert.equal(before.length, 1);
  paths.length = 0;
  const bad = run();
  await setImmediate();
  await advance(15000);
  await advance(750);
  await advance(15000);
  const r2 = await bad;
  assert.equal(signals.length, 4);
  assert.deepEqual([r2.errorsCount, r2.sourceFailures, r2.jobsIngestedNew, r2.jobsPruned], [1, 1, 0, 0]);
  assert.equal(paths.includes('/internal/jobs/ingest') || paths.includes('/internal/jobs/prune-source'), false);
  assert.deepEqual(stored(), before);
  assert.equal(db.rawDatabase.prepare("SELECT COUNT(*) n FROM task_runs WHERE status='partial'").get()?.n, 1);
  const messages: string[] = [];
  db.rawDatabase.exec("UPDATE app_settings SET setting_value='2020-01-01' WHERE setting_key='daily_search_report_enabled_at'; UPDATE task_runs SET finished_at='2030-02-01 08:00:00'");
  const send = () => sendDailySearchReport(db, { sendMessage: async (_id, text) => { messages.push(text); return []; } },
    '123', Date.parse('2030-02-02T07:00:00Z'));
  await send();
  await send();
  assert.equal(messages.length, 1);
  assert.match(messages[0]!, /успешно: 1, частично: 1, сбоев: 0/);
  assert.match(messages[0]!, /Количество ошибок: <b>1<\/b>/);
  assert.match(messages[0]!, /lever-crytek: Тайм-аут чтения Lever: 2 попытки по 15 с/);
});

it('does not retry an HTTP error, a malformed response, or an abort not caused by its own deadline', async () => {
  for (const [response, message] of [[new Response(null, { status: 403 }), /HTTP 403/],
    [new Response('{'), /Invalid JSON/], [new DOMException('cancelled externally', 'AbortError'), /cancelled externally/]] as const) {
    let calls = 0;
    const source = new LeverSourceAdapter({ ...sourceOptions, fetchFn: async () => {
      calls++;
      if (response instanceof Error) throw response;
      return response;
    } });
    await assert.rejects(source.fetchLatestJobs(), message);
    assert.equal(calls, 1);
  }
});
