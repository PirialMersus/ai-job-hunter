import { getUserProfileConfig } from '../domain/candidateProfile.js';
import type { D1JobRepository } from '../worker/d1Repository.js';
import { AiRouter, AllAiProvidersUnavailableError } from './aiRouter.js';

export interface AnalysisBatchSummary {
  recoveredStaleItems: number;
  claimedCount: number;
  analyzedCount: number;
  skippedUnchangedCount: number;
  rescheduledCount: number;
  failedPermanentlyCount: number;
  stoppedDueToQuotaExhaustion: boolean;
  errors: Array<{ jobId: string; message: string }>;
}

export interface AnalysisProcessorOptions {
  batchSize?: number;
  staleProcessingTimeoutMinutes?: number;
  retryDelaySeconds?: number;
  quotaExhaustedDelaySeconds?: number;
}

export async function processAnalysisQueueBatch(
  repository: D1JobRepository,
  aiRouter: AiRouter,
  options: AnalysisProcessorOptions = {}
): Promise<AnalysisBatchSummary> {
  const batchSize = options.batchSize ?? 10;
  const staleMinutes = options.staleProcessingTimeoutMinutes ?? 30;
  const retryDelaySeconds = options.retryDelaySeconds ?? 300;
  const quotaDelaySeconds = options.quotaExhaustedDelaySeconds ?? 1800;

  const recoveredStaleItems = await repository.recoverStaleProcessingItems(staleMinutes);
  const claimedItems = await repository.claimNextPendingBatch(batchSize);
  const recentFeedbackSummary = await repository.getRecentFeedbackSummary(15);

  const summary: AnalysisBatchSummary = {
    recoveredStaleItems,
    claimedCount: claimedItems.length,
    analyzedCount: 0,
    skippedUnchangedCount: 0,
    rescheduledCount: 0,
    failedPermanentlyCount: 0,
    stoppedDueToQuotaExhaustion: false,
    errors: []
  };

  for (let index = 0; index < claimedItems.length; index += 1) {
    const item = claimedItems[index]!;
    const job = await repository.getJobById(item.jobId);

    if (job === null) {
      await repository.markFailedPermanently(item.id, 'Referenced job not found in jobs table');
      summary.failedPermanentlyCount += 1;
      continue;
    }

    if (job.status === 'analyzed') {
      await repository.markCompleted(item.id);
      summary.skippedUnchangedCount += 1;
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
        recentFeedbackSummary
      });

      await repository.saveAnalysisResult(job.id, analysis, { providerName, modelName });
      await repository.recordAiProviderEvents(job.id, events);
      await repository.markCompleted(item.id);
      summary.analyzedCount += 1;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      summary.errors.push({ jobId: job.id, message: errorMessage });

      if (error instanceof AllAiProvidersUnavailableError) {
        await repository.recordAiProviderEvents(job.id, error.events);
      }

      if (error instanceof AllAiProvidersUnavailableError && error.isQuotaOrAuthExhaustion) {
        summary.stoppedDueToQuotaExhaustion = true;
        await repository.scheduleRetry(item.id, errorMessage, quotaDelaySeconds);
        await repository.recordAiProviderEvents(job.id, [
          {
            providerName: 'router',
            modelName: null,
            eventType: 'deferred',
            errorKind: 'quota_exhaustion',
            httpStatus: 429,
            message: 'Deferred due to AI quota exhaustion'
          }
        ]);
        summary.rescheduledCount += 1;

        for (let remainingIndex = index + 1; remainingIndex < claimedItems.length; remainingIndex += 1) {
          const remainingItem = claimedItems[remainingIndex]!;
          await repository.releaseClaimWithoutAttemptPenalty(
            remainingItem.id,
            'Deferred due to AI quota exhaustion'
          );
          summary.rescheduledCount += 1;
        }
        break;
      }

      if (item.attempts >= item.maxAttempts) {
        await repository.markFailedPermanently(item.id, errorMessage);
        summary.failedPermanentlyCount += 1;
      } else {
        const exponentialDelay = retryDelaySeconds * Math.pow(2, Math.max(0, item.attempts - 1));
        await repository.scheduleRetry(item.id, errorMessage, exponentialDelay);
        summary.rescheduledCount += 1;
      }
    }
  }

  return summary;
}
