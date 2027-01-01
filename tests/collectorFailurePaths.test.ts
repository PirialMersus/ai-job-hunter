// tests/collectorFailurePaths.test.ts
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import { AllAiProvidersUnavailableError, type AiRouter } from '../src/core/aiRouter.js';
import { runCollectorPipeline } from '../src/jobs/runCollector.js';
import type { WorkerInternalApiClient } from '../src/jobs/internalApiClient.js';

const execute = promisify(execFile);
function fixture(rows: string[] = []) {
  const retries: Record<string, unknown>[] = [];
  const finishes: Record<string, unknown>[] = [];
  const statuses: Record<string, unknown>[] = [];
  const complete: Record<string, unknown>[] = [];
  const api = {
    acquireRunLock: async () => 'run',
    getSuppressedPatterns: async () => [],
    getGreenhouseCooldown: async () => ({ untilMs: 0, failures: 0 }),
    reportSourceStatus: async (d: Record<string, unknown>) => {
      statuses.push(d);
    },
    getFeedbackSummary: async () => null,
    claimPendingQueueBatch: async () => ({
      items: rows.map((id, i) => ({ id, jobId: id, attempts: i + 1, maxAttempts: 2 }))
    }),
    getJobById: async (id: string) =>
      id === 'missing'
        ? null
        : {
            id,
            userId: 'primary',
            sourceId: 'fixture',
            status: id === 'done' ? 'analyzed' : 'pending',
            title: id
          },
    retryOrFailQueueItem: async (d: Record<string, unknown>) => {
      retries.push(d);
    },
    completeQueueItem: async (d: Record<string, unknown>) => {
      complete.push(d);
    },
    triggerInstantNotifications: async () => ({ sent: 1 }),
    finishRunLock: async (d: Record<string, unknown>) => {
      finishes.push(d);
    }
  };
  return {
    api,
    client: api as unknown as WorkerInternalApiClient,
    retries,
    finishes,
    statuses,
    complete
  };
}
const router = (action: (id: string) => unknown) =>
  ({
    analyzeVacancyWithMeta: async (d: { job: { title: string } }) => action(d.job.title)
  }) as unknown as AiRouter;
const env = { SKIP_COLLECTION: 'true', AI_INTER_ITEM_DELAY_MS: '1', AI_BATCH_SIZE: 'invalid' };
describe('collector failure paths behind the daily counters', () => {
  it('keeps source failures and failed/retried jobs distinct; reports successful jobs after a partial feed', async () => {
    const f = fixture(['retry', 'fail', 'success', 'missing', 'done']);
    const sources = [Error('partial feed'), 'unavailable'].map((failure, i) => ({
      sourceId: 'bad' + i,
      sourceName: 'Bad',
      sourceType: 'api' as const,
      fetchLatestJobs: async () => {
        throw failure;
      }
    }));
    const r = await runCollectorPipeline({
      env: { ...env, SKIP_COLLECTION: 'false' },
      apiClient: f.client,
      sources,
      aiRouter: router((id) => {
        if (id === 'retry') throw Error('transient');
        if (id === 'fail') throw 'unusable';
        return { analysis: {}, events: [] };
      })
    });
    assert.equal(r.errorsCount, 4);
    assert.equal(r.sourcesProcessed, 2);
    assert.equal(r.jobsAnalyzed, 1);
    assert.equal(r.notificationsSent, 1);
    assert.equal(r.sourceFailures, 2);
    assert.deepEqual(
      f.retries.map((x) => x.mode),
      ['retry', 'fail', 'fail']
    );
    assert.equal(f.retries[0]?.delaySeconds, 300);
    assert.equal(f.finishes[0]?.status, 'partial');
    assert.match(String(f.finishes[0]?.errorSummary), /partial feed/);
  });
  it('releases the rest of a claimed batch on quota exhaustion and keeps attempts intact', async () => {
    const f = fixture(['pause', 'next', 'later']);
    const r = await runCollectorPipeline({
      env,
      apiClient: f.client,
      aiRouter: router(() => {
        throw new AllAiProvidersUnavailableError([]);
      })
    });
    assert.equal(r.stoppedDueToQuotaExhaustion, true);
    assert.equal(r.jobsAnalyzed, 0);
    assert.deepEqual(
      f.retries.map((x) => x.mode),
      ['retry', 'release', 'release']
    );
    assert.equal(f.retries[0]?.preserveAttempts, true);
    assert.equal(f.finishes[0]?.status, 'partial');
  });
  it('always records a fatal error in the run before returning it to the caller', async () => {
    for (const failure of [Error('D1'), 'dropped']) {
      const f = fixture();
      f.api.getFeedbackSummary = async () => {
        throw failure;
      };
      let observed: unknown;
      try {
        await runCollectorPipeline({ env, apiClient: f.client });
      } catch (e) {
        observed = e;
      }
      assert.equal(observed, failure);
      assert.equal(f.finishes[0]?.status, 'failed');
      assert.equal(f.finishes[0]?.errorsCount, 1);
    }
  });
  it('runs the actual CLI for both bad config and a locked worker, without external calls', async () => {
    const cli = 'dist/src/jobs/runCollector.js';
    await assert.rejects(
      execute(process.execPath, [cli], {
        env: { ...process.env, WORKER_INTERNAL_API_URL: '', INTERNAL_API_SECRET: '' }
      }),
      /are required/
    );
    const server = createServer((req, res) => {
      assert.equal(req.url, '/internal/runs/acquire');
      res.writeHead(409);
      res.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const r = await execute(process.execPath, [cli], {
        env: {
          ...process.env,
          WORKER_INTERNAL_API_URL: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
          INTERNAL_API_SECRET: 'local-only'
        }
      });
      assert.equal(JSON.parse(r.stdout).lockAcquired, false);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve()))
      );
    }
  });
});

it('enumerates configured production sources and returns an accurate per-source failure count while upstream is unavailable', async () => {
  const prev = globalThis.fetch;
  globalThis.fetch = async () => {
    throw Error('upstream unavailable in fixture');
  };
  const f = fixture();
  try {
    const r = await runCollectorPipeline({
      env: {},
      apiClient: f.client,
      sourceTiming: { now: Date.now, random: () => 0, sleep: async () => {} }
    });
    assert.equal(r.sourceFailures, r.sourcesProcessed);
    assert.ok(r.sourcesProcessed >= 8);
    assert.equal(f.finishes[0]?.status, 'partial');
  } finally {
    globalThis.fetch = prev;
  }
});
