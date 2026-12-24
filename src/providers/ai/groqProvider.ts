import { withRequestDeadline } from '../../utils/request.js';
import { parseAndValidateAiAnalysis, AiResponseValidationError } from '../../core/aiAnalysisValidator.js';
import { buildJobAnalysisSystemPrompt, buildJobAnalysisUserPrompt } from '../../core/aiPromptBuilder.js';
import type { AiAnalysisInput, AiAnalysisProvider } from '../../domain/interfaces.js';
import type { StructuredJobAnalysis } from '../../domain/types.js';
import type { FetchFunction } from '../sources/httpFetchHelper.js';
import { AiProviderError, classifyHttpStatusToAiError } from './aiErrors.js';

interface OpenAiCompatibleResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
}

export interface GroqProviderConfig {
  apiKey: string | undefined;
  modelName?: string;
  enabled?: boolean;
  timeoutMs?: number;
  fetchFn?: FetchFunction;
}

export class GroqProvider implements AiAnalysisProvider {
  readonly providerName = 'groq';
  private readonly apiKey: string;
  private readonly modelName: string;
  private readonly enabled: boolean;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchFunction;

  constructor(config: GroqProviderConfig) {
    this.apiKey = (config.apiKey ?? '').trim();
    this.modelName = (config.modelName ?? 'openai/gpt-oss-20b').trim();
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
    return this.modelName;
  }

  async analyzeVacancy(input: AiAnalysisInput): Promise<StructuredJobAnalysis> {
    if (!this.isConfigured()) {
      throw new AiProviderError({
        providerName: this.providerName,
        kind: 'not_configured',
        message: 'Groq API key is not configured',
        retryableOnSameProvider: false,
        fallbackToNextProvider: true
      });
    }

    const endpoint = 'https://api.groq.com/openai/v1/chat/completions';
    return withRequestDeadline(this.timeoutMs, async signal => {
      try {
        const response = await this.fetchFn(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`
          },
          body: JSON.stringify({
            model: this.modelName,
            temperature: 0.1,
            max_completion_tokens: 2200,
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

        const payload = (await response.json()) as OpenAiCompatibleResponse;
        const rawText = payload.choices?.[0]?.message?.content;
        if (!rawText || rawText.trim().length === 0) {
          throw new AiProviderError({
            providerName: this.providerName,
            kind: 'invalid_response',
            message: 'Groq returned an empty completion choice',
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
            message: `Groq request timed out after ${this.timeoutMs}ms`,
            retryableOnSameProvider: true,
            fallbackToNextProvider: true
          });
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new AiProviderError({
          providerName: this.providerName,
          kind: 'http_error',
          message: `Groq request failed: ${message}`,
          retryableOnSameProvider: true,
          fallbackToNextProvider: true
        });
      }
    });
  }
}
