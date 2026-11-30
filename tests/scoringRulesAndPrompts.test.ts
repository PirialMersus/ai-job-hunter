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
import { formatVacancyCardHtml } from '../src/providers/telegram/telegramFormatter.js';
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

    assert.match(systemPrompt, /LANGUAGE & LOCALIZATION RULES/);
    assert.match(systemPrompt, /MUST be written in natural, fluent, professional RUSSIAN/);
    assert.match(systemPrompt, /DO NOT TRANSLATE: job titles, company names, technology names/);

    assert.match(userPrompt, /Higher salaries above preferredTargetMonthlySalaryUsd are welcome/);
    assert.equal(userPrompt.includes('"preferredMaxMonthlySalaryUsd"'), false);

    const longDescInput = createInput({
      rawDescription: `  React TypeScript Next.js   \r\n\r\n\r\n   ${'Details '.repeat(600)}  `
    });
    const longPrompt = buildJobAnalysisUserPrompt(longDescInput);
    const parsedPayload = JSON.parse(longPrompt) as { vacancy: { description: string } };
    assert.ok(parsedPayload.vacancy.description.length <= 3505);
    assert.ok(!parsedPayload.vacancy.description.includes('\r\n'));
    assert.ok(!parsedPayload.vacancy.description.includes('   '));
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

  it('formats Russian AI explanations in vacancy cards while keeping tech and company names intact', () => {
    const cardHtml = formatVacancyCardHtml({
      jobId: 'job-russian-ai-1',
      title: 'Senior Frontend Engineer (React)',
      company: 'Innovatech Corp',
      sourceId: 'dou-rss-frontend',
      originalUrl: 'https://jobs.dou.ua/vacancies/russian-ai-1',
      canonicalUrl: 'https://jobs.dou.ua/vacancies/russian-ai-1',
      categoryPriority: 'A',
      status: 'analyzed',
      discoveredAt: '2026-11-29T12:00:00Z',
      analyzedAt: '2026-11-29T12:05:00Z',
      coverLetterDraft: null,
      contacts: {
        careerPageUrl: null,
        recruiterNames: [],
        contactEmails: ['hr@innovatech.com'],
        publicContactLinks: []
      },
      analysis: {
        jobTitle: 'Senior Frontend Engineer (React)',
        company: 'Innovatech Corp',
        originalJobUrl: 'https://jobs.dou.ua/vacancies/russian-ai-1',
        source: 'DOU.ua RSS',
        dateDiscovered: '2026-11-29T12:00:00Z',
        location: 'Remote (Ukraine)',
        workFormat: 'remote',
        employmentType: 'full_time',
        salaryMin: 2200,
        salaryMax: 3000,
        salaryCurrency: 'USD',
        salaryPeriod: 'monthly',
        salaryGrossOrNet: 'net',
        salaryTransparency: 'disclosed',
        salaryEstimated: false,
        salaryConfidence: 'high',
        salaryEstimationNote: null,
        ukraineEligible: 'eligible',
        ukraineEligibilityEvidence: 'Прямо указано: удалённая работа из любого города Украины.',
        requiredTechnologies: ['React', 'TypeScript', 'Next.js', 'Tailwind CSS'],
        requiredExperience: '3+ года',
        englishRequirements: 'Intermediate для переписки',
        skillsMatchScore: 92,
        hireabilityScore: 88,
        hireabilityExplanation: 'Опыт кандидата 3 года полностью закрывает требования к React и TypeScript.',
        criticalSkillGaps: [
          {
            skill: 'GraphQL',
            severity: 'quick_to_learn',
            note: 'Быстро осваивается на базе REST'
          }
        ],
        jobQualityScore: 80,
        jobQualityEvidence: {
          verifiedFacts: ['Зарплата указана открыто'],
          indirectSignals: [],
          unknownAreas: ['Детали соцпакета не раскрыты']
        },
        workLifeBalanceScore: 70,
        workLifeBalanceEvidence: {
          verifiedFacts: [],
          indirectSignals: [],
          unknownAreas: ['Политика овертаймов не упомянута']
        },
        whyMatches: ['Основной стек: React, TypeScript, Next.js'],
        whyHireable: ['Сильная база на коммерческих проектах'],
        shortcomingsAndGaps: ['В описании мало информации об этапах отбора'],
        redFlags: [],
        unknownsAndCaveats: ['Не указана продолжительность испытательного срока'],
        overallRecommendation: 'strong_match',
        recommendationSummary: 'Отличная позиция с высокой вилкой и полным удалённым форматом.',
        aiProviderUsed: 'gemini:gemini-2.5-flash'
      }
    });

    assert.match(cardHtml, /<b>Формат работы:<\/b> Удалённо/);
    assert.match(cardHtml, /<b>Работа из Украины:<\/b> ✅ Да \(Прямо указано: удалённая работа/);
    assert.match(cardHtml, /<b>Зарплата:<\/b> 2200–3000 USD\/мес\. \(на руки\)/);
    assert.match(cardHtml, /<b>Шансы на найм:<\/b> Опыт кандидата 3 года полностью закрывает требования/);
    assert.match(cardHtml, /<b>Рекомендация:<\/b> 🟢 Отличное совпадение — Отличная позиция с высокой вилкой/);
    assert.match(cardHtml, /<b>Преимущества:<\/b>\n• Основной стек: React, TypeScript, Next\.js\n• Сильная база на коммерческих проектах/);
    assert.match(cardHtml, /<b>Недостатки и риски:<\/b>\n• В описании мало информации об этапах отбора/);
    assert.match(cardHtml, /<b>Недостающие навыки:<\/b>\n• GraphQL \(Можно быстро освоить\): Быстро осваивается на базе REST/);
    assert.match(cardHtml, /<b>Неизвестные условия:<\/b>.*Политика овертаймов не упомянута/);
    assert.match(cardHtml, /<b>Неизвестные условия:<\/b>.*Детали соцпакета не раскрыты/);
    assert.match(cardHtml, /<b>Неизвестные условия:<\/b>.*Не указана продолжительность испытательного срока/);
    assert.match(cardHtml, /<b>Senior Frontend Engineer \(React\)<\/b> — Innovatech Corp/);
  });
});
