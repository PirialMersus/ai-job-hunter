import type { AiAnalysisInput, AiAnalysisProvider } from '../domain/interfaces.js';
import type { StructuredJobAnalysis } from '../domain/types.js';
import { AiProviderError } from '../providers/ai/aiErrors.js';

export class AllAiProvidersUnavailableError extends Error {
  readonly providerErrors: Array<{ providerName: string; message: string }>;
  readonly isQuotaOrAuthExhaustion: boolean;

  constructor(
    providerErrors: Array<{ providerName: string; message: string }>,
    isQuotaOrAuthExhaustion = true
  ) {
    const summary = providerErrors.map((item) => `${item.providerName}: ${item.message}`).join('; ');
    super(`All AI providers unavailable or exhausted: ${summary}`);
    this.name = 'AllAiProvidersUnavailableError';
    this.providerErrors = providerErrors;
    this.isQuotaOrAuthExhaustion = isQuotaOrAuthExhaustion;
  }
}

export interface AiRouterOptions {
  maxRetriesPerProvider?: number;
  baseBackoffMs?: number;
  maxRateLimitWaitMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class AiRouter {
  private readonly providers: readonly AiAnalysisProvider[];
  private readonly maxRetriesPerProvider: number;
  private readonly baseBackoffMs: number;
  private readonly maxRateLimitWaitMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly exhaustedForRun = new Set<string>();

  constructor(providers: readonly AiAnalysisProvider[], options: AiRouterOptions = {}) {
    this.providers = providers;
    this.maxRetriesPerProvider = Math.max(0, options.maxRetriesPerProvider ?? 1);
    this.baseBackoffMs = Math.max(0, options.baseBackoffMs ?? 500);
    this.maxRateLimitWaitMs = Math.max(0, options.maxRateLimitWaitMs ?? 25000);
    this.sleepFn = options.sleepFn ?? defaultSleep;
  }

  private computeRetryDelayMs(error: AiProviderError, attempt: number): number {
    if (error.kind === 'rate_limit' && error.retryAfterSeconds !== null) {
      return Math.min(this.maxRateLimitWaitMs, (error.retryAfterSeconds + 1) * 1000);
    }
    if (error.kind === 'rate_limit') {
      return Math.min(this.maxRateLimitWaitMs, 15000);
    }
    return this.baseBackoffMs * Math.pow(2, attempt - 1);
  }

  async analyzeVacancy(input: AiAnalysisInput): Promise<StructuredJobAnalysis> {
    const visitedProviders = new Set<string>();
    const providerErrors: Array<{ providerName: string; message: string }> = [];
    const nonQuotaErrorOccurred = { value: false };
    const rateLimitedRetryableProviders: Array<{
      provider: AiAnalysisProvider;
      error: AiProviderError;
    }> = [];

    for (const provider of this.providers) {
      if (visitedProviders.has(provider.providerName)) {
        continue;
      }
      visitedProviders.add(provider.providerName);

      if (
        !provider.isEnabled() ||
        !provider.isConfigured() ||
        this.exhaustedForRun.has(provider.providerName)
      ) {
        continue;
      }

      const maxAttempts = 1 + this.maxRetriesPerProvider;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          return await provider.analyzeVacancy(input);
        } catch (error) {
          const aiError =
            error instanceof AiProviderError
              ? error
              : new AiProviderError({
                  providerName: provider.providerName,
                  kind: 'http_error',
                  message: error instanceof Error ? error.message : String(error),
                  retryableOnSameProvider: false,
                  fallbackToNextProvider: true
                });

          if (
            aiError.kind === 'auth' ||
            aiError.kind === 'quota_exhausted' ||
            (aiError.kind === 'rate_limit' && aiError.quotaScope === 'daily_quota')
          ) {
            this.exhaustedForRun.add(provider.providerName);
          } else if (aiError.kind !== 'rate_limit' && aiError.kind !== 'not_configured') {
            nonQuotaErrorOccurred.value = true;
          }

          if (aiError.kind === 'rate_limit' && aiError.quotaScope === 'rpm_or_tpm') {
            rateLimitedRetryableProviders.push({ provider, error: aiError });
            providerErrors.push({
              providerName: provider.providerName,
              message: aiError.message
            });
            break;
          }

          const canRetrySameProvider =
            aiError.retryableOnSameProvider && attempt < maxAttempts;

          if (canRetrySameProvider) {
            const delayMs = this.computeRetryDelayMs(aiError, attempt);
            if (delayMs > 0) {
              await this.sleepFn(delayMs);
            }
            continue;
          }

          providerErrors.push({
            providerName: provider.providerName,
            message: aiError.message
          });

          if (!aiError.fallbackToNextProvider) {
            throw aiError;
          }
          break;
        }
      }
    }

    for (const candidate of rateLimitedRetryableProviders) {
      const waitMs = this.computeRetryDelayMs(candidate.error, 1);
      if (waitMs > 0 && waitMs <= this.maxRateLimitWaitMs) {
        await this.sleepFn(waitMs);
        try {
          return await candidate.provider.analyzeVacancy(input);
        } catch (retryError) {
          this.exhaustedForRun.add(candidate.provider.providerName);
          const message = retryError instanceof Error ? retryError.message : String(retryError);
          providerErrors.push({
            providerName: candidate.provider.providerName,
            message: `after_wait: ${message}`
          });
        }
      } else {
        this.exhaustedForRun.add(candidate.provider.providerName);
      }
    }

    const hasQuotaOrAuthExhaustion =
      this.exhaustedForRun.size > 0 || !nonQuotaErrorOccurred.value;

    throw new AllAiProvidersUnavailableError(providerErrors, hasQuotaOrAuthExhaustion);
  }
}
