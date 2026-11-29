import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildJobAnalysisSystemPrompt,
  buildJobAnalysisUserPrompt
} from '../src/core/aiPromptBuilder.js';
import { CORE_CANDIDATE_PROFILE } from '../src/domain/candidateProfile.js';
import type { AiAnalysisInput } from '../src/domain/interfaces.js';
import { GeminiProvider } from '../src/providers/ai/geminiProvider.js';
import { GroqProvider } from '../src/providers/ai/groqProvider.js';
import { createValidAiJsonString } from './helpers/aiTestFixtures.js';

function createInput(overrides: Partial<AiAnalysisInput['job']> = {}): AiAnalysisInput {
  return {
    job: {
      sourceId: 'dou-rss-frontend',
      sourceName: 'DOU.ua RSS',
      externalId: 'job-test',
      originalUrl: 'https://jobs.dou.ua/vacancies/test',
      title: 'Middle Frontend Developer (React, Next.js)',
      company: 'TestCo',
      rawDescription: 'React, TypeScript, Next.js, Tailwind CSS, Zustand, TanStack Query. Remote Ukraine.',
      location: 'Remote (Ukraine)',
      workFormatHint: 'remote',
      employmentTypeHint: 'full_time',
      salaryTextHint: '$2500-$3500',
      publishedAt: '2026-11-29T10:00:00Z',
      ...overrides
    },
    canonicalUrl: 'https://jobs.dou.ua/vacancies/test',
    priority: 'A',
    matchedCategoryLabel: 'Frontend / React / TypeScript / Next.js',
    candidateProfile: CORE_CANDIDATE_PROFILE,
    recentFeedbackSummary: null
  };
}

describe('AI scoring rules, candidate profile, and Gemini/Groq prompt consistency', () => {
  it('encodes salary, English, adjacent libraries, and unified recommendation thresholds in prompts', () => {
    const systemPrompt = buildJobAnalysisSystemPrompt();
    const userPrompt = buildJobAnalysisUserPrompt(createInput());

    assert.match(systemPrompt, /NOT an upper limit or ceiling/i);
    assert.match(systemPrompt, /NEVER treat higher salary as a mismatch/i);
    assert.match(systemPrompt, /Undisclosed\/unknown salary is neutral/i);
    assert.match(systemPrompt, /Do NOT treat B1, intermediate English/i);
    assert.match(systemPrompt, /strong communication skills/i);
    assert.match(systemPrompt, /Tailwind CSS, Zustand, Radix UI, TanStack/i);
    assert.match(systemPrompt, /quick_to_learn or nice_to_have, NEVER critical_mismatch/i);
    assert.match(systemPrompt, /strong_match: hireabilityScore >= 85 AND skillsMatchScore >= 80/);
    assert.match(systemPrompt, /worth_applying: hireabilityScore >= 70 AND skillsMatchScore >= 65/);
    assert.match(systemPrompt, /maybe: hireabilityScore >= 50/);

    assert.match(userPrompt, /Higher salaries above preferredTargetMonthlySalaryUsd are welcome/);
    assert.equal(userPrompt.includes('"preferredMaxMonthlySalaryUsd"'), false);
  });

  it('sends identical system and user prompts to Gemini and Groq', async () => {
    const input = createInput();
    const validJson = createValidAiJsonString();

    let geminiSystem = '';
    let geminiUser = '';
    let groqSystem = '';
    let groqUser = '';

    const gemini = new GeminiProvider({
      apiKey: 'g-key',
      fetchFn: (async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          systemInstruction: { parts: Array<{ text: string }> };
          contents: Array<{ parts: Array<{ text: string }> }>;
        };
        geminiSystem = body.systemInstruction.parts[0]?.text ?? '';
        geminiUser = body.contents[0]?.parts[0]?.text ?? '';
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: validJson }] } }] }),
          { status: 200 }
        );
      }) as typeof fetch
    });

    const groq = new GroqProvider({
      apiKey: 'q-key',
      fetchFn: (async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          messages: Array<{ role: string; content: string }>;
        };
        groqSystem = body.messages[0]?.content ?? '';
        groqUser = body.messages[1]?.content ?? '';
        return new Response(
          JSON.stringify({ choices: [{ message: { content: validJson } }] }),
          { status: 200 }
        );
      }) as typeof fetch
    });

    await gemini.analyzeVacancy(input);
    await groq.analyzeVacancy(input);

    assert.equal(geminiSystem, groqSystem);
    assert.equal(geminiUser, groqUser);
  });

  it('handles $2500-$3500 salary, unknown salary, B1/strong communication English, and adjacent libraries without false critical_mismatch', async () => {
    const highSalaryInput = createInput({
      salaryTextHint: '$2500-$3500',
      rawDescription:
        'React, TypeScript, Next.js, Tailwind CSS, Zustand, TanStack Query. B1 English, strong communication skills. Salary $2500-$3500.'
    });

    const basePayload = JSON.parse(createValidAiJsonString()) as Record<string, unknown>;
    basePayload.salaryMin = 2500;
    basePayload.salaryMax = 3500;
    basePayload.skillsMatchScore = 88;
    basePayload.hireabilityScore = 86;
    basePayload.englishRequirements = 'B1, strong communication skills';
    basePayload.criticalSkillGaps = [
      { skill: 'Tailwind CSS', severity: 'quick_to_learn', note: 'Learnable with MUI/CSS base' },
      { skill: 'Zustand', severity: 'quick_to_learn', note: 'Standard React state tool' },
      { skill: 'TanStack Query', severity: 'nice_to_have', note: 'Quick adaptation from REST APIs' }
    ];
    basePayload.overallRecommendation = 'strong_match';

    const groq = new GroqProvider({
      apiKey: 'q-key',
      fetchFn: (async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify(basePayload) } }] }),
          { status: 200 }
        )) as typeof fetch
    });

    const highSalaryResult = await groq.analyzeVacancy(highSalaryInput);
    assert.equal(highSalaryResult.hireabilityScore, 86);
    assert.equal(highSalaryResult.overallRecommendation, 'strong_match');
    assert.equal(
      highSalaryResult.criticalSkillGaps.some((gap) => gap.severity === 'critical_mismatch'),
      false
    );

    const unknownSalaryPayload = {
      ...basePayload,
      salaryMin: null,
      salaryMax: null,
      salaryCurrency: null,
      salaryPeriod: 'unknown',
      salaryTransparency: 'not_disclosed',
      salaryConfidence: 'none',
      skillsMatchScore: 80,
      hireabilityScore: 76,
      overallRecommendation: 'worth_applying'
    };

    const gemini = new GeminiProvider({
      apiKey: 'g-key',
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(unknownSalaryPayload) }] } }]
          }),
          { status: 200 }
        )) as typeof fetch
    });

    const unknownSalaryResult = await gemini.analyzeVacancy(
      createInput({ salaryTextHint: null })
    );
    assert.equal(unknownSalaryResult.salaryMin, null);
    assert.equal(unknownSalaryResult.hireabilityScore, 76);
    assert.equal(unknownSalaryResult.overallRecommendation, 'worth_applying');
  });
});
