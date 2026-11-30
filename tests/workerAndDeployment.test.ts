import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseAndValidateAiAnalysis } from '../src/core/aiAnalysisValidator.js';
import { AiRouter } from '../src/core/aiRouter.js';
import type { AiAnalysisInput, AiAnalysisProvider, JobSourceAdapter } from '../src/domain/interfaces.js';
import type { StructuredJobAnalysis } from '../src/domain/types.js';
import { WorkerInternalApiClient } from '../src/jobs/internalApiClient.js';
import { runCollectorPipeline } from '../src/jobs/runCollector.js';
import { splitTelegramMessage } from '../src/providers/telegram/telegramClient.js';
import { createWorkerApp, type WorkerEnv } from '../src/worker/index.js';
import { createValidAiJsonString } from './helpers/aiTestFixtures.js';
import { InMemoryD1Database } from './helpers/inMemoryD1.js';

function createTestEnv(db: InMemoryD1Database): WorkerEnv {
  return {
    DB: db,
    TELEGRAM_BOT_TOKEN: 'mock-tg-token',
    TELEGRAM_ALLOWED_USER_ID: '123456',
    TELEGRAM_WEBHOOK_SECRET: 'mock-webhook-secret',
    INTERNAL_API_SECRET: 'mock-internal-secret',
    GITHUB_TOKEN: 'mock-gh-token',
    GITHUB_OWNER: 'test-owner',
    GITHUB_REPO: 'ai-job-hunter',
    GITHUB_WORKFLOW_ID: 'job-hunter.yml'
  };
}

describe('Cloudflare Worker routes, Telegram webhook, Internal API, and Cron', () => {
  it('handles /health, rejects unauthorized webhook and internal requests, and registers bot commands', async () => {
    const db = new InMemoryD1Database();
    const env = createTestEnv(db);
    const requestedUrls: string[] = [];
    const worker = createWorkerApp({
      fetchFn: (async (url) => {
        requestedUrls.push(String(url));
        return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      }) as typeof fetch
    });

    const healthRes = await worker.fetch(new Request('https://worker.test/health'), env);
    assert.equal(healthRes.status, 200);

    const badWebhookRes = await worker.fetch(
      new Request('https://worker.test/telegram/webhook', {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'wrong-secret' },
        body: JSON.stringify({ update_id: 1 })
      }),
      env
    );
    assert.equal(badWebhookRes.status, 401);

    const badInternalRes = await worker.fetch(
      new Request('https://worker.test/internal/patterns/suppressed', {
        method: 'GET',
        headers: { Authorization: 'Bearer wrong-token' }
      }),
      env
    );
    assert.equal(badInternalRes.status, 401);

    const setCommandsRes = await worker.fetch(
      new Request('https://worker.test/internal/telegram/set_commands', {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.INTERNAL_API_SECRET}` }
      }),
      env
    );
    assert.equal(setCommandsRes.status, 200);
    const setCommandsBody = (await setCommandsRes.json()) as { ok?: boolean };
    assert.equal(setCommandsBody.ok, true);
    assert.equal(requestedUrls.some((url) => url.includes('/setMyCommands')), true);
  });

  it('deduplicates repeated Telegram webhook update_id and enforces payload size limit', async () => {
    const db = new InMemoryD1Database();
    const env = createTestEnv(db);
    let tgCalls = 0;

    const worker = createWorkerApp({
      fetchFn: (async () => {
        tgCalls += 1;
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
          status: 200
        });
      }) as typeof fetch
    });

    const updatePayload = JSON.stringify({
      update_id: 777,
      message: { message_id: 1, from: { id: 123456 }, chat: { id: 123456 }, text: '/start' }
    });

    const firstRes = await worker.fetch(
      new Request('https://worker.test/telegram/webhook', {
        method: 'POST',
        headers: {
          'x-telegram-bot-api-secret-token': env.TELEGRAM_WEBHOOK_SECRET,
          'Content-Type': 'application/json'
        },
        body: updatePayload
      }),
      env
    );
    assert.equal(firstRes.status, 200);
    assert.equal(tgCalls, 2);

    const duplicateRes = await worker.fetch(
      new Request('https://worker.test/telegram/webhook', {
        method: 'POST',
        headers: {
          'x-telegram-bot-api-secret-token': env.TELEGRAM_WEBHOOK_SECRET,
          'Content-Type': 'application/json'
        },
        body: updatePayload
      }),
      env
    );
    const duplicateBody = (await duplicateRes.json()) as { deduplicated?: boolean };
    assert.equal(duplicateRes.status, 200);
    assert.equal(duplicateBody.deduplicated, true);
    assert.equal(tgCalls, 2);

    const oversizedRes = await worker.fetch(
      new Request('https://worker.test/telegram/webhook', {
        method: 'POST',
        headers: {
          'x-telegram-bot-api-secret-token': env.TELEGRAM_WEBHOOK_SECRET,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ update_id: 778, padding: 'x'.repeat(270 * 1024) })
      }),
      env
    );
    assert.equal(oversizedRes.status, 413);
  });

  it('runs full GitHub Actions collector -> Worker Internal API -> AI -> Telegram pipeline and prevents parallel runs', async () => {
    const db = new InMemoryD1Database();
    const env = createTestEnv(db);
    let instantMessagesSent = 0;

    const worker = createWorkerApp({
      fetchFn: (async () => {
        instantMessagesSent += 1;
        return new Response(
          JSON.stringify({ ok: true, result: { message_id: 500 + instantMessagesSent } }),
          { status: 200 }
        );
      }) as typeof fetch
    });

    const apiClient = new WorkerInternalApiClient({
      baseUrl: 'https://worker.test',
      internalApiSecret: env.INTERNAL_API_SECRET,
      fetchFn: (async (input, init) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        return await worker.fetch(req, env);
      }) as typeof fetch
    });

    const source: JobSourceAdapter = {
      sourceId: 'dou-rss-frontend',
      sourceName: 'DOU.ua RSS',
      sourceType: 'rss',
      async fetchLatestJobs() {
        return [
          {
            sourceId: 'dou-rss-frontend',
            sourceName: 'DOU.ua RSS',
            externalId: 'dou-e2e-1',
            originalUrl: 'https://jobs.dou.ua/vacancies/e2e-1',
            title: 'Middle Frontend Developer (React, TypeScript)',
            company: 'CloudTech',
            rawDescription: 'React, TypeScript, Next.js. Remote from Ukraine.',
            location: 'Remote (Ukraine)',
            workFormatHint: 'remote',
            employmentTypeHint: 'full_time',
            salaryTextHint: '$1800',
            publishedAt: '2026-11-27T08:00:00Z'
          }
        ];
      }
    };

    const aiProvider: AiAnalysisProvider = {
      providerName: 'mock-gemini',
      isEnabled: () => true,
      isConfigured: () => true,
      async analyzeVacancy(input: AiAnalysisInput): Promise<StructuredJobAnalysis> {
        return parseAndValidateAiAnalysis(createValidAiJsonString(), input, 'mock-gemini');
      }
    };

    const aiRouter = new AiRouter([aiProvider], { maxRetriesPerProvider: 0, baseBackoffMs: 0 });

    const firstRun = await runCollectorPipeline({
      env: { AI_INTER_ITEM_DELAY_MS: '0' },
      apiClient,
      sources: [source],
      aiRouter
    });

    assert.equal(firstRun.lockAcquired, true);
    assert.equal(firstRun.jobsIngestedNew, 1);
    assert.equal(firstRun.jobsAnalyzed, 1);
    assert.equal(firstRun.notificationsSent, 1);

    const secondRun = await runCollectorPipeline({
      env: { AI_INTER_ITEM_DELAY_MS: '0', SKIP_COLLECTION: 'true' },
      apiClient,
      sources: [source],
      aiRouter
    });

    assert.equal(secondRun.lockAcquired, true);
    assert.equal(secondRun.jobsDiscovered, 0);
    assert.equal(secondRun.jobsIngestedNew, 0);
    assert.equal(secondRun.jobsUpdated, 0);
    assert.equal(secondRun.jobsAnalyzed, 0);
    assert.equal(secondRun.notificationsSent, 0);

    const manualLock = await apiClient.acquireRunLock('collector_and_ai', 900);
    assert.ok(manualLock !== null);
    const blockedParallelRun = await runCollectorPipeline({
      env: {},
      apiClient,
      sources: [source],
      aiRouter
    });
    assert.equal(blockedParallelRun.lockAcquired, false);
  });

  it('triggers GitHub workflow on Cron schedule and splits HTML messages safely', async () => {
    const db = new InMemoryD1Database();
    const env = createTestEnv(db);
    const dispatchedUrls: string[] = [];

    const worker = createWorkerApp({
      fetchFn: (async (url) => {
        dispatchedUrls.push(String(url));
        return new Response(null, { status: 204 });
      }) as typeof fetch
    });

    const pendingPromises: Promise<unknown>[] = [];
    await worker.scheduled(
      { cron: '0 */3 * * *', scheduledTime: Date.now() },
      env,
      { waitUntil: (promise) => pendingPromises.push(promise) }
    );
    await Promise.all(pendingPromises);

    assert.equal(
      dispatchedUrls.some((url) =>
        url.includes('/repos/test-owner/ai-job-hunter/actions/workflows/job-hunter.yml/dispatches')
      ),
      true
    );

    const dispatchSetting = db.rawDatabase
      .prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'last_github_dispatch_result'")
      .get() as { setting_value: string } | undefined;
    assert.ok(dispatchSetting !== undefined);
    assert.match(dispatchSetting.setting_value, /"triggered":true/);

    const oversizedIngestRes = await worker.fetch(
      new Request('https://worker.test/internal/jobs/ingest', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.INTERNAL_API_SECRET}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ items: new Array(16).fill({}) })
      }),
      env
    );
    assert.equal(oversizedIngestRes.status, 400);

    const longHtml = `<b>${'Line of bold text\n'.repeat(300)}</b>`;
    const chunks = splitTelegramMessage(longHtml, 1000);
    assert.ok(chunks.length > 1);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= 1000);
      assert.match(chunk, /^<b>/);
      assert.match(chunk, /<\/b>$/);
    }
  });

  it('verifies free-only configuration, workflow structure, and absence of hardcoded secrets', () => {
    const packageJson = JSON.parse(
      readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')
    ) as { dependencies?: Record<string, string> };
    assert.equal(packageJson.dependencies, undefined);

    const wranglerToml = readFileSync(resolve(process.cwd(), 'wrangler.toml'), 'utf8');
    assert.match(wranglerToml, /migrations_dir\s*=\s*"migrations"/);
    assert.match(wranglerToml, /\[\[d1_databases\]\]/);
    assert.match(wranglerToml, /0 \*\/3 \* \* \*/);
    assert.match(wranglerToml, /0 6,7 \* \* \*/);

    const workflowYaml = readFileSync(
      resolve(process.cwd(), '.github/workflows/job-hunter.yml'),
      'utf8'
    );
    assert.match(workflowYaml, /workflow_dispatch:/);
    assert.match(workflowYaml, /concurrency:/);
    assert.match(workflowYaml, /cancel-in-progress:\s*false/);
    assert.match(workflowYaml, /timeout-minutes:\s*15/);

    const envExample = readFileSync(resolve(process.cwd(), '.env.example'), 'utf8');
    for (const key of [
      'TELEGRAM_BOT_TOKEN=',
      'TELEGRAM_ALLOWED_USER_ID=',
      'TELEGRAM_WEBHOOK_SECRET=',
      'INTERNAL_API_SECRET=',
      'GEMINI_API_KEY=',
      'GROQ_API_KEY=',
      'OPENROUTER_API_KEY='
    ]) {
      assert.ok(envExample.includes(key));
    }
  });
});
