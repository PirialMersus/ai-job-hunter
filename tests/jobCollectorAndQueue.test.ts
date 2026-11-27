import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { collectJobsFromSources } from '../src/core/jobCollector.js';
import type { JobSourceAdapter } from '../src/domain/interfaces.js';
import type { RawDiscoveredJob } from '../src/domain/types.js';
import { D1JobRepository } from '../src/worker/d1Repository.js';
import { InMemoryD1Database } from './helpers/inMemoryD1.js';

function makeStaticSource(
  sourceId: string,
  sourceName: string,
  jobs: RawDiscoveredJob[]
): JobSourceAdapter {
  return {
    sourceId,
    sourceName,
    sourceType: 'api',
    async fetchLatestJobs() {
      return jobs;
    }
  };
}

function makeFailingSource(sourceId: string, sourceName: string, errorMessage: string): JobSourceAdapter {
  return {
    sourceId,
    sourceName,
    sourceType: 'api',
    async fetchLatestJobs() {
      throw new Error(errorMessage);
    }
  };
}

describe('jobCollector and persistent D1 analysis_queue', () => {
  it('deduplicates across sources and updates existing job without creating duplicates', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);

    const arbeitnowJob: RawDiscoveredJob = {
      sourceId: 'arbeitnow-remote',
      sourceName: 'Arbeitnow API',
      externalId: 'ab-1',
      originalUrl: 'https://www.arbeitnow.com/view/acme-fe?utm_source=feed',
      title: 'Middle Frontend Developer',
      company: 'Acme Corp.',
      rawDescription: 'React and TypeScript remote role.',
      location: 'Remote',
      workFormatHint: 'remote',
      employmentTypeHint: 'full_time',
      salaryTextHint: null,
      publishedAt: null
    };

    const greenhouseDuplicate: RawDiscoveredJob = {
      sourceId: 'greenhouse-acme',
      sourceName: 'Greenhouse (Acme)',
      externalId: 'gh-99',
      originalUrl: 'https://boards.greenhouse.io/acme/jobs/99',
      title: 'Middle Frontend Developer',
      company: 'Acme',
      rawDescription: 'Updated description: React, TypeScript, Next.js. Contact: hr@acme.dev',
      location: 'Remote (Ukraine)',
      workFormatHint: 'remote',
      employmentTypeHint: 'full_time',
      salaryTextHint: '$1800',
      publishedAt: null
    };

    const firstSummary = await collectJobsFromSources(
      [makeStaticSource('arbeitnow-remote', 'Arbeitnow API', [arbeitnowJob])],
      repository
    );
    const secondSummary = await collectJobsFromSources(
      [makeStaticSource('greenhouse-acme', 'Greenhouse (Acme)', [greenhouseDuplicate])],
      repository
    );

    assert.equal(firstSummary.totalInserted, 1);
    assert.equal(firstSummary.totalUpdated, 0);
    assert.equal(secondSummary.totalInserted, 0);
    assert.equal(secondSummary.totalUpdated, 1);

    const jobCountRow = db.rawDatabase.prepare('SELECT COUNT(*) as cnt FROM jobs').get() as {
      cnt: number;
    };
    const queueCountRow = db.rawDatabase
      .prepare('SELECT COUNT(*) as cnt FROM analysis_queue')
      .get() as { cnt: number };
    const storedJob = db.rawDatabase
      .prepare('SELECT raw_description, contacts_json FROM jobs LIMIT 1')
      .get() as { raw_description: string; contacts_json: string };

    assert.equal(jobCountRow.cnt, 1);
    assert.equal(queueCountRow.cnt, 1);
    assert.match(storedJob.raw_description, /Updated description/);
    assert.match(storedJob.contacts_json, /hr@acme\.dev/);
  });

  it('orders persistent analysis_queue by Priority A > B > C and supports retry without job loss', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);

    const jobs: RawDiscoveredJob[] = [
      {
        sourceId: 'src-mix',
        sourceName: 'Mix',
        externalId: 'c1',
        originalUrl: 'https://example.com/c1',
        title: 'AI Response Quality Analyst',
        company: 'EvalCo',
        rawDescription: 'AI evaluation and data quality remote.',
        location: 'Worldwide',
        workFormatHint: 'remote',
        employmentTypeHint: 'contract',
        salaryTextHint: null,
        publishedAt: null
      },
      {
        sourceId: 'src-mix',
        sourceName: 'Mix',
        externalId: 'b1',
        originalUrl: 'https://example.com/b1',
        title: 'Manual QA Engineer',
        company: 'TestCo',
        rawDescription: 'Manual testing and Jira.',
        location: 'Remote',
        workFormatHint: 'remote',
        employmentTypeHint: 'full_time',
        salaryTextHint: null,
        publishedAt: null
      },
      {
        sourceId: 'src-mix',
        sourceName: 'Mix',
        externalId: 'a1',
        originalUrl: 'https://example.com/a1',
        title: 'React TypeScript Developer',
        company: 'FrontCo',
        rawDescription: 'React, Next.js, TypeScript, Material UI.',
        location: 'Odesa, Ukraine',
        workFormatHint: 'hybrid',
        employmentTypeHint: 'full_time',
        salaryTextHint: '$1500',
        publishedAt: null
      }
    ];

    await collectJobsFromSources([makeStaticSource('src-mix', 'Mix', jobs)], repository);

    const batch = await repository.claimNextPendingBatch(10);
    assert.equal(batch.length, 3);
    assert.equal(batch[0]?.priorityRank, 1);
    assert.equal(batch[1]?.priorityRank, 2);
    assert.equal(batch[2]?.priorityRank, 3);

    await repository.scheduleRetry(batch[0]!.id, '429 AI Quota Exhausted', 0);
    const retriedBatch = await repository.claimNextPendingBatch(10);
    assert.equal(retriedBatch.length, 1);
    assert.equal(retriedBatch[0]?.id, batch[0]?.id);
    assert.equal(retriedBatch[0]?.attempts, 2);
    assert.equal(retriedBatch[0]?.lastError, '429 AI Quota Exhausted');
  });

  it('isolates source failures so healthy sources continue collecting', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);

    const healthyJob: RawDiscoveredJob = {
      sourceId: 'healthy-src',
      sourceName: 'Healthy Source',
      externalId: 'ok-1',
      originalUrl: 'https://example.com/ok-1',
      title: 'Frontend Developer',
      company: 'GoodCo',
      rawDescription: 'React and TypeScript.',
      location: 'Remote',
      workFormatHint: 'remote',
      employmentTypeHint: 'full_time',
      salaryTextHint: null,
      publishedAt: null
    };

    const summary = await collectJobsFromSources(
      [
        makeFailingSource('broken-src', 'Broken Source', 'Network timeout'),
        makeStaticSource('healthy-src', 'Healthy Source', [healthyJob])
      ],
      repository
    );

    assert.equal(summary.sourcesAttempted, 2);
    assert.equal(summary.sourcesFailed, 1);
    assert.equal(summary.sourcesSucceeded, 1);
    assert.equal(summary.totalInserted, 1);
    assert.equal(summary.sourceErrors[0]?.sourceId, 'broken-src');

    const brokenSourceRow = db.rawDatabase
      .prepare('SELECT consecutive_failures, last_error FROM sources WHERE id = ?')
      .get('broken-src') as { consecutive_failures: number; last_error: string };

    assert.equal(brokenSourceRow.consecutive_failures, 1);
    assert.equal(brokenSourceRow.last_error, 'Network timeout');
  });
});
