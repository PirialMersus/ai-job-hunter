import { errorMessage } from '../utils/request.js';
import { pathToFileURL } from 'node:url';
import { AiRouter, AllAiProvidersUnavailableError } from '../core/aiRouter.js';
import { extractPublicContactsFromVacancy } from '../core/contactExtractor.js';
import {
  computeJobContentHash,
  computeJobDedupeHash,
  normalizeJobUrl
} from '../core/deduplicator.js';
import { evaluateVacancyPreFilter } from '../core/preFilter.js';
import { assessHiringLocation } from '../core/hiringLocation.js';
import { getUserProfileConfig, USER_PROFILES } from '../domain/candidateProfile.js';
import type { JobSourceAdapter } from '../domain/interfaces.js';
import { GeminiProvider } from '../providers/ai/geminiProvider.js';
import { GroqProvider } from '../providers/ai/groqProvider.js';
import { OpenRouterProvider } from '../providers/ai/openRouterProvider.js';
import { ArbeitnowSourceAdapter } from '../providers/sources/arbeitnowSource.js';
import { DjinniRssSourceAdapter } from '../providers/sources/djinniRssSource.js';
import { DouRssSourceAdapter } from '../providers/sources/douRssSource.js';
import { GreenhouseSourceAdapter } from '../providers/sources/greenhouseSource.js';
import { HimalayasSourceAdapter } from '../providers/sources/himalayasSource.js';
import { JobicySourceAdapter } from '../providers/sources/jobicySource.js';
import { LeverSourceAdapter } from '../providers/sources/leverSource.js';
import { RemoteOkSourceAdapter } from '../providers/sources/remoteOkSource.js';
import { RemotiveSourceAdapter } from '../providers/sources/remotiveSource.js';
import { WorkerInternalApiClient, type GeoBlockedDiscovery } from './internalApiClient.js';
import { collectWithGreenhouseCooldown, defaultSourceTiming, type SourceTiming } from './greenhouseCooldown.js';

export interface CollectorRunnerResult {
  lockAcquired: boolean;
  jobsDiscovered: number;
  jobsIngestedNew: number;
  jobsUpdated: number;
  jobsPruned: number;
  jobsAnalyzed: number;
  notificationsSent: number;
  stoppedDueToQuotaExhaustion: boolean;
  sourceFailures: number;
  sourcesProcessed: number;
  jobsFilteredIn: number;
  errorsCount: number;
}

function parseBoardList(rawList: string | undefined): Array<{ token: string; name: string }> {
  if (!rawList || rawList.trim().length === 0) {
    return [];
  }
  return rawList
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      const [token, displayName] = entry.split(':');
      const cleanToken = token!.trim();
      const cleanName = (displayName ?? cleanToken).trim();
      return { token: cleanToken, name: cleanName };
    })
    .filter((item) => item.token.length > 0);
}

export function buildConfiguredSources(env: NodeJS.ProcessEnv): JobSourceAdapter[] {
  const sources: JobSourceAdapter[] = [
    new DouRssSourceAdapter(),
    new DjinniRssSourceAdapter(),
    new ArbeitnowSourceAdapter(),
    new HimalayasSourceAdapter(),
    new RemotiveSourceAdapter(),
    new RemoteOkSourceAdapter(),
    new JobicySourceAdapter(),
    new GreenhouseSourceAdapter({
      boardToken: 'epicgames',
      companyDisplayName: 'Epic Games'
    }),
    new GreenhouseSourceAdapter({
      boardToken: 'riotgames',
      companyDisplayName: 'Riot Games'
    }),
    new GreenhouseSourceAdapter({
      boardToken: 'remedy',
      companyDisplayName: 'Remedy Entertainment'
    }),
    new GreenhouseSourceAdapter({
      boardToken: 'naughtydog',
      companyDisplayName: 'Naughty Dog'
    }),
    new GreenhouseSourceAdapter({
      boardToken: 'bungie',
      companyDisplayName: 'Bungie'
    }),
    new LeverSourceAdapter({
      companySlug: 'crytek',
      companyDisplayName: 'Crytek'
    })
  ];

  for (const board of parseBoardList(env.GREENHOUSE_BOARDS)) {
    sources.push(
      new GreenhouseSourceAdapter({
        boardToken: board.token,
        companyDisplayName: board.name
      })
    );
  }

  for (const board of parseBoardList(env.LEVER_BOARDS)) {
    sources.push(
      new LeverSourceAdapter({
        companySlug: board.token,
        companyDisplayName: board.name
      })
    );
  }

  return sources;
}

export async function runCollectorPipeline(options: {
  env: NodeJS.ProcessEnv;
  apiClient?: WorkerInternalApiClient;
  sources?: JobSourceAdapter[];
  aiRouter?: AiRouter;
  sourceTiming?: SourceTiming;
}): Promise<CollectorRunnerResult> {
  const env = options.env;
  const workerUrl = (env.WORKER_INTERNAL_API_URL ?? '').trim();
  const internalSecret = (env.INTERNAL_API_SECRET ?? '').trim();

  if (!options.apiClient && (!workerUrl || !internalSecret)) {
    throw new Error('WORKER_INTERNAL_API_URL and INTERNAL_API_SECRET are required');
  }

  const apiClient =
    options.apiClient ??
    new WorkerInternalApiClient({
      baseUrl: workerUrl,
      internalApiSecret: internalSecret
    });

  const lockKey = 'collector_and_ai';
  const runId = await apiClient.acquireRunLock(lockKey, 900);
  if (!runId) {
    return {
      lockAcquired: false,
      jobsDiscovered: 0,
      jobsIngestedNew: 0,
      jobsUpdated: 0,
      jobsPruned: 0,
      jobsAnalyzed: 0,
      notificationsSent: 0,
      stoppedDueToQuotaExhaustion: false,
      sourceFailures: 0,
      sourcesProcessed: 0,
      jobsFilteredIn: 0,
      errorsCount: 0
    };
  }

  const result: CollectorRunnerResult = {
    lockAcquired: true,
    jobsDiscovered: 0,
    jobsIngestedNew: 0,
    jobsUpdated: 0,
    jobsPruned: 0,
    jobsAnalyzed: 0,
    notificationsSent: 0,
    stoppedDueToQuotaExhaustion: false,
    sourceFailures: 0,
    sourcesProcessed: 0,
    jobsFilteredIn: 0,
    errorsCount: 0
  };

  let runStatus: 'completed' | 'partial' | 'failed' = 'completed';
  const errorsSummary: string[] = [];
  const skipCollection = (env.SKIP_COLLECTION ?? '').trim().toLowerCase() === 'true';
  const interItemDelayMs = Math.max(
    0,
    Number.parseInt(env.AI_INTER_ITEM_DELAY_MS ?? '8000', 10) || 0
  );

  try {
    if (!skipCollection) {
      const sources = options.sources ?? buildConfiguredSources(env);
      const suppressedPatterns = await apiClient.getSuppressedPatterns();

      await collectWithGreenhouseCooldown({
        sources,
        timing: options.sourceTiming ?? defaultSourceTiming,
        consider: () => { result.sourcesProcessed += 1; },
        load: () => apiClient.getGreenhouseCooldown(),
        save: state => apiClient.setGreenhouseCooldown(state),
        collect: async source => {
          const rawJobs = await source.fetchLatestJobs();
          result.jobsDiscovered += rawJobs.length;

          const acceptedBatch = [];
          const geoBlocked: GeoBlockedDiscovery[] = [];
          const activeProfiles = Object.values(USER_PROFILES);
          for (const job of rawJobs) {
            for (const profile of activeProfiles) {
              const candidateCountry = profile.candidateProfile.locationCountry;
              if (assessHiringLocation(job, candidateCountry).status === 'not_eligible') {
                const canonicalUrl = normalizeJobUrl(job.originalUrl);
                geoBlocked.push({
                  userId: profile.userId,
                  dedupeHash: computeJobDedupeHash(job.company, job.title, canonicalUrl),
                  job
                });
                continue;
              }
              const decision = evaluateVacancyPreFilter(
                job,
                suppressedPatterns,
                profile.preFilterRules,
                candidateCountry
              );
              if (!decision.accepted) {
                continue;
              }
              result.jobsFilteredIn += 1;
              const canonicalUrl = normalizeJobUrl(job.originalUrl);
              const dedupeHash = computeJobDedupeHash(job.company, job.title, canonicalUrl);
              const contentHash = computeJobContentHash({
                title: job.title,
                company: job.company,
                rawDescription: job.rawDescription,
                location: job.location,
                salaryTextHint: job.salaryTextHint
              });
              const contacts = extractPublicContactsFromVacancy(job.rawDescription, canonicalUrl);
              acceptedBatch.push({
                userId: profile.userId,
                dedupeHash,
                canonicalUrl,
                contentHash,
                job,
                priority: decision.priority,
                matchedCategoryLabel: decision.matchedCategoryLabel,
                prefilterScore: decision.prefilterScore,
                contacts
              });
            }
          }

          for (let offset = 0; offset < acceptedBatch.length; offset += 15) {
            const chunk = acceptedBatch.slice(offset, offset + 15);
            const ingestRes = await apiClient.ingestJobsBatch(chunk);
            result.jobsIngestedNew += ingestRes.inserted;
            result.jobsUpdated += ingestRes.updated;
          }

          for (let offset = 0; offset < geoBlocked.length; offset += 15) {
            await apiClient.ingestJobsBatch([], geoBlocked.slice(offset, offset + 15));
          }

          if (rawJobs.length > 0) {
            const activeExternalIds = rawJobs
              .map((item) => item.externalId)
              .filter((id): id is string => typeof id === 'string' && id.length > 0);
            if (activeExternalIds.length > 0) {
              const pruneRes = await apiClient.pruneSourceJobs(source.sourceId, activeExternalIds);
              result.jobsPruned += pruneRes.deleted;
            }
          }

          await apiClient.reportSourceStatus({
            id: source.sourceId,
            name: source.sourceName,
            sourceType: source.sourceType,
            endpointOrToken: source.sourceId,
            success: true
          });
        },
        fail: async (source, sourceError) => {
          result.sourceFailures += 1;
          result.errorsCount += 1;
          runStatus = 'partial';
          const message = errorMessage(sourceError);
          errorsSummary.push(`${source.sourceId}: ${message}`);
          await apiClient.reportSourceStatus({
            id: source.sourceId,
            name: source.sourceName,
            sourceType: source.sourceType,
            endpointOrToken: source.sourceId,
            success: false,
            errorMessage: message
          });
        }
      });
    }

    const aiRouter =
      options.aiRouter ??
      new AiRouter([
        new GeminiProvider({
          apiKey: env.GEMINI_API_KEY,
          modelName: env.GEMINI_MODEL || 'gemini-2.5-flash',
          timeoutMs: 45000
        }),
        new GeminiProvider({
          providerName: 'gemini-lite',
          apiKey: env.GEMINI_API_KEY,
          modelName: env.GEMINI_LITE_MODEL || 'gemini-3.5-flash-lite',
          timeoutMs: 45000
        }),
        new GroqProvider({
          apiKey: env.GROQ_API_KEY,
          modelName: env.GROQ_MODEL || 'openai/gpt-oss-20b',
          timeoutMs: 30000
        }),
        new OpenRouterProvider({
          apiKey: env.OPENROUTER_API_KEY,
          modelName: env.OPENROUTER_MODEL || 'openrouter/free',
          enabled: Boolean((env.OPENROUTER_API_KEY ?? '').trim())
        })
      ]);

    const batchSize = Math.min(30, Math.max(1, Number.parseInt(env.AI_BATCH_SIZE ?? '10', 10) || 10));
    const claimed = await apiClient.claimPendingQueueBatch(batchSize);
    const feedbackSummary = await apiClient.getFeedbackSummary();

    for (let index = 0; index < claimed.items.length; index += 1) {
      const item = claimed.items[index]!;
      const job = await apiClient.getJobById(item.jobId);
      if (!job) {
        await apiClient.retryOrFailQueueItem({
          queueItemId: item.id,
          mode: 'fail',
          errorMessage: 'Job record not found'
        });
        continue;
      }

      if (job.status === 'analyzed') {
        continue;
      }

      try {
        const { analysis, providerName, modelName, events } = await aiRouter.analyzeVacancyWithMeta({
          job: {
            sourceId: job.sourceId,
            sourceName: job.sourceId,
            externalId: job.externalId,
            originalUrl: job.originalUrl,
            title: job.title,
            company: job.company,
            rawDescription: job.rawDescription,
            location: job.location,
            workFormatHint: job.workFormat,
            employmentTypeHint: job.employmentType,
            salaryTextHint: null,
            publishedAt: job.discoveredAt
          },
          canonicalUrl: job.canonicalUrl,
          priority: job.categoryPriority,
          matchedCategoryLabel: job.matchedCategoryLabel,
          candidateProfile: getUserProfileConfig(job.userId).candidateProfile,
          recentFeedbackSummary: feedbackSummary
        });

        await apiClient.completeQueueItem({
          queueItemId: item.id,
          jobId: job.id,
          analysis,
          providerName,
          modelName,
          events
        });
        result.jobsAnalyzed += 1;
        if (interItemDelayMs > 0 && index < claimed.items.length - 1) {
          await new Promise((resolve) => setTimeout(resolve, interItemDelayMs));
        }
      } catch (aiError) {
        const message = errorMessage(aiError);
        if (aiError instanceof AllAiProvidersUnavailableError) {
          result.stoppedDueToQuotaExhaustion = true;
          runStatus = 'partial';
          const pauseExplanation =
            'Сбор завершён успешно. AI-анализ приостановлен: исчерпан лимит квот или недоступны провайдеры ИИ. Оставшиеся вакансии сохранены в очереди.';
          errorsSummary.push(pauseExplanation);
          await apiClient.retryOrFailQueueItem({
            queueItemId: item.id,
            mode: 'retry',
            errorMessage: message,
            delaySeconds: 1800,
            preserveAttempts: true
          });
          for (let rem = index + 1; rem < claimed.items.length; rem += 1) {
            await apiClient.retryOrFailQueueItem({
              queueItemId: claimed.items[rem]!.id,
              mode: 'release',
              errorMessage: 'Deferred due to AI quota exhaustion'
            });
          }
          break;
        }

        result.errorsCount += 1;
        errorsSummary.push(`Вакансия #${item.jobId}: ${message}`);
        if (item.attempts >= item.maxAttempts) {
          await apiClient.retryOrFailQueueItem({
            queueItemId: item.id,
            mode: 'fail',
            errorMessage: message
          });
        } else {
          await apiClient.retryOrFailQueueItem({
            queueItemId: item.id,
            mode: 'retry',
            errorMessage: message,
            delaySeconds: 300 * Math.pow(2, Math.max(0, item.attempts - 1))
          });
        }
      }
    }

    if (result.jobsAnalyzed > 0) {
      const notifSummary = await apiClient.triggerInstantNotifications();
      result.notificationsSent = notifSummary.sent;
    }
  } catch (fatalError) {
    runStatus = 'failed';
    result.errorsCount += 1;
    errorsSummary.push(errorMessage(fatalError));
    throw fatalError;
  } finally {
    await apiClient.finishRunLock({
      lockKey,
      runId,
      status: runStatus,
      jobsDiscovered: result.jobsDiscovered,
      jobsQueued: result.jobsIngestedNew,
      jobsAnalyzed: result.jobsAnalyzed,
      notificationsSent: result.notificationsSent,
      sourcesCount: result.sourcesProcessed,
      jobsFilteredIn: result.jobsFilteredIn,
      jobsPruned: result.jobsPruned,
      errorsCount: result.errorsCount,
      errorSummary: errorsSummary.length > 0
        ? errorsSummary.map(message => message.slice(0, 280)).join(' | ').slice(0, 16_000)
        : null
    });
  }

  return result;
}

const isExecutedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isExecutedDirectly) {
  runCollectorPipeline({ env: process.env })
    .then((summary) => {
      console.log(JSON.stringify(summary));
    })
    .catch((error) => {
      console.error(errorMessage(error));
      process.exitCode = 1;
    });
}
