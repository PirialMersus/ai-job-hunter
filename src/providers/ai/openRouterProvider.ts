import { withRequestDeadline } from '../../utils/request.js';
import { parseAndValidateAiAnalysis, AiResponseValidationError } from '../../core/aiAnalysisValidator.js';
import { buildJobAnalysisSystemPrompt, buildJobAnalysisUserPrompt } from '../../core/aiPromptBuilder.js';
import type { AiAnalysisInput, AiAnalysisProvider } from '../../domain/interfaces.js';
import type { StructuredJobAnalysis } from '../../domain/types.js';
import type { FetchFunction } from '../sources/httpFetchHelper.js';
import { AiProviderError, classifyHttpStatusToAiError } from './aiErrors.js';

interface OpenRouterResponse {
  model?: string;
  choices?: Array<{
    message?: {
      content?: string | null;
      reasoning?: string | null;
    };
  }>;
}

export interface OpenRouterProviderConfig {
  apiKey: string | undefined;
  modelName?: string;
  enabled?: boolean;
  timeoutMs?: number;
  fetchFn?: FetchFunction;
}

export class OpenRouterProvider implements AiAnalysisProvider {
  readonly providerName = 'openrouter';
  private readonly apiKey: string;
  private readonly modelName: string;
  private lastResolvedModel: string;
  private readonly enabled: boolean;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchFunction;

  constructor(config: OpenRouterProviderConfig) {
    this.apiKey = (config.apiKey ?? '').trim();
    const requestedModel = (config.modelName ?? 'openrouter/free').trim();
    if (requestedModel !== 'openrouter/free' && !requestedModel.endsWith(':free')) {
      throw new Error(`OpenRouterProvider allows only free models (:free or openrouter/free), got: ${requestedModel}`);
    }
    this.modelName = requestedModel;
    this.lastResolvedModel = requestedModel;
    this.enabled = config.enabled ?? true;
    this.timeoutMs = config.timeoutMs ?? 25000;
    this.fetchFn = config.fetchFn ?? fetch;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  getModelName(): string {
    return this.lastResolvedModel;
  }

  async analyzeVacancy(input: AiAnalysisInput): Promise<StructuredJobAnalysis> {
    if (!this.isConfigured()) {
      throw new AiProviderError({
        providerName: this.providerName,
        kind: 'not_configured',
        message: 'OpenRouter API key is not configured',
        retryableOnSameProvider: false,
        fallbackToNextProvider: true
      });
    }

    const endpoint = 'https://openrouter.ai/api/v1/chat/completions';
    return withRequestDeadline(this.timeoutMs, async signal => {
      try {
        const response = await this.fetchFn(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
            'X-Title': 'ai-job-hunter'
          },
          body: JSON.stringify({
            model: this.modelName,
            temperature: 0.1,
            messages: [
              { role: 'system', content: buildJobAnalysisSystemPrompt() },
              { role: 'user', content: buildJobAnalysisUserPrompt(input) }
            ]
          }),
          signal: signal
        });

        if (!response.ok) {
          const errorText = await response.text().catch(() => '');
          throw classifyHttpStatusToAiError(
            this.providerName,
            response.status,
            errorText,
            response.headers
          );
        }

        const payload = (await response.json()) as OpenRouterResponse;
        if (payload.model && payload.model.trim().length > 0) {
          this.lastResolvedModel = payload.model.trim();
        }
        const contentText = payload.choices?.[0]?.message?.content;
        const reasoningText = payload.choices?.[0]?.message?.reasoning;
        const rawText =
          contentText && contentText.trim().length > 0
            ? contentText
            : reasoningText && reasoningText.trim().includes('{')
              ? reasoningText
              : null;
        if (!rawText || rawText.trim().length === 0) {
          throw new AiProviderError({
            providerName: this.providerName,
            kind: 'invalid_response',
            message: 'OpenRouter returned an empty completion choice',
            retryableOnSameProvider: true,
            fallbackToNextProvider: true
          });
        }

        return parseAndValidateAiAnalysis(rawText, input, `${this.providerName}:${this.modelName}`);
      } catch (error) {
        if (error instanceof AiProviderError) {
          throw error;
        }
        if (error instanceof AiResponseValidationError) {
          throw new AiProviderError({
            providerName: this.providerName,
            kind: 'invalid_response',
            message: error.message,
            retryableOnSameProvider: true,
            fallbackToNextProvider: true
          });
        }
        if (error instanceof Error && error.name === 'AbortError') {
          throw new AiProviderError({
            providerName: this.providerName,
            kind: 'timeout',
            message: `OpenRouter request timed out after ${this.timeoutMs}ms`,
            retryableOnSameProvider: true,
            fallbackToNextProvider: true
          });
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new AiProviderError({
          providerName: this.providerName,
          kind: 'http_error',
          message: `OpenRouter request failed: ${message}`,
          retryableOnSameProvider: true,
          fallbackToNextProvider: true
        });
      }
    });
  }
}
