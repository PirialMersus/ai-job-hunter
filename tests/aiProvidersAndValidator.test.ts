import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AiResponseValidationError,
  parseAndValidateAiAnalysis
} from '../src/core/aiAnalysisValidator.js';
import { CORE_CANDIDATE_PROFILE } from '../src/domain/candidateProfile.js';
import type { AiAnalysisInput } from '../src/domain/interfaces.js';
import { AiProviderError } from '../src/providers/ai/aiErrors.js';
import { GeminiProvider } from '../src/providers/ai/geminiProvider.js';
import { GroqProvider } from '../src/providers/ai/groqProvider.js';
import { OpenRouterProvider } from '../src/providers/ai/openRouterProvider.js';
import { createValidAiJsonString } from './helpers/aiTestFixtures.js';

function createSampleAiInput(): AiAnalysisInput {
  return {
    job: {
      sourceId: 'dou-rss-frontend',
      sourceName: 'DOU.ua RSS',
      externalId: 'dou-1',
      originalUrl: 'https://jobs.dou.ua/vacancies/1',
      title: 'Middle Frontend Developer (React, TypeScript)',
      company: 'TestCo',
      rawDescription: 'React, TypeScript, Next.js. Remote from Ukraine. Salary $1500-$2000.',
      location: 'Remote (Ukraine)',
      workFormatHint: 'remote',
      employmentTypeHint: 'full_time',
      salaryTextHint: '$1500-$2000',
      publishedAt: '2026-11-27T10:00:00Z'
    },
    canonicalUrl: 'https://jobs.dou.ua/vacancies/1',
    priority: 'A',
    matchedCategoryLabel: 'Frontend / React / TypeScript / Next.js',
    candidateProfile: CORE_CANDIDATE_PROFILE,
    recentFeedbackSummary: null
  };
}

describe('aiAnalysisValidator and AI providers', () => {
  it('validates unified StructuredJobAnalysis from Gemini, Groq, and OpenRouter mocks', async () => {
    const input = createSampleAiInput();
    const validJson = createValidAiJsonString();

    const gemini = new GeminiProvider({
      apiKey: 'test-gemini-key',
      modelName: 'gemini-2.5-flash',
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: validJson }] } }]
          }),
          { status: 200 }
        )) as typeof fetch
    });

    const groq = new GroqProvider({
      apiKey: 'test-groq-key',
      modelName: 'llama-3.3-70b-versatile',
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: validJson } }]
          }),
          { status: 200 }
        )) as typeof fetch
    });

    const openRouter = new OpenRouterProvider({
      apiKey: 'test-or-key',
      modelName: 'openrouter/free',
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: `\`\`\`json\n${validJson}\n\`\`\`` } }]
          }),
          { status: 200 }
        )) as typeof fetch
    });

    const geminiResult = await gemini.analyzeVacancy(input);
    const groqResult = await groq.analyzeVacancy(input);
    const openRouterResult = await openRouter.analyzeVacancy(input);

    assert.equal(geminiResult.skillsMatchScore, 90);
    assert.equal(geminiResult.hireabilityScore, 84);
    assert.equal(geminiResult.ukraineEligible, 'eligible');
    assert.equal(geminiResult.aiProviderUsed, 'gemini:gemini-2.5-flash');
    assert.equal(groqResult.aiProviderUsed, 'groq:llama-3.3-70b-versatile');
    assert.equal(openRouterResult.aiProviderUsed, 'openrouter:openrouter/free');
  });

  it('rejects malformed JSON and missing required fields', () => {
    const input = createSampleAiInput();

    assert.throws(
      () => parseAndValidateAiAnalysis('{not valid json', input, 'gemini'),
      AiResponseValidationError
    );

    const missingFieldPayload = JSON.parse(createValidAiJsonString()) as Record<string, unknown>;
    delete missingFieldPayload.hireabilityScore;

    assert.throws(
      () => parseAndValidateAiAnalysis(JSON.stringify(missingFieldPayload), input, 'gemini'),
      AiResponseValidationError
    );
  });

  it('classifies HTTP 401, 403, 429, 500, and timeout properly', async () => {
    const input = createSampleAiInput();

    for (const [status, expectedKind] of [
      [401, 'auth'],
      [403, 'auth'],
      [429, 'rate_limit'],
      [500, 'http_error']
    ] as const) {
      const provider = new GroqProvider({
        apiKey: 'test-key',
        fetchFn: (async () => new Response('err', { status })) as typeof fetch
      });

      await assert.rejects(
        () => provider.analyzeVacancy(input),
        (err: unknown) => err instanceof AiProviderError && err.kind === expectedKind
      );
    }

    const timeoutProvider = new GeminiProvider({
      apiKey: 'test-key',
      timeoutMs: 10,
      fetchFn: ((_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const abortError = new Error('Aborted');
            abortError.name = 'AbortError';
            reject(abortError);
          });
        })) as typeof fetch
    });

    await assert.rejects(
      () => timeoutProvider.analyzeVacancy(input),
      (err: unknown) => err instanceof AiProviderError && err.kind === 'timeout'
    );
  });

  it('enforces free-only model constraint on OpenRouterProvider', () => {
    assert.throws(
      () =>
        new OpenRouterProvider({
          apiKey: 'test-key',
          modelName: 'openai/gpt-4o'
        }),
      /allows only free models/
    );
  });

  it('sends Groq request without response_format, extracts JSON from prose, and rejects invalid Groq JSON', async () => {
    const input = createSampleAiInput();
    const validJson = createValidAiJsonString();
    let capturedRequestBody: Record<string, unknown> = {};

    const groqProse = new GroqProvider({
      apiKey: 'test-groq-key',
      modelName: 'openai/gpt-oss-20b',
      fetchFn: (async (_url, init) => {
        capturedRequestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: `Here is the structured analysis:\n${validJson}\nDone.`
                }
              }
            ]
          }),
          { status: 200 }
        );
      }) as typeof fetch
    });

    const parsed = await groqProse.analyzeVacancy(input);
    assert.equal(capturedRequestBody['response_format'], undefined);
    assert.equal(capturedRequestBody['max_completion_tokens'], 2200);
    assert.equal(parsed.aiProviderUsed, 'groq:openai/gpt-oss-20b');
    assert.equal(parsed.skillsMatchScore, 90);

    const truncatedValidJson = validJson.slice(0, validJson.lastIndexOf('}'));
    const repairedResult = parseAndValidateAiAnalysis(truncatedValidJson, input, 'groq:openai/gpt-oss-20b');
    assert.equal(repairedResult.skillsMatchScore, 90);

    const trailingCommaJson = validJson.replace('"strong_match",', '"strong_match",').replace(/(\}\s*)$/, ',$1').replace(',}', '}');
    const parsedTrailing = parseAndValidateAiAnalysis(
      validJson.replace('"whyMatches": ["Exact stack match: React, TypeScript, Next.js"]', '"whyMatches": ["Exact stack match: React, TypeScript, Next.js",]'),
      input,
      'groq:openai/gpt-oss-20b'
    );
    assert.equal(parsedTrailing.skillsMatchScore, 90);
    assert.equal(typeof trailingCommaJson, 'string');

    const groqBrokenJson = new GroqProvider({
      apiKey: 'test-groq-key',
      modelName: 'openai/gpt-oss-20b',
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'Sorry, I could not format this as JSON {broken' } }]
          }),
          { status: 200 }
        )) as typeof fetch
    });

    await assert.rejects(
      () => groqBrokenJson.analyzeVacancy(input),
      (err: unknown) => err instanceof AiProviderError && err.kind === 'invalid_response'
    );

    const defaultGroq = new GroqProvider({
      apiKey: 'test-groq-key',
      fetchFn: (async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { model?: string };
        assert.equal(body.model, 'llama-3.3-70b-versatile');
        return new Response('Rate limit reached. Please try again in 14.2s.', { status: 429 });
      }) as typeof fetch
    });

    await assert.rejects(
      () => defaultGroq.analyzeVacancy(input),
      (err: unknown) =>
        err instanceof AiProviderError &&
        err.kind === 'rate_limit' &&
        err.retryAfterSeconds === 15 &&
        err.quotaScope === 'rpm_or_tpm'
    );
  });
});
