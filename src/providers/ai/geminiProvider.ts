import { withRequestDeadline } from '../../utils/request.js';
import { parseAndValidateAiAnalysis, AiResponseValidationError } from '../../core/aiAnalysisValidator.js';
import { buildJobAnalysisSystemPrompt, buildJobAnalysisUserPrompt } from '../../core/aiPromptBuilder.js';
import type { AiAnalysisInput, AiAnalysisProvider } from '../../domain/interfaces.js';
import type { StructuredJobAnalysis } from '../../domain/types.js';
import type { FetchFunction } from '../sources/httpFetchHelper.js';
import { AiProviderError, classifyHttpStatusToAiError } from './aiErrors.js';

interface GeminiApiResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string }>;
    };
  }>;
}

export interface GeminiProviderConfig {
  providerName?: string;
  apiKey: string | undefined;
  modelName?: string;
  enabled?: boolean;
  timeoutMs?: number;
  fetchFn?: FetchFunction;
}

export class GeminiProvider implements AiAnalysisProvider {
  readonly providerName: string;
  private readonly apiKey: string;
  private readonly modelName: string;
  private readonly enabled: boolean;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchFunction;

  constructor(config: GeminiProviderConfig) {
    this.providerName = (config.providerName ?? 'gemini').trim() || 'gemini';
    this.apiKey = (config.apiKey ?? '').trim();
    this.modelName = (config.modelName ?? 'gemini-2.5-flash').trim();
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
        message: 'Gemini API key is not configured',
        retryableOnSameProvider: false,
        fallbackToNextProvider: true
      });
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.modelName)}:generateContent`;
    return withRequestDeadline(this.timeoutMs, async signal => {
      try {
        const response = await this.fetchFn(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': this.apiKey
          },
          body: JSON.stringify({
            systemInstruction: {
              parts: [{ text: buildJobAnalysisSystemPrompt() }]
            },
            contents: [
              {
                role: 'user',
                parts: [{ text: buildJobAnalysisUserPrompt(input) }]
              }
            ],
            generationConfig: {
              temperature: 0.1,
              responseMimeType: 'application/json'
            }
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

        const payload = (await response.json()) as GeminiApiResponse;
        const rawText = payload.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!rawText || rawText.trim().length === 0) {
          throw new AiProviderError({
            providerName: this.providerName,
            kind: 'invalid_response',
            message: 'Gemini returned an empty candidate response',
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
            message: `Gemini request timed out after ${this.timeoutMs}ms`,
            retryableOnSameProvider: true,
            fallbackToNextProvider: true
          });
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new AiProviderError({
          providerName: this.providerName,
          kind: 'http_error',
          message: `Gemini request failed: ${message}`,
          retryableOnSameProvider: true,
          fallbackToNextProvider: true
        });
      }
    });
  }
}
