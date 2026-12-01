import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseAndValidateAiAnalysis } from '../src/core/aiAnalysisValidator.js';
import { AiRouter } from '../src/core/aiRouter.js';
import { processAnalysisQueueBatch } from '../src/core/analysisProcessor.js';
import { collectJobsFromSources } from '../src/core/jobCollector.js';
import type { AiAnalysisInput, AiAnalysisProvider, JobSourceAdapter } from '../src/domain/interfaces.js';
import type { RawDiscoveredJob, StructuredJobAnalysis } from '../src/domain/types.js';
import { AiProviderError } from '../src/providers/ai/aiErrors.js';
import { GeminiProvider } from '../src/providers/ai/geminiProvider.js';
import { D1JobRepository } from '../src/worker/d1Repository.js';
import { createValidAiJsonString } from './helpers/aiTestFixtures.js';
import { InMemoryD1Database } from './helpers/inMemoryD1.js';

function createMockSuccessProvider(name: string): AiAnalysisProvider {
  return {
    providerName: name,
    isEnabled: () => true,
    isConfigured: () => true,
    async analyzeVacancy(input: AiAnalysisInput): Promise<StructuredJobAnalysis> {
      return parseAndValidateAiAnalysis(createValidAiJsonString(), input, name);
    }
  };
}

function createMockFailingProvider(
  name: string,
  kind: 'rate_limit' | 'auth' | 'http_error',
  retryable = false
): AiAnalysisProvider {
  return {
    providerName: name,
    isEnabled: () => true,
    isConfigured: () => true,
    async analyzeVacancy(): Promise<StructuredJobAnalysis> {
      throw new AiProviderError({
        providerName: name,
        kind,
        message: `${name} failed (${kind})`,
        retryableOnSameProvider: retryable,
        fallbackToNextProvider: true
      });
    }
  };
}

describe('AiRouter and persistent analysisProcessor', () => {
  it('falls back from rate-limited primary provider to secondary provider', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);

    const source: JobSourceAdapter = {
      sourceId: 'test-src',
      sourceName: 'TestSource',
      sourceType: 'api',
      async fetchLatestJobs() {
        return [
          {
            sourceId: 'test-src',
            sourceName: 'TestSource',
            externalId: '1',
            originalUrl: 'https://example.com/1',
            title: 'React TypeScript Developer',
            company: 'FallbackCo',
            rawDescription: 'React, TypeScript, Next.js remote.',
            location: 'Remote',
            workFormatHint: 'remote',
            employmentTypeHint: 'full_time',
            salaryTextHint: null,
            publishedAt: null
          }
        ];
      }
    };

    await collectJobsFromSources([source], repository);

    const router = new AiRouter(
      [
        createMockFailingProvider('gemini', 'rate_limit'),
        createMockSuccessProvider('groq')
      ],
      { maxRetriesPerProvider: 1, baseBackoffMs: 0 }
    );

    const summary = await processAnalysisQueueBatch(repository, router);
    assert.equal(summary.analyzedCount, 1);

    const jobRow = db.rawDatabase
      .prepare('SELECT status, hireability_score, ai_analysis_json FROM jobs LIMIT 1')
      .get() as { status: string; hireability_score: number; ai_analysis_json: string };

    assert.equal(jobRow.status, 'analyzed');
    assert.equal(jobRow.hireability_score, 84);
    assert.match(jobRow.ai_analysis_json, /"aiProviderUsed":"groq"/);
  });

  it('keeps jobs queued and stops batch gracefully when all providers are exhausted', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);

    const source: JobSourceAdapter = {
      sourceId: 'test-src',
      sourceName: 'TestSource',
      sourceType: 'api',
      async fetchLatestJobs() {
        return [
          {
            sourceId: 'test-src',
            sourceName: 'TestSource',
            externalId: '1',
            originalUrl: 'https://example.com/1',
            title: 'Frontend Developer',
            company: 'Co1',
            rawDescription: 'React and TypeScript.',
            location: 'Remote',
            workFormatHint: 'remote',
            employmentTypeHint: 'full_time',
            salaryTextHint: null,
            publishedAt: null
          },
          {
            sourceId: 'test-src',
            sourceName: 'TestSource',
            externalId: '2',
            originalUrl: 'https://example.com/2',
            title: 'Next.js Developer',
            company: 'Co2',
            rawDescription: 'Next.js and React.',
            location: 'Remote',
            workFormatHint: 'remote',
            employmentTypeHint: 'full_time',
            salaryTextHint: null,
            publishedAt: null
          }
        ];
      }
    };

    await collectJobsFromSources([source], repository);

    const router = new AiRouter(
      [
        createMockFailingProvider('gemini', 'rate_limit'),
        createMockFailingProvider('groq', 'rate_limit')
      ],
      { maxRetriesPerProvider: 0, baseBackoffMs: 0 }
    );

    const summary = await processAnalysisQueueBatch(repository, router, {
      batchSize: 5,
      quotaExhaustedDelaySeconds: 600
    });

    assert.equal(summary.stoppedDueToQuotaExhaustion, true);
    assert.equal(summary.analyzedCount, 0);
    assert.equal(summary.rescheduledCount, 2);

    const pendingRows = db.rawDatabase
      .prepare("SELECT status, attempts FROM analysis_queue WHERE status = 'pending'")
      .all() as Array<{ status: string; attempts: number }>;

    assert.equal(pendingRows.length, 2);
    assert.equal(pendingRows.some((row) => row.attempts === 0), true);
  });

  it('skips re-analysis when vacancy content is unchanged and re-queues when content changes', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);
    let descriptionText = 'React and TypeScript initial description.';

    const source: JobSourceAdapter = {
      sourceId: 'test-src',
      sourceName: 'TestSource',
      sourceType: 'api',
      async fetchLatestJobs(): Promise<RawDiscoveredJob[]> {
        return [
          {
            sourceId: 'test-src',
            sourceName: 'TestSource',
            externalId: '1',
            originalUrl: 'https://example.com/1',
            title: 'Frontend Developer',
            company: 'StableCo',
            rawDescription: descriptionText,
            location: 'Remote',
            workFormatHint: 'remote',
            employmentTypeHint: 'full_time',
            salaryTextHint: null,
            publishedAt: null
          }
        ];
      }
    };

    const router = new AiRouter([createMockSuccessProvider('gemini')], {
      maxRetriesPerProvider: 0,
      baseBackoffMs: 0
    });

    await collectJobsFromSources([source], repository);
    const firstRun = await processAnalysisQueueBatch(repository, router);
    assert.equal(firstRun.analyzedCount, 1);

    const unchangedCollect = await collectJobsFromSources([source], repository);
    assert.equal(unchangedCollect.totalUpdated, 1);
    const secondRun = await processAnalysisQueueBatch(repository, router);
    assert.equal(secondRun.claimedCount, 0);

    descriptionText = 'React, TypeScript, and Next.js. Salary updated to $2000.';
    await collectJobsFromSources([source], repository);
    const thirdRun = await processAnalysisQueueBatch(repository, router);
    assert.equal(thirdRun.analyzedCount, 1);
  });

  it('processes Priority A before B and C, enforces maxAttempts, and recovers stale processing items', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);
    const analyzedOrder: string[] = [];

    const source: JobSourceAdapter = {
      sourceId: 'test-src',
      sourceName: 'TestSource',
      sourceType: 'api',
      async fetchLatestJobs() {
        return [
          {
            sourceId: 'test-src',
            sourceName: 'TestSource',
            externalId: 'c1',
            originalUrl: 'https://example.com/c1',
            title: 'AI Evaluator',
            company: 'CoC',
            rawDescription: 'AI evaluation remote.',
            location: 'Remote',
            workFormatHint: 'remote',
            employmentTypeHint: 'contract',
            salaryTextHint: null,
            publishedAt: null
          },
          {
            sourceId: 'test-src',
            sourceName: 'TestSource',
            externalId: 'a1',
            originalUrl: 'https://example.com/a1',
            title: 'React TypeScript Engineer',
            company: 'CoA',
            rawDescription: 'React and TypeScript.',
            location: 'Remote',
            workFormatHint: 'remote',
            employmentTypeHint: 'full_time',
            salaryTextHint: null,
            publishedAt: null
          },
          {
            sourceId: 'test-src',
            sourceName: 'TestSource',
            externalId: 'b1',
            originalUrl: 'https://example.com/b1',
            title: 'Manual QA Engineer',
            company: 'CoB',
            rawDescription: 'Manual testing and Jira.',
            location: 'Remote',
            workFormatHint: 'remote',
            employmentTypeHint: 'full_time',
            salaryTextHint: null,
            publishedAt: null
          }
        ];
      }
    };

    await collectJobsFromSources([source], repository);

    db.rawDatabase.exec(
      "UPDATE analysis_queue SET status = 'processing', updated_at = datetime('now', '-60 minutes') WHERE priority_rank = 1"
    );

    const trackingProvider: AiAnalysisProvider = {
      providerName: 'tracker',
      isEnabled: () => true,
      isConfigured: () => true,
      async analyzeVacancy(input: AiAnalysisInput): Promise<StructuredJobAnalysis> {
        analyzedOrder.push(`${input.priority}:${input.job.company}`);
        return parseAndValidateAiAnalysis(createValidAiJsonString(), input, 'tracker');
      }
    };

    const router = new AiRouter([trackingProvider], {
      maxRetriesPerProvider: 0,
      baseBackoffMs: 0
    });

    const summary = await processAnalysisQueueBatch(repository, router, {
      batchSize: 10,
      staleProcessingTimeoutMinutes: 30
    });

    assert.equal(summary.recoveredStaleItems, 1);
    assert.equal(summary.analyzedCount, 3);
    assert.deepEqual(analyzedOrder, ['A:CoA', 'B:CoB', 'C:CoC']);

    await collectJobsFromSources(
      [
        {
          sourceId: 'test-src',
          sourceName: 'TestSource',
          sourceType: 'api',
          async fetchLatestJobs() {
            return [
              {
                sourceId: 'test-src',
                sourceName: 'TestSource',
                externalId: 'fail-1',
                originalUrl: 'https://example.com/fail-1',
                title: 'Frontend Developer',
                company: 'FailCo',
                rawDescription: 'React.',
                location: 'Remote',
                workFormatHint: 'remote',
                employmentTypeHint: 'full_time',
                salaryTextHint: null,
                publishedAt: null
              }
            ];
          }
        }
      ],
      repository
    );

    db.rawDatabase.exec("UPDATE analysis_queue SET attempts = 4, max_attempts = 5 WHERE status = 'pending'");
    const failingRouter = new AiRouter(
      [
        {
          providerName: 'broken',
          isEnabled: () => true,
          isConfigured: () => true,
          async analyzeVacancy(): Promise<StructuredJobAnalysis> {
            throw new AiProviderError({
              providerName: 'broken',
              kind: 'invalid_response',
              message: 'Corrupted payload',
              retryableOnSameProvider: false,
              fallbackToNextProvider: false
            });
          }
        }
      ],
      { maxRetriesPerProvider: 0, baseBackoffMs: 0 }
    );

    const failSummary = await processAnalysisQueueBatch(repository, failingRouter);
    assert.equal(failSummary.failedPermanentlyCount, 1);
  });

  it('waits once on rpm_or_tpm 429 with retryAfterSeconds and skips daily_quota providers for the rest of the run', async () => {
    let groqCalls = 0;
    let geminiCalls = 0;
    const sleptMs: number[] = [];

    const dailyExhaustedGemini: AiAnalysisProvider = {
      providerName: 'gemini',
      isEnabled: () => true,
      isConfigured: () => true,
      async analyzeVacancy(): Promise<StructuredJobAnalysis> {
        geminiCalls += 1;
        throw new AiProviderError({
          providerName: 'gemini',
          kind: 'rate_limit',
          message: 'gemini HTTP 429 (daily_quota): Requests per day limit reached',
          retryableOnSameProvider: false,
          fallbackToNextProvider: true,
          httpStatus: 429,
          quotaScope: 'daily_quota'
        });
      }
    };

    const tpmGroq: AiAnalysisProvider = {
      providerName: 'groq',
      isEnabled: () => true,
      isConfigured: () => true,
      async analyzeVacancy(input: AiAnalysisInput): Promise<StructuredJobAnalysis> {
        groqCalls += 1;
        if (groqCalls === 1) {
          throw new AiProviderError({
            providerName: 'groq',
            kind: 'rate_limit',
            message: 'groq HTTP 429 (rpm_or_tpm, retryAfter=12s): Tokens per minute limit',
            retryableOnSameProvider: true,
            fallbackToNextProvider: true,
            httpStatus: 429,
            retryAfterSeconds: 12,
            quotaScope: 'rpm_or_tpm'
          });
        }
        return parseAndValidateAiAnalysis(createValidAiJsonString(), input, 'groq');
      }
    };

    const router = new AiRouter([dailyExhaustedGemini, tpmGroq], {
      maxRetriesPerProvider: 0,
      sleepFn: async (ms) => {
        sleptMs.push(ms);
      }
    });

    const sampleInput: AiAnalysisInput = {
      job: {
        sourceId: 's1',
        sourceName: 'S1',
        externalId: '1',
        originalUrl: 'https://example.com/1',
        title: 'Frontend Developer',
        company: 'Co',
        rawDescription: 'React TypeScript',
        location: 'Remote',
        workFormatHint: 'remote',
        employmentTypeHint: 'full_time',
        salaryTextHint: null,
        publishedAt: null
      },
      canonicalUrl: 'https://example.com/1',
      priority: 'A',
      matchedCategoryLabel: 'Frontend',
      candidateProfile: (await import('../src/domain/candidateProfile.js')).CORE_CANDIDATE_PROFILE,
      recentFeedbackSummary: null
    };

    const firstRes = await router.analyzeVacancy(sampleInput);
    const secondRes = await router.analyzeVacancy(sampleInput);

    assert.equal(firstRes.aiProviderUsed, 'groq');
    assert.equal(secondRes.aiProviderUsed, 'groq');
    assert.deepEqual(sleptMs, [13000]);
    assert.equal(geminiCalls, 1);
    assert.equal(groqCalls, 3);
  });

  it('continues processing remaining batch items when one vacancy fails with invalid_response', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);

    await collectJobsFromSources(
      [
        {
          sourceId: 'src-batch',
          sourceName: 'BatchSource',
          sourceType: 'api',
          async fetchLatestJobs() {
            return [
              {
                sourceId: 'src-batch',
                sourceName: 'BatchSource',
                externalId: 'bad-1',
                originalUrl: 'https://example.com/bad-1',
                title: 'React Developer Bad',
                company: 'BadCo',
                rawDescription: 'React TypeScript',
                location: 'Remote',
                workFormatHint: 'remote',
                employmentTypeHint: 'full_time',
                salaryTextHint: null,
                publishedAt: null
              },
              {
                sourceId: 'src-batch',
                sourceName: 'BatchSource',
                externalId: 'good-2',
                originalUrl: 'https://example.com/good-2',
                title: 'React Developer Good',
                company: 'GoodCo',
                rawDescription: 'React TypeScript',
                location: 'Remote',
                workFormatHint: 'remote',
                employmentTypeHint: 'full_time',
                salaryTextHint: null,
                publishedAt: null
              }
            ];
          }
        }
      ],
      repository
    );

    const selectiveGroq: AiAnalysisProvider = {
      providerName: 'groq',
      isEnabled: () => true,
      isConfigured: () => true,
      async analyzeVacancy(input: AiAnalysisInput): Promise<StructuredJobAnalysis> {
        if (input.job.company === 'BadCo') {
          throw new AiProviderError({
            providerName: 'groq',
            kind: 'invalid_response',
            message: 'Malformed JSON for BadCo',
            retryableOnSameProvider: false,
            fallbackToNextProvider: true
          });
        }
        return parseAndValidateAiAnalysis(createValidAiJsonString(), input, 'groq');
      }
    };

    const router = new AiRouter(
      [
        createMockFailingProvider('gemini', 'rate_limit'),
        selectiveGroq
      ],
      { maxRetriesPerProvider: 0, baseBackoffMs: 0 }
    );

    const summary = await processAnalysisQueueBatch(repository, router, { batchSize: 5 });
    assert.equal(summary.stoppedDueToQuotaExhaustion, false);
    assert.equal(summary.analyzedCount, 1);
    assert.equal(summary.rescheduledCount, 1);
  });

  it('switches to Groq on Gemini daily_quota 429 and analyzes the exact same vacancy', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);

    await collectJobsFromSources(
      [
        {
          sourceId: 'src-fallback',
          sourceName: 'FallbackSource',
          sourceType: 'api',
          async fetchLatestJobs() {
            return [
              {
                sourceId: 'src-fallback',
                sourceName: 'FallbackSource',
                externalId: 'job-fallback-1',
                originalUrl: 'https://example.com/fb-1',
                title: 'Senior Frontend Engineer',
                company: 'FallbackTargetCo',
                rawDescription: 'React TypeScript Frontend Specialist',
                location: 'Remote',
                workFormatHint: 'remote',
                employmentTypeHint: 'full_time',
                salaryTextHint: '$3000',
                publishedAt: null
              }
            ];
          }
        }
      ],
      repository
    );

    let geminiInvocationCount = 0;
    let groqReceivedInputTitle = '';

    const geminiQuotaExhausted: AiAnalysisProvider = {
      providerName: 'gemini',
      isEnabled: () => true,
      isConfigured: () => true,
      async analyzeVacancy(): Promise<StructuredJobAnalysis> {
        geminiInvocationCount += 1;
        throw new AiProviderError({
          providerName: 'gemini',
          kind: 'rate_limit',
          quotaScope: 'daily_quota',
          message: 'Gemini free tier quota exhausted 429',
          retryableOnSameProvider: false,
          fallbackToNextProvider: true
        });
      }
    };

    const groqSuccessfulProvider: AiAnalysisProvider = {
      providerName: 'groq',
      isEnabled: () => true,
      isConfigured: () => true,
      async analyzeVacancy(input: AiAnalysisInput): Promise<StructuredJobAnalysis> {
        groqReceivedInputTitle = input.job.title;
        return parseAndValidateAiAnalysis(createValidAiJsonString(), input, 'groq');
      }
    };

    const router = new AiRouter([geminiQuotaExhausted, groqSuccessfulProvider], {
      maxRetriesPerProvider: 0,
      baseBackoffMs: 0
    });

    const summary = await processAnalysisQueueBatch(repository, router, { batchSize: 5 });
    assert.equal(geminiInvocationCount, 1);
    assert.equal(groqReceivedInputTitle, 'Senior Frontend Engineer');
    assert.equal(summary.analyzedCount, 1);
    assert.equal(summary.stoppedDueToQuotaExhaustion, false);

    const row = db.rawDatabase
      .prepare('SELECT status, ai_analysis_json FROM jobs LIMIT 1')
      .get() as { status: string; ai_analysis_json: string };
    assert.equal(row.status, 'analyzed');
    assert.match(row.ai_analysis_json, /"aiProviderUsed":"groq"/);
  });

  it('switches to Groq on Gemini HTTP 503 high demand spike and completes analysis', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);

    await collectJobsFromSources(
      [
        {
          sourceId: 'src-503',
          sourceName: 'Source503',
          sourceType: 'api',
          async fetchLatestJobs() {
            return [
              {
                sourceId: 'src-503',
                sourceName: 'Source503',
                externalId: 'job-503-1',
                originalUrl: 'https://example.com/503-1',
                title: 'Middle React Engineer',
                company: 'SpikeCo',
                rawDescription: 'React TypeScript',
                location: 'Remote',
                workFormatHint: 'remote',
                employmentTypeHint: 'full_time',
                salaryTextHint: '$2500',
                publishedAt: null
              }
            ];
          }
        }
      ],
      repository
    );

    let geminiCalls = 0;
    let groqCalls = 0;

    const gemini503Provider: AiAnalysisProvider = {
      providerName: 'gemini',
      isEnabled: () => true,
      isConfigured: () => true,
      async analyzeVacancy(): Promise<StructuredJobAnalysis> {
        geminiCalls += 1;
        throw new AiProviderError({
          providerName: 'gemini',
          kind: 'http_error',
          httpStatus: 503,
          message: 'gemini server error (HTTP 503): This model is currently experiencing high demand.',
          retryableOnSameProvider: true,
          fallbackToNextProvider: true
        });
      }
    };

    const groqFallbackProvider: AiAnalysisProvider = {
      providerName: 'groq',
      isEnabled: () => true,
      isConfigured: () => true,
      async analyzeVacancy(input: AiAnalysisInput): Promise<StructuredJobAnalysis> {
        groqCalls += 1;
        return parseAndValidateAiAnalysis(createValidAiJsonString(), input, 'groq:openai/gpt-oss-20b');
      }
    };

    const router = new AiRouter([gemini503Provider, groqFallbackProvider], {
      maxRetriesPerProvider: 1,
      baseBackoffMs: 0
    });

    const summary = await processAnalysisQueueBatch(repository, router, { batchSize: 5 });
    assert.equal(geminiCalls, 2);
    assert.equal(groqCalls, 1);
    assert.equal(summary.analyzedCount, 1);
    assert.equal(summary.stoppedDueToQuotaExhaustion, false);

    const row = db.rawDatabase
      .prepare('SELECT status, ai_analysis_json FROM jobs LIMIT 1')
      .get() as { status: string; ai_analysis_json: string };
    assert.equal(row.status, 'analyzed');
    assert.match(row.ai_analysis_json, /"aiProviderUsed":"groq:openai\/gpt-oss-20b"/);
  });

  it('keeps vacancy in analysis queue without losing it when Gemini 429 and Groq returns unrepairable JSON', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);

    await collectJobsFromSources(
      [
        {
          sourceId: 'src-broken-groq',
          sourceName: 'BrokenGroqSource',
          sourceType: 'api',
          async fetchLatestJobs() {
            return [
              {
                sourceId: 'src-broken-groq',
                sourceName: 'BrokenGroqSource',
                externalId: 'job-unrepairable',
                originalUrl: 'https://example.com/unrepairable',
                title: 'Frontend Engineer Malformed',
                company: 'BrokenCo',
                rawDescription: 'React TypeScript',
                location: 'Remote',
                workFormatHint: 'remote',
                employmentTypeHint: 'full_time',
                salaryTextHint: null,
                publishedAt: null
              }
            ];
          }
        }
      ],
      repository
    );

    const geminiDailyQuota: AiAnalysisProvider = {
      providerName: 'gemini',
      isEnabled: () => true,
      isConfigured: () => true,
      async analyzeVacancy(): Promise<StructuredJobAnalysis> {
        throw new AiProviderError({
          providerName: 'gemini',
          kind: 'rate_limit',
          quotaScope: 'daily_quota',
          message: 'Gemini daily quota reached',
          retryableOnSameProvider: false,
          fallbackToNextProvider: true
        });
      }
    };

    const groqUnrepairableJson: AiAnalysisProvider = {
      providerName: 'groq',
      isEnabled: () => true,
      isConfigured: () => true,
      async analyzeVacancy(): Promise<StructuredJobAnalysis> {
        throw new AiProviderError({
          providerName: 'groq',
          kind: 'invalid_response',
          message: 'Malformed JSON from groq: Unexpected token',
          retryableOnSameProvider: false,
          fallbackToNextProvider: true
        });
      }
    };

    const router = new AiRouter([geminiDailyQuota, groqUnrepairableJson], {
      maxRetriesPerProvider: 0,
      baseBackoffMs: 0
    });

    const summary = await processAnalysisQueueBatch(repository, router, { batchSize: 5 });
    assert.equal(summary.analyzedCount, 0);
    assert.equal(summary.stoppedDueToQuotaExhaustion, true);

    const queueRow = db.rawDatabase
      .prepare('SELECT status, attempts, last_error FROM analysis_queue LIMIT 1')
      .get() as { status: string; attempts: number; last_error: string };

    assert.equal(queueRow.status, 'pending');
    assert.match(queueRow.last_error, /All AI providers unavailable or exhausted/);

    const jobRow = db.rawDatabase
      .prepare('SELECT status FROM jobs LIMIT 1')
      .get() as { status: string };
    assert.equal(jobRow.status, 'queued_for_ai');
  });

  it('preserves all queue items and stops batch gracefully when all providers are unavailable', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);

    await collectJobsFromSources(
      [
        {
          sourceId: 'src-all-down',
          sourceName: 'AllDownSource',
          sourceType: 'api',
          async fetchLatestJobs() {
            return [
              {
                sourceId: 'src-all-down',
                sourceName: 'AllDownSource',
                externalId: 'job-down-1',
                originalUrl: 'https://example.com/down-1',
                title: 'Frontend 1',
                company: 'DownCo 1',
                rawDescription: 'React',
                location: 'Remote',
                workFormatHint: 'remote',
                employmentTypeHint: 'full_time',
                salaryTextHint: null,
                publishedAt: null
              },
              {
                sourceId: 'src-all-down',
                sourceName: 'AllDownSource',
                externalId: 'job-down-2',
                originalUrl: 'https://example.com/down-2',
                title: 'Frontend 2',
                company: 'DownCo 2',
                rawDescription: 'React',
                location: 'Remote',
                workFormatHint: 'remote',
                employmentTypeHint: 'full_time',
                salaryTextHint: null,
                publishedAt: null
              }
            ];
          }
        }
      ],
      repository
    );

    const router = new AiRouter(
      [
        createMockFailingProvider('gemini', 'rate_limit'),
        createMockFailingProvider('groq', 'rate_limit')
      ],
      { maxRetriesPerProvider: 0, baseBackoffMs: 0 }
    );

    const summary = await processAnalysisQueueBatch(repository, router, { batchSize: 5 });
    assert.equal(summary.analyzedCount, 0);
    assert.equal(summary.stoppedDueToQuotaExhaustion, true);

    const allQueueRows = db.rawDatabase
      .prepare('SELECT status FROM analysis_queue')
      .all() as Array<{ status: string }>;

    assert.equal(allQueueRows.length, 2);
    assert.ok(allQueueRows.every((item) => item.status === 'pending'));
  });

  it('marks rate-limited provider as exhausted when retry wait fails, preventing repeated calls on next items', async () => {
    let persistentFailingCalls = 0;
    const persistentFailingGroq: AiAnalysisProvider = {
      providerName: 'groq',
      isEnabled: () => true,
      isConfigured: () => true,
      async analyzeVacancy(): Promise<StructuredJobAnalysis> {
        persistentFailingCalls += 1;
        throw new AiProviderError({
          providerName: 'groq',
          kind: 'rate_limit',
          quotaScope: 'rpm_or_tpm',
          message: 'Rate limit TPM 429',
          retryableOnSameProvider: true,
          fallbackToNextProvider: true,
          retryAfterSeconds: 2
        });
      }
    };

    const router = new AiRouter([persistentFailingGroq], {
      maxRetriesPerProvider: 0,
      sleepFn: async () => undefined
    });

    const sampleInput: AiAnalysisInput = {
      job: {
        sourceId: 's1',
        sourceName: 'S1',
        externalId: '1',
        originalUrl: 'https://example.com/1',
        title: 'Frontend Developer',
        company: 'Co',
        rawDescription: 'React TypeScript',
        location: 'Remote',
        workFormatHint: 'remote',
        employmentTypeHint: 'full_time',
        salaryTextHint: null,
        publishedAt: null
      },
      canonicalUrl: 'https://example.com/1',
      priority: 'A',
      matchedCategoryLabel: 'Frontend',
      candidateProfile: (await import('../src/domain/candidateProfile.js')).CORE_CANDIDATE_PROFILE,
      recentFeedbackSummary: null
    };

    await assert.rejects(() => router.analyzeVacancy(sampleInput));
    assert.equal(persistentFailingCalls, 2);

    await assert.rejects(() => router.analyzeVacancy(sampleInput));
    assert.equal(persistentFailingCalls, 2);
  });

  it('switches from Gemini Flash on daily_quota to Gemini Flash-Lite and skips exhausted Flash on next call', async () => {
    let flashCalls = 0;
    let liteCalls = 0;

    const flashProvider = new GeminiProvider({
      apiKey: 'test-gemini-key',
      modelName: 'gemini-2.5-flash',
      fetchFn: (async () => {
        flashCalls += 1;
        return new Response(
          JSON.stringify({ error: { message: 'Quota exceeded for requests per day (RPD)' } }),
          { status: 429 }
        );
      }) as typeof fetch
    });

    const liteProvider = new GeminiProvider({
      providerName: 'gemini-lite',
      apiKey: 'test-gemini-key',
      modelName: 'gemini-3.5-flash-lite',
      fetchFn: (async () => {
        liteCalls += 1;
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: createValidAiJsonString() }] } }]
          }),
          { status: 200 }
        );
      }) as typeof fetch
    });

    const groqProvider = createMockSuccessProvider('groq');
    const router = new AiRouter([flashProvider, liteProvider, groqProvider], {
      sleepFn: async () => undefined
    });

    const sampleInput: AiAnalysisInput = {
      job: {
        sourceId: 'dou-rss',
        sourceName: 'DOU',
        externalId: 'lite-1',
        originalUrl: 'https://example.com/lite-1',
        title: 'React Developer',
        company: 'Acme',
        rawDescription: 'React TypeScript',
        location: 'Remote',
        workFormatHint: 'remote',
        employmentTypeHint: 'full_time',
        salaryTextHint: null,
        publishedAt: null
      },
      canonicalUrl: 'https://example.com/lite-1',
      priority: 'A',
      matchedCategoryLabel: 'Frontend',
      candidateProfile: (await import('../src/domain/candidateProfile.js')).CORE_CANDIDATE_PROFILE,
      recentFeedbackSummary: null
    };

    const first = await router.analyzeVacancy(sampleInput);
    assert.equal(first.aiProviderUsed, 'gemini-lite:gemini-3.5-flash-lite');
    assert.equal(flashCalls, 1);
    assert.equal(liteCalls, 1);

    const second = await router.analyzeVacancy(sampleInput);
    assert.equal(second.aiProviderUsed, 'gemini-lite:gemini-3.5-flash-lite');
    assert.equal(flashCalls, 1);
    assert.equal(liteCalls, 2);
  });

  it('switches from Gemini Flash on rpm_or_tpm rate_limit directly to available Gemini Flash-Lite', async () => {
    const flashProvider = createMockFailingProvider('gemini', 'rate_limit');
    const liteProvider = createMockSuccessProvider('gemini-lite');
    const groqProvider = createMockSuccessProvider('groq');

    const router = new AiRouter([flashProvider, liteProvider, groqProvider], {
      sleepFn: async () => undefined
    });

    const sampleInput: AiAnalysisInput = {
      job: {
        sourceId: 'dou-rss',
        sourceName: 'DOU',
        externalId: 'lite-2',
        originalUrl: 'https://example.com/lite-2',
        title: 'TypeScript Engineer',
        company: 'Acme',
        rawDescription: 'TypeScript Next.js',
        location: 'Remote',
        workFormatHint: 'remote',
        employmentTypeHint: 'full_time',
        salaryTextHint: null,
        publishedAt: null
      },
      canonicalUrl: 'https://example.com/lite-2',
      priority: 'A',
      matchedCategoryLabel: 'Frontend',
      candidateProfile: (await import('../src/domain/candidateProfile.js')).CORE_CANDIDATE_PROFILE,
      recentFeedbackSummary: null
    };

    const result = await router.analyzeVacancy(sampleInput);
    assert.equal(result.aiProviderUsed, 'gemini-lite');
  });

  it('does not block Groq and OpenRouter when Gemini Flash-Lite fails', async () => {
    const flashProvider = createMockFailingProvider('gemini', 'rate_limit');
    const liteProvider = createMockFailingProvider('gemini-lite', 'http_error');
    const groqProvider = createMockFailingProvider('groq', 'rate_limit');
    const openRouterProvider = createMockSuccessProvider('openrouter');

    const router = new AiRouter([flashProvider, liteProvider, groqProvider, openRouterProvider], {
      sleepFn: async () => undefined
    });

    const sampleInput: AiAnalysisInput = {
      job: {
        sourceId: 'dou-rss',
        sourceName: 'DOU',
        externalId: 'lite-3',
        originalUrl: 'https://example.com/lite-3',
        title: 'Frontend Engineer',
        company: 'Acme',
        rawDescription: 'React',
        location: 'Remote',
        workFormatHint: 'remote',
        employmentTypeHint: 'full_time',
        salaryTextHint: null,
        publishedAt: null
      },
      canonicalUrl: 'https://example.com/lite-3',
      priority: 'A',
      matchedCategoryLabel: 'Frontend',
      candidateProfile: (await import('../src/domain/candidateProfile.js')).CORE_CANDIDATE_PROFILE,
      recentFeedbackSummary: null
    };

    const result = await router.analyzeVacancy(sampleInput);
    assert.equal(result.aiProviderUsed, 'openrouter');
  });

  it('skips both Gemini providers when GEMINI_API_KEY is missing', async () => {
    const flashProvider = new GeminiProvider({ apiKey: undefined });
    const liteProvider = new GeminiProvider({
      providerName: 'gemini-lite',
      apiKey: '',
      modelName: 'gemini-2.5-flash-lite'
    });
    const groqProvider = createMockSuccessProvider('groq');

    assert.equal(flashProvider.isConfigured(), false);
    assert.equal(liteProvider.isConfigured(), false);

    const router = new AiRouter([flashProvider, liteProvider, groqProvider], {
      sleepFn: async () => undefined
    });

    const sampleInput: AiAnalysisInput = {
      job: {
        sourceId: 'dou-rss',
        sourceName: 'DOU',
        externalId: 'lite-4',
        originalUrl: 'https://example.com/lite-4',
        title: 'Frontend Engineer',
        company: 'Acme',
        rawDescription: 'React',
        location: 'Remote',
        workFormatHint: 'remote',
        employmentTypeHint: 'full_time',
        salaryTextHint: null,
        publishedAt: null
      },
      canonicalUrl: 'https://example.com/lite-4',
      priority: 'A',
      matchedCategoryLabel: 'Frontend',
      candidateProfile: (await import('../src/domain/candidateProfile.js')).CORE_CANDIDATE_PROFILE,
      recentFeedbackSummary: null
    };

    const result = await router.analyzeVacancy(sampleInput);
    assert.equal(result.aiProviderUsed, 'groq');
  });
});
