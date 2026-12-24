// tests/providerFailurePaths.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { GeminiProvider } from '../src/providers/ai/geminiProvider.js';
import { GroqProvider } from '../src/providers/ai/groqProvider.js';
import { OpenRouterProvider } from '../src/providers/ai/openRouterProvider.js';
import { classifyHttpStatusToAiError } from '../src/providers/ai/aiErrors.js';
import { CORE_CANDIDATE_PROFILE } from '../src/domain/candidateProfile.js';
import {
  parseAndValidateAiAnalysis,
  AiResponseValidationError
} from '../src/core/aiAnalysisValidator.js';
import { WorkerInternalApiClient } from '../src/jobs/internalApiClient.js';
import { createValidAiJsonString } from './helpers/aiTestFixtures.js';
import type { AiAnalysisInput } from '../src/domain/interfaces.js';

const input: AiAnalysisInput = {
  job: {
    sourceId: 'rss',
    sourceName: 'RSS',
    externalId: '1',
    originalUrl: 'https://example.test/x',
    title: 'React Developer',
    company: 'Demo',
    rawDescription: 'Remote from Ukraine; React',
    location: 'UA',
    workFormatHint: 'remote',
    employmentTypeHint: 'full_time',
    salaryTextHint: null,
    publishedAt: null
  },
  canonicalUrl: 'https://example.test/x',
  priority: 'A',
  matchedCategoryLabel: 'React',
  candidateProfile: CORE_CANDIDATE_PROFILE,
  recentFeedbackSummary: null
};
const valid = createValidAiJsonString();
describe('AI upstream health and validation', () => {
  for (const Provider of [GeminiProvider, GroqProvider, OpenRouterProvider]) {
    it(
      Provider.name +
        ' distinguishes configuration, explicit rejection, invalid JSON, network failures and timeout',
      async () => {
        const empty = new Provider({ apiKey: undefined, enabled: false });
        assert.equal(empty.isEnabled(), false);
        assert.equal(empty.isConfigured(), false);
        assert.ok(empty.getModelName());
        await assert.rejects(empty.analyzeVacancy(input), { kind: 'not_configured' });
        const upstream = (fetchFn: typeof fetch) =>
          new Provider({ apiKey: 'fixture', fetchFn, timeoutMs: 3 });
        await assert.rejects(
          upstream(async () =>
            Response.json({ error: { message: 'permission denied' } }, { status: 403 })
          ).analyzeVacancy(input),
          { kind: 'auth' }
        );
        await assert.rejects(upstream(async () => Response.json({})).analyzeVacancy(input), {
          kind: 'invalid_response'
        });
        const body =
          Provider === GeminiProvider
            ? { candidates: [{ content: { parts: [{ text: '{}' }] } }] }
            : { choices: [{ message: { content: '{}' } }] };
        await assert.rejects(upstream(async () => Response.json(body)).analyzeVacancy(input), {
          kind: 'invalid_response'
        });
        for (const error of [new Error('lost'), 'lost']) {
          await assert.rejects(
            upstream(async () => {
              throw error;
            }).analyzeVacancy(input),
            { kind: 'http_error' }
          );
        }
        const expires: typeof fetch = async (_, o) =>
          new Promise((_resolve, reject) =>
            o!.signal!.addEventListener('abort', () =>
              reject(new DOMException('elapsed', 'AbortError'))
            )
          );
        await assert.rejects(upstream(expires).analyzeVacancy(input), { kind: 'timeout' });
        const broken = upstream(async () => {
          const res = new Response(null, { status: 500 });
          res.text = async () => {
            throw Error('unreadable');
          };
          return res;
        });
        await assert.rejects(broken.analyzeVacancy(input), { kind: 'http_error' });
      }
    );
  }
  it('distinguishes full/partial Free Router model identifiers and its reasoning fallback', async () => {
    assert.throws(
      () => new OpenRouterProvider({ apiKey: 'fixture', modelName: 'not-free' }),
      /free/
    );
    for (const reasoning of [valid, 'plain text', undefined]) {
      const provider = new OpenRouterProvider({
        apiKey: 'fixture',
        modelName: 'fixture:free',
        fetchFn: async () =>
          Response.json({
            model: 'resolved/free',
            choices: [{ message: { content: ' ', reasoning } }]
          })
      });
      if (reasoning === valid)
        assert.equal((await provider.analyzeVacancy(input)).skillsMatchScore, 90);
      else await assert.rejects(provider.analyzeVacancy(input), { kind: 'invalid_response' });
      assert.equal(provider.getModelName(), 'resolved/free');
    }
  });
  it('labels billing, auth and definitive client/server failures independently', () => {
    for (const s of [401, 403, 402, 500, 502, 400]) {
      const r = classifyHttpStatusToAiError(
        'p',
        s,
        s === 500 ? '{"message":"oops"}' : s === 502 ? '{}' : 'bad request'
      );
      assert.equal(r.httpStatus, s);
      assert.equal(
        r.kind,
        s === 402 ? 'quota_exhausted' : s === 401 || s === 403 ? 'auth' : 'http_error'
      );
      assert.equal(r.retryableOnSameProvider, s >= 500);
    }
    for (const label of [
      'per day',
      'daily',
      'rpd',
      'tpd',
      'per minute',
      'rpm',
      'tpm',
      'tokens per min',
      'requests per min',
      'unknown'
    ]) {
      const r = classifyHttpStatusToAiError(
        'p',
        429,
        label,
        new Headers({ 'retry-after': 'not-a-number' })
      );
      assert.equal(
        r.quotaScope,
        ['per day', 'daily', 'rpd', 'tpd'].includes(label)
          ? 'daily_quota'
          : label === 'unknown'
            ? 'unknown'
            : 'rpm_or_tpm'
      );
    }
    for (const [detail, header, sec, scope] of [
      ['try again in 3.5s', '', 4, 'rpm_or_tpm'],
      ['', '91', 91, 'daily_quota'],
      ['', '0', 0, 'rpm_or_tpm'],
      ['', '-1', null, 'unknown']
    ] as const) {
      const e = classifyHttpStatusToAiError(
        'p',
        429,
        detail,
        new Headers({ 'retry-after': header })
      );
      assert.equal(e.retryAfterSeconds, sec);
      assert.equal(e.quotaScope, scope);
    }
  });
  it('rejects malformed model field types without saving fabricated analysis, tolerates unneeded fields and incomplete markup', () => {
    for (const raw of [
      '',
      '[]',
      'null',
      '{"x":',
      'status: {} [...',
      '{"incomplete":"slash\\',
      '[{}',
      '{"a":[}])'
    ]) {
      assert.throws(
        () => parseAndValidateAiAnalysis(raw, input, 'test'),
        AiResponseValidationError
      );
    }
    for (const [key, value] of Object.entries({
      workFormat: 'illegal',
      skillsMatchScore: -5,
      jobQualityScore: 101,
      hireabilityExplanation: 4,
      requiredTechnologies: 'React',
      jobQualityEvidence: null,
      criticalSkillGaps: {},
      salaryMin: -1,
      recommendationSummary: ' ',
      shortcomingsAndGaps: 3
    })) {
      const obj = JSON.parse(valid);
      obj[key] = value;
      assert.throws(
        () => parseAndValidateAiAnalysis(JSON.stringify(obj), input, 'test'),
        AiResponseValidationError,
        key
      );
    }
    const obj = JSON.parse(valid);
    obj.criticalSkillGaps[0].note = undefined;
    obj.salaryMin = null;
    obj.salaryMax = null;
    obj.whyMatches = ['', 4, ' Strong '];
    const v = parseAndValidateAiAnalysis(JSON.stringify(obj), input, 'test');
    assert.deepEqual(v.whyMatches, ['Strong']);
    assert.equal(v.criticalSkillGaps[0]?.note, '');
  });
});
describe('collector internal HTTP client', () => {
  const mk = (fetchFn: typeof fetch, retries = 0) =>
    new WorkerInternalApiClient({
      baseUrl: 'https://fixture.test/',
      internalApiSecret: 'fixture',
      fetchFn,
      timeoutMs: 4,
      maxRetries: retries
    });
  it('distinguishes conflict, unsuccessful acquisition, and absent run id', async () => {
    assert.equal(
      await mk(async () => new Response(null, { status: 409 })).acquireRunLock('k'),
      null
    );
    await assert.rejects(
      mk(async () => new Response(null, { status: 503 })).acquireRunLock('k'),
      /503/
    );
    for (const payload of [{ acquired: false }, { acquired: true }])
      assert.equal(await mk(async () => Response.json(payload)).acquireRunLock('k'), null);
  });
  it('retries transport and upstream failures, but not missing records or 4xx', async () => {
    for (const failure of ['http', 'network']) {
      let n = 0;
      const client = mk(async () => {
        if (++n === 1) {
          if (failure === 'http') return new Response(null, { status: 500 });
          throw Error('offline');
        }
        return Response.json({ patterns: ['ok'] });
      }, 1);
      assert.deepEqual(await client.getSuppressedPatterns(), ['ok']);
      assert.equal(n, 2);
    }
    assert.equal(
      await mk(async () => new Response(null, { status: 404 })).getJobById('not/existing'),
      null
    );
    let n = 0;
    await assert.rejects(
      mk(async () => {
        n++;
        return new Response('invalid', { status: 400 });
      }, 2).getJobById('no'),
      /400/
    );
    assert.equal(n, 1);
    const offline = mk(
      async (_, o) =>
        new Promise((_res, rej) =>
          o!.signal!.addEventListener('abort', () => rej(Error('deadline')))
        )
    );
    await assert.rejects(offline.getJobById('one'), /deadline/);
  });
});

import { AiRouter, AllAiProvidersUnavailableError } from '../src/core/aiRouter.js';
import { AiProviderError } from '../src/providers/ai/aiErrors.js';
import { generateCoverLetterDraft } from '../src/core/coverLetterGenerator.js';
import { getUserProfileConfig } from '../src/domain/candidateProfile.js';
import { normalizeJobUrl } from '../src/core/deduplicator.js';
import { extractPublicContactsFromVacancy } from '../src/core/contactExtractor.js';

it('validates alternative vacancy payloads and does not invent draft skills on generator failures', async () => {
  const base = JSON.parse(valid);
  for (const [value, expected] of [
    [' note ', ['note']],
    [undefined, []],
    [null, []]
  ]) {
    const analysis = parseAndValidateAiAnalysis(
      JSON.stringify({ ...base, shortcomingsAndGaps: value, salaryEstimationNote: ' estimated ' }),
      input,
      'fixture'
    );
    assert.deepEqual(analysis.shortcomingsAndGaps, expected);
    assert.equal(analysis.salaryEstimationNote, 'estimated');
    analysis.requiredTechnologies = ['Legacy stack not in profile'];
    for (const completer of [
      async () => '',
      async () => {
        throw Error('offline');
      }
    ]) {
      const draft = await generateCoverLetterDraft(analysis, input.candidateProfile, {
        generateText: completer
      });
      assert.match(draft, /React/);
      assert.doesNotMatch(draft, /Legacy stack/);
    }
  }
  assert.throws(() =>
    parseAndValidateAiAnalysis(
      JSON.stringify({ ...base, shortcomingsAndGaps: 3 }),
      input,
      'fixture'
    )
  );
  assert.equal(getUserProfileConfig('missing-profile').userId, 'primary');
  assert.equal(normalizeJobUrl(' broken URL '), 'broken url');
  assert.equal(
    normalizeJobUrl('https://example.test/?b=1&a=b&a=a'),
    'https://example.test/?a=a&a=b&b=1'
  );
  for (const path of ['/careers', '/jobs', '/contact'])
    assert.deepEqual(
      extractPublicContactsFromVacancy('https://example.test' + path, '').publicContactLinks,
      ['https://example.test' + path]
    );
  assert.equal(extractPublicContactsFromVacancy('', '').careerPageUrl, null);
});
it('retries temporary provider failures without double-trying duplicate entries or inventing rate limits', async () => {
  const sample = parseAndValidateAiAnalysis(valid, input, 'test');
  const provider = (name: string, fn: () => Promise<typeof sample>) => ({
    providerName: name,
    isEnabled: () => true,
    isConfigured: () => true,
    analyzeVacancy: fn
  });
  let attempts = 0;
  const flaky = provider('model', async () => {
    if (!attempts++)
      throw new AiProviderError({
        providerName: 'model',
        message: 'temporarily busy',
        kind: 'http_error',
        retryableOnSameProvider: true,
        fallbackToNextProvider: true
      });
    return sample;
  });
  assert.equal(
    (await new AiRouter([flaky], { baseBackoffMs: 1 }).analyzeVacancy(input)).company,
    sample.company
  );
  assert.equal(attempts, 2);
  for (const reason of [Error('upstream failed'), 'service offline']) {
    let seen = 0;
    const bad = provider('broken', async () => {
      seen++;
      throw reason;
    });
    const r = await new AiRouter([
      bad,
      bad,
      provider('next', async () => sample)
    ]).analyzeVacancyWithMeta(input);
    assert.equal(seen, 1);
    assert.equal(r.providerName, 'next');
    assert.ok(r.events.some((e) => e.eventType === 'fallback'));
  }
  for (const [wait, final] of [
    [0, Error('unused')],
    [1, Error('failed again')],
    [1, 'failed again'],
    [1, null]
  ] as const) {
    let seen = 0;
    const rate = provider('limited', async () => {
      seen++;
      if (seen === 1)
        throw new AiProviderError({
          kind: 'rate_limit',
          message: 'rpm',
          providerName: 'limited',
          quotaScope: 'rpm_or_tpm',
          retryableOnSameProvider: true,
          fallbackToNextProvider: true
        });
      if (final !== null) throw final;
      return sample;
    });
    const named =
      final instanceof Error || final === null ? { ...rate, getModelName: () => 'named' } : rate;
    const router = new AiRouter([named], { maxRateLimitWaitMs: wait });
    if (final !== null) {
      await assert.rejects(router.analyzeVacancy(input), AllAiProvidersUnavailableError);
      assert.equal(seen, wait === 0 ? 1 : 2);
    } else
      assert.equal((await router.analyzeVacancyWithMeta(input)).events.at(-1)?.modelName, 'named');
  }
});

it('keeps escaped quotes when repairing a truncated AI response and accepts an empty custom provider name', () => {
  const incomplete = JSON.stringify({
    ...JSON.parse(valid),
    recommendationSummary: 'A candidate said "hello".'
  }).slice(0, -1);
  assert.equal(
    parseAndValidateAiAnalysis(incomplete, input, 'fixture').recommendationSummary,
    'A candidate said "hello".'
  );
  assert.equal(
    new GeminiProvider({ apiKey: 'fixture', providerName: '   ' }).providerName,
    'gemini'
  );
});
