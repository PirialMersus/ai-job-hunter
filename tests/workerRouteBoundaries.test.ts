// tests/workerRouteBoundaries.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createWorkerApp,
  triggerGitHubCollectorWorkflow,
  triggerGitHubQueueProcessorWorkflow,
  type WorkerEnv
} from '../src/worker/index.js';
import { createValidAiJsonString } from './helpers/aiTestFixtures.js';
import { InMemoryD1Database } from './helpers/inMemoryD1.js';

import { D1JobRepository } from '../src/worker/d1Repository.js';

const routes = [
  '/runs/acquire',
  '/runs/finish',
  '/sources/status',
  '/jobs/ingest',
  '/jobs/prune-source',
  '/queue/claim',
  '/queue/complete',
  '/queue/retry'
];
const app = createWorkerApp({
  fetchFn: async () => {
    throw Error('unexpected external call');
  }
});
function ctx() {
  const db = new InMemoryD1Database();
  const env: WorkerEnv = {
    DB: db,
    INTERNAL_API_SECRET: 'internal',
    TELEGRAM_ALLOWED_USER_ID: 'owner',
    TELEGRAM_BOT_TOKEN: 'fixture',
    TELEGRAM_WEBHOOK_SECRET: 'test'
  };
  function call(path: string, body?: string, headers?: Record<string, string>) {
    return app.fetch(
      new Request('https://example.test' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: 'Bearer internal', ...headers },
        body
      }),
      env
    );
  }
  return { db, env, call };
}
describe('report inputs and Worker route validation', () => {
  it('rejects missing or malformed JSON, large declared or actual bodies, without touching production', async () => {
    const { call } = ctx();
    for (const path of routes)
      assert.equal((await call('/internal' + path, '{')).status, 400, path);
    assert.equal(
      (await call('/telegram/webhook', '{', { 'x-telegram-bot-api-secret-token': 'test' })).status,
      400
    );
    assert.equal(
      (await call('/internal/queue/claim', '{}', { 'content-length': '2000000' })).status,
      413
    );
    assert.equal(
      (await call('/internal/queue/claim', ' '.repeat(1048577), { 'content-length': 'invalid' }))
        .status,
      413
    );
    assert.equal(
      (await call('/internal/queue/claim', '{}', { authorization: 'Bearer ' })).status,
      401
    );
  });
  it('rejects incomplete internal records, missing jobs, and unknown routes with explicit statuses', async () => {
    const { call } = ctx();
    for (const path of [
      '/runs/finish',
      '/sources/status',
      '/jobs/ingest',
      '/jobs/prune-source',
      '/queue/complete',
      '/queue/retry'
    ]) {
      assert.equal((await call('/internal' + path, '{}')).status, 400, path);
    }
    for (const body of [{ sourceId: ' ' }, { sourceId: 'src', activeExternalIds: 4 }])
      assert.equal((await call('/internal/jobs/prune-source', JSON.stringify(body))).status, 400);
    assert.equal(
      (await call('/internal/jobs/ingest', JSON.stringify({ items: new Array(16).fill(1) })))
        .status,
      400
    );
    assert.equal((await call('/internal/jobs/')).status, 400);
    assert.equal((await call('/internal/jobs/none')).status, 404);
    assert.equal((await call('/other')).status, 404);
    assert.equal((await call('/internal/other')).status, 404);
  });
  it('preserves source failures alongside successful runs, can recover the queue and ignores irrelevant queue ids', async () => {
    const { call, db } = ctx();
    for (const success of [false, true])
      assert.equal(
        (
          await call(
            '/internal/sources/status',
            JSON.stringify({ id: 'fixture', name: 'Fixture', success })
          )
        ).status,
        200
      );
    const row = db.rawDatabase
      .prepare('SELECT source_type,last_success_at,consecutive_failures FROM sources WHERE id=?')
      .get('fixture');
    assert.equal(row?.source_type, 'api');
    assert.equal(row?.consecutive_failures, 0);
    assert.ok(row?.last_success_at);
    assert.equal((await call('/internal/queue/claim', '{}')).status, 200);
    for (const mode of ['release', 'retry', 'fail'])
      assert.equal(
        (
          await call(
            '/internal/queue/retry',
            JSON.stringify({ queueItemId: 'missing', errorMessage: 'fixture', mode })
          )
        ).status,
        200
      );
    assert.equal(
      (await call('/internal/runs/finish', JSON.stringify({ runId: 'absent', status: 'failed' })))
        .status,
      200
    );
  });
  it('keeps the queue timer running if the daily report fails and vice versa', async () => {
    const { db, env } = ctx();
    db.rawDatabase.exec(
      "UPDATE app_settings SET setting_value='2000-01-01' WHERE setting_key='daily_search_report_enabled_at'"
    );
    let tg = 0,
      gh = 0;
    const worker = createWorkerApp({
      fetchFn: async (url) => {
        if (String(url).includes('api.telegram.org')) {
          tg++;
          return new Response(null, { status: 429 });
        }
        gh++;
        throw Error('transport');
      }
    });
    Object.assign(env, { GITHUB_TOKEN: 'fixture', GITHUB_OWNER: 'fake', GITHUB_REPO: 'fixture' });
    const work: Promise<unknown>[] = [];
    await worker.scheduled(
      { cron: '*/30 * * * *', scheduledTime: Date.parse('2027-01-01T07:00:00Z') },
      env,
      { waitUntil: (p) => work.push(p) }
    );
    await Promise.all(work);
    assert.equal(tg, 1);
    assert.equal(gh, 1);
    assert.equal(
      db.rawDatabase.prepare('SELECT state FROM daily_search_reports').get()?.state,
      'retry'
    );
    assert.match(
      String(
        db.rawDatabase
          .prepare(
            "SELECT setting_value FROM app_settings WHERE setting_key='last_github_dispatch_result'"
          )
          .get()?.setting_value
      ),
      /transport/
    );
  });
});

it('keeps manual search visibly separate from broken, disabled or empty GitHub dispatch responses', async () => {
  const { env, db } = ctx();
  const repo = new D1JobRepository(db);
  assert.equal(
    (
      await triggerGitHubCollectorWorkflow(env, async () => {
        throw Error('unused');
      })
    ).triggered,
    false
  );
  assert.equal(
    (
      await triggerGitHubCollectorWorkflow(
        env,
        async () => {
          throw Error('unused');
        },
        repo
      )
    ).triggered,
    false
  );
  Object.assign(env, {
    GITHUB_TOKEN: 'token',
    GITHUB_OWNER: 'acme',
    GITHUB_REPO: 'p',
    TELEGRAM_ALLOWED_USER_ID: '123'
  });
  const failed = await triggerGitHubCollectorWorkflow(
    env,
    async () => new Response(null, { status: 403 })
  );
  assert.equal(failed.reason, 'GitHub API HTTP 403');
  await repo.setSetting('run_lock_collector_and_ai', 'corrupt');
  assert.equal(
    (
      await triggerGitHubQueueProcessorWorkflow(
        env,
        async () => new Response(null, { status: 204 }),
        repo
      )
    ).triggered,
    true
  );
  const seen: string[] = [],
    worker = createWorkerApp({
      fetchFn: async (u) => {
        seen.push(String(u));
        return String(u).includes('github')
          ? new Response(null, { status: 204 })
          : Response.json({ ok: true, result: { message_id: 4 } });
      }
    });
  const r = await worker.fetch(
    new Request('https://fixture.test/telegram/webhook', {
      method: 'POST',
      headers: { 'x-telegram-bot-api-secret-token': 'test' },
      body: JSON.stringify({
        message: { message_id: 1, chat: { id: 123 }, from: { id: 123 }, text: '/search' }
      })
    }),
    env
  );
  assert.equal(r.status, 200);
  assert.equal(seen.filter((s) => s.includes('/dispatches')).length, 1);
  assert.equal(seen.filter((s) => s.includes('/sendMessage')).length, 1);
});
it('cron error isolation covers storage outages without a real service dependency', async () => {
  for (const failure of [Error('database offline'), 'transient']) {
    const { env } = ctx();
    Object.assign(env, {
      GITHUB_TOKEN: 'x',
      GITHUB_OWNER: 'o',
      GITHUB_REPO: 'r',
      DB: {
        prepare: () => {
          throw failure;
        }
      }
    });
    const w = createWorkerApp({
      fetchFn: async () => {
        throw failure;
      }
    });
    for (const cron of ['0 6,7 * * *', '*/30 * * * *', '0 */3 * * *']) {
      const ps: Promise<unknown>[] = [];
      await w.scheduled({ cron, scheduledTime: Date.parse('2027-01-01T07:00:00Z') }, env, {
        waitUntil: (p) => ps.push(p)
      });
      await Promise.all(ps);
    }
  }
});

it('keeps nontechnical daily deliveries and technical statistics independent on a healthy morning', async () => {
  const { env } = ctx();
  let n = 0;
  const w = createWorkerApp({
    fetchFn: async () => {
      n++;
      return Response.json({ ok: true, result: true });
    }
  });
  const waits: Promise<unknown>[] = [];
  await w.scheduled({ cron: '0 6,7 * * *', scheduledTime: Date.now() }, env, {
    waitUntil: (p) => waits.push(p)
  });
  await Promise.all(waits);
  assert.equal(n, 0);
});
it('checks access with no configured secret or missing client credentials', async () => {
  const { env } = ctx();
  const noInternal = await app.fetch(
    new Request('https://fixture.test/internal/patterns/suppressed'),
    env
  );
  assert.equal(noInternal.status, 401);
  const noWeb = await app.fetch(
    new Request('https://fixture.test/telegram/webhook', { method: 'POST', body: '{}' }),
    env
  );
  assert.equal(noWeb.status, 401);
  const unconfigured = {
    ...env,
    INTERNAL_API_SECRET: undefined,
    TELEGRAM_WEBHOOK_SECRET: undefined
  } as unknown as WorkerEnv;
  const withCredentials = new Request('https://fixture.test/internal/patterns/suppressed', {
    headers: { authorization: 'Bearer test' }
  });
  assert.equal((await app.fetch(withCredentials, unconfigured)).status, 401);
  assert.equal(
    (
      await app.fetch(
        new Request('https://fixture.test/telegram/webhook', { method: 'POST', body: '{}' }),
        unconfigured
      )
    ).status,
    401
  );
});
it('counts updates apart from insertions on repeated ingest, and persists analysis without optional telemetry', async () => {
  const { call, db } = ctx();
  const item = {
    dedupeHash: 'hash',
    canonicalUrl: 'https://example.test/j',
    contentHash: 'a',
    priority: 'A',
    matchedCategoryLabel: 'web',
    prefilterScore: 92,
    job: {
      sourceId: 's',
      sourceName: 'S',
      externalId: 'e',
      originalUrl: 'https://example.test/j',
      title: 'React',
      company: 'C',
      rawDescription: 'text',
      location: 'UA',
      workFormatHint: 'remote',
      employmentTypeHint: 'full_time'
    },
    contacts: { recruiterNames: [], contactEmails: [], publicContactLinks: [], careerPageUrl: null }
  };
  const ingest = () => call('/internal/jobs/ingest', JSON.stringify({ items: [item] }));
  assert.deepEqual(await (await ingest()).json(), { ok: true, inserted: 1, updated: 0 });
  assert.deepEqual(await (await ingest()).json(), { ok: true, inserted: 0, updated: 1 });
  const claimed = (await (await call('/internal/queue/claim', '{}')).json()) as {
    items: { id: string; jobId: string }[];
  };
  const { id, jobId } = claimed.items[0]!;
  const analysis = { ...JSON.parse(createValidAiJsonString()), salaryEstimated: true };
  const completed = await call(
    '/internal/queue/complete',
    JSON.stringify({ queueItemId: id, jobId, analysis })
  );
  assert.equal(completed.status, 200);
  const row = db.rawDatabase
    .prepare('SELECT ai_provider,ai_model,salary_estimated,status FROM jobs WHERE id=?')
    .get(jobId)!;
  assert.equal(row.status, 'analyzed');
  assert.equal(row.salary_estimated, 1);
  assert.equal(row.ai_provider, null);
  assert.equal(row.ai_model, null);
});

it('default Worker and standalone Telegram client issue JSON POSTs via the runtime fetch binding', async t => {
  const calls: { url: string; method?: string; body: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method, body: String(init?.body) });
    return Response.json({ ok: true, result: true });
  });
  const { TelegramClient } = await import('../src/providers/telegram/telegramClient.js');
  assert.equal(await new TelegramClient({ botToken: 'fixture' }).setMyCommands([]), true);
  const { env } = ctx();
  const response = await createWorkerApp().fetch(new Request('https://example.test/internal/telegram/set_commands', {
    method: 'POST', headers: { authorization: 'Bearer internal' }
  }), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.method === 'POST' && c.url.endsWith('/botfixture/setMyCommands')));
  assert.deepEqual(JSON.parse(calls[0]!.body), { commands: [] });
  assert.ok(JSON.parse(calls[1]!.body).commands.length > 0);
});
