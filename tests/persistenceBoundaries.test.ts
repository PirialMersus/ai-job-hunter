// tests/persistenceBoundaries.test.ts
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { D1JobRepository, DEFAULT_NOTIFICATION_SETTINGS } from '../src/worker/d1Repository.js';
import { InMemoryD1Database } from './helpers/inMemoryD1.js';
import { collectJobsFromSources } from '../src/core/jobCollector.js';
import { processAnalysisQueueBatch } from '../src/core/analysisProcessor.js';
import { AiRouter } from '../src/core/aiRouter.js';
import type { RawDiscoveredJob } from '../src/domain/types.js';

const job: RawDiscoveredJob = {
  sourceId: 's',
  sourceName: 'fixture',
  externalId: '1',
  originalUrl: 'https://example.test/1',
  title: 'React Developer',
  company: 'Smith',
  rawDescription: 'React TypeScript',
  location: 'Ukraine',
  workFormatHint: 'remote',
  employmentTypeHint: 'full_time',
  salaryTextHint: null,
  publishedAt: null
};
const source = {
  sourceId: 's',
  sourceName: 'fixture',
  sourceType: 'api' as const,
  fetchLatestJobs: async () => [job]
};
const emptyContacts = {
  careerPageUrl: null,
  contactEmails: [],
  publicContactLinks: [],
  recruiterNames: []
};
describe('persistent counters, user isolation and schema edge conditions', () => {
  it('deduplicates per profile; counts only real removals in a multi-page prune without touching saved jobs', async () => {
    const db = new InMemoryD1Database();
    const repo = new D1JobRepository(db);
    await repo.ensureSourceRegistered({
      id: 's',
      name: 'fixture',
      sourceType: 'api',
      endpointOrToken: 's'
    });
    const add = (i: number, userId?: string) =>
      repo.upsertJobFromDiscovery({
        ...(userId ? { userId } : {}),
        dedupeHash: 'hash' + i,
        canonicalUrl: job.originalUrl + i,
        job: { ...job, externalId: String(i) },
        contentHash: 'v1',
        contacts: emptyContacts,
        priority: 'A',
        prefilterScore: 90,
        matchedCategoryLabel: 'web'
      });
    const first = await add(0);
    const second = await add(0, 'oleg');
    const saved = await add(1);
    assert.equal(await repo.findExistingByDedupeHash('hash0'), first.jobId);
    assert.equal(await repo.findExistingByDedupeHash('hash0', 'oleg'), second.jobId);
    assert.equal(await repo.findExistingByDedupeHash('absent'), null);
    await repo.markJobDismissedOrSaved(saved.jobId, 'saved');
    for (let i = 2; i < 55; i++) await add(i);
    assert.equal(await repo.pruneMissingJobsForSource('s', []), 0);
    assert.equal(await repo.pruneMissingJobsForSource('s', ['0']), 53);
    assert.equal(await repo.pruneMissingJobsForSource('s', ['0']), 0);
    assert.equal((await repo.getJobById(saved.jobId))?.status, 'saved');
  });
  it('restores defaults on corrupt settings, serializes updates, skips invalid cached cards and feedback', async () => {
    const db = new InMemoryD1Database();
    const repo = new D1JobRepository(db);
    const sql = db.rawDatabase;
    await repo.setSetting('notification_settings', '{');
    assert.deepEqual(await repo.getNotificationSettings(), DEFAULT_NOTIFICATION_SETTINGS);
    const prefs = await repo.updateNotificationSettings({ instantAlertsEnabled: false });
    assert.equal(prefs.instantAlertsEnabled, false);
    assert.equal((await repo.getNotificationSettings()).instantAlertsEnabled, false);
    assert.deepEqual(await repo.getPendingInstantAlertJobs(prefs), []);
    await collectJobsFromSources([source], repo);
    const row = sql.prepare('SELECT id FROM jobs').get()!;
    const id = String(row.id);
    await repo.recordAiProviderEvents(id, []);
    assert.equal(sql.prepare('SELECT COUNT(*) n FROM ai_provider_events').get()?.n, 0);
    await repo.recordFeedbackIdempotent({ jobId: id, action: 'good_job', rejectionReason: null });
    await repo.recordFeedbackIdempotent({
      jobId: id,
      action: 'not_suitable',
      rejectionReason: 'salary'
    });
    assert.match((await repo.getRecentFeedbackSummary())!, /not_suitable \(salary\)/);
    const fk = sql.prepare('SELECT id FROM job_feedback LIMIT 1').get()!.id;
    for (const [k, v] of [
      ['yes', '["typescript", 1]'],
      ['invalid', '['],
      ['other', '"x"']
    ])
      sql
        .prepare(
          'INSERT INTO suppressed_patterns(id,source_feedback_id,title_keywords_json) VALUES(?,?,?)'
        )
        .run(k!, String(fk), v!);
    assert.deepEqual(
      (await repo.getActiveSuppressedPatterns()).map((x) => x.titleKeywords),
      [['typescript']]
    );
    sql.prepare('UPDATE jobs SET ai_analysis_json=?,contacts_json=NULL WHERE id=?').run('{}', id);
    assert.deepEqual((await repo.getAnalyzedJobViewById(id))?.contacts, emptyContacts);
    sql.prepare('UPDATE jobs SET ai_analysis_json=? WHERE id=?').run('{', id);
    assert.equal(await repo.getAnalyzedJobViewById(id), null);
    assert.equal((await repo.getVacanciesPage('worth_applying')).items.length, 0);
  });
  it('recovers stale locks, broken lock payloads and concurrent acquisitions without clearing a running replacement', async () => {
    const db = new InMemoryD1Database();
    const repo = new D1JobRepository(db);
    const sql = db.rawDatabase;
    const key = 'run_lock_collector_and_ai';
    await repo.setSetting(key, 'bad-json');
    assert.equal(await repo.acquireRunLock('collector_and_ai'), null);
    const old = () =>
      sql
        .prepare(
          "INSERT OR REPLACE INTO task_runs(id,run_type,status,started_at) VALUES('old','collector_and_ai','running','2000-01-01 09:00:00')"
        )
        .run();
    old();
    assert.equal(await repo.expireStaleTaskRuns(1), 1);
    assert.equal(await repo.getSetting(key), null);
    const id = (await repo.acquireRunLock('collector_and_ai'))!;
    old();
    assert.equal(await repo.expireStaleTaskRuns(), 1);
    assert.equal(JSON.parse((await repo.getSetting(key))!).runId, id);
    await repo.setSetting(key, 'bad-json');
    await repo.finishRunLock('collector_and_ai', id, {
      status: 'completed',
      jobsDiscovered: 0,
      jobsQueued: 0,
      jobsAnalyzed: 0,
      notificationsSent: 0,
      errorSummary: null
    });
    assert.equal((await repo.getTaskRunById(id))?.status, 'completed');
    assert.ok((await repo.getSystemStatus()).lastTaskRun);
  });
  it('handles D1 legitimately returning no row and optional write metadata', async () => {
    const response = {
      bind() {
        return this;
      },
      run: async () => ({ success: true }),
      all: async () => ({ results: [] }),
      first: async () => null
    };
    const repo = new D1JobRepository({ prepare: () => response });
    assert.equal(await repo.recoverStaleProcessingItems(), 0);
    assert.equal(await repo.claimTelegramUpdateId(1), false);
    assert.equal(await repo.expireStaleTaskRuns(), 0);
    const stats = await repo.getSystemStats();
    assert.deepEqual(stats.byPriority, { A: 0, B: 0, C: 0 });
    assert.equal(stats.totalJobs, 0);
    assert.equal((await repo.getVacanciesPage()).totalCount, 0);
  });
  it('counts bad sources and rejected/failing jobs separately, and proceeds when saving a failure status is unavailable', async () => {
    const db = new InMemoryD1Database();
    const repo = new D1JobRepository(db);
    let n = 0;
    repo.upsertJobFromDiscovery = async () => {
      if (!n++) throw Error('storage');
      throw 'also unavailable';
    };
    repo.recordSourceRunFailure = async () => {
      throw Error('offline');
    };
    const r = await collectJobsFromSources(
      [
        {
          ...source,
          fetchLatestJobs: async () => [
            job,
            job,
            { ...job, title: 'cook', rawDescription: 'kitchen' }
          ]
        },
        {
          ...source,
          fetchLatestJobs: async () => {
            throw 'source offline';
          }
        }
      ],
      repo,
      []
    );
    assert.equal(r.totalRejectedPrefilter, 1);
    assert.equal(r.totalAccepted, 2);
    assert.deepEqual(
      r.persistenceErrors.map((x) => x.errorMessage),
      ['storage', 'also unavailable']
    );
    assert.equal(r.sourceErrors[0]?.errorMessage, 'source offline');
  });
  it('skips an already analyzed job and records a missing record or non-Error from analysis', async () => {
    const db = new InMemoryD1Database();
    const repo = new D1JobRepository(db);
    let i = 0;
    await collectJobsFromSources(
      [
        {
          ...source,
          fetchLatestJobs: async () =>
            ['1', '2', '3'].map((id) => ({
              ...job,
              title: 'React ' + id,
              originalUrl: job.originalUrl + id,
              externalId: id
            }))
        }
      ],
      repo
    );
    const get = repo.getJobById.bind(repo);
    repo.getJobById = async (id) => {
      const j = await get(id);
      i++;
      return i === 1 ? null : i === 2 && j ? { ...j, status: 'analyzed' } : j;
    };
    const router = new AiRouter([]);
    router.analyzeVacancyWithMeta = async () => {
      throw 'unusable analysis';
    };
    const r = await processAnalysisQueueBatch(repo, router);
    assert.equal(r.failedPermanentlyCount, 1);
    assert.equal(r.skippedUnchangedCount, 1);
    assert.equal(r.rescheduledCount, 1);
    assert.equal(r.errors[0]?.message, 'unusable analysis');
  });
});

it('supports D1 write responses without optional metadata while preserving SQL effects', async () => {
  const db = new InMemoryD1Database();
  const compact = {
    prepare: (query: string) => {
      const stmt = db.prepare(query);
      const run = stmt.run.bind(stmt);
      stmt.run = async () => {
        const v = await run();
        return { success: v.success };
      };
      return stmt;
    }
  };
  const repo = new D1JobRepository(compact);
  await repo.ensureSourceRegistered({
    id: 's',
    name: 'Fixture',
    sourceType: 'api',
    endpointOrToken: 's'
  });
  await repo.insertQueuedJob({
    id: 'meta',
    dedupeHash: 'meta',
    canonicalUrl: job.originalUrl,
    contentHash: 'meta',
    job: { ...job, company: '...' },
    priority: 'A',
    matchedCategoryLabel: 'web',
    prefilterScore: 10,
    contacts: emptyContacts
  });
  await repo.enqueueJob('meta', 'A', 10);
  assert.equal((await repo.claimNextPendingBatch(1))[0]?.jobId, 'meta');
  assert.deepEqual(await repo.claimNextPendingBatch(1), []);
  assert.equal((await repo.getJobById('meta'))?.userId, 'primary');
  await repo.recordFeedbackIdempotent({
    jobId: 'meta',
    action: 'hide_similar',
    rejectionReason: null
  });
  assert.equal((await repo.getActiveSuppressedPatterns())[0]?.companyNormalized, null);
  assert.equal(await repo.pruneMissingJobsForSource('s', ['not-present']), 1);
  assert.equal(await repo.getJobById('meta'), null);
});
