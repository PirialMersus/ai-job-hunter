import type { AiAnalysisInput, AiAnalysisProvider } from '../domain/interfaces.js';
import type { StructuredJobAnalysis } from '../domain/types.js';
import { AiProviderError } from '../providers/ai/aiErrors.js';

export class AllAiProvidersUnavailableError extends Error {
  readonly providerErrors: Array<{ providerName: string; message: string }>;

  constructor(providerErrors: Array<{ providerName: string; message: string }>) {
    const summary = providerErrors.map((item) => `${item.providerName}: ${item.message}`).join('; ');
    super(`All AI providers unavailable or exhausted: ${summary}`);
    this.name = 'AllAiProvidersUnavailableError';
    this.providerErrors = providerErrors;
  }
}

export interface AiRouterOptions {
  maxRetriesPerProvider?: number;
  baseBackoffMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class AiRouter {
  private readonly providers: readonly AiAnalysisProvider[];
  private readonly maxRetriesPerProvider: number;
  private readonly baseBackoffMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(providers: readonly AiAnalysisProvider[], options: AiRouterOptions = {}) {
    this.providers = providers;
    this.maxRetriesPerProvider = Math.max(0, options.maxRetriesPerProvider ?? 1);
    this.baseBackoffMs = Math.max(0, options.baseBackoffMs ?? 500);
    this.sleepFn = options.sleepFn ?? defaultSleep;
  }

  async analyzeVacancy(input: AiAnalysisInput): Promise<StructuredJobAnalysis> {
    const visitedProviders = new Set<string>();
    const providerErrors: Array<{ providerName: string; message: string }> = [];

    for (const provider of this.providers) {
      if (visitedProviders.has(provider.providerName)) {
        continue;
      }
      visitedProviders.add(provider.providerName);

      if (!provider.isEnabled() || !provider.isConfigured()) {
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

          const canRetrySameProvider =
            aiError.retryableOnSameProvider && attempt < maxAttempts;

          if (canRetrySameProvider) {
            const delayMs = this.baseBackoffMs * Math.pow(2, attempt - 1);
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

    throw new AllAiProvidersUnavailableError(providerErrors);
  }
}
