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
    assert.match(systemPrompt, /Reading documentation and written technical communication in English are completely fine/i);
    assert.match(systemPrompt, /An explicit requirement of B2, B2\+, or Upper-Intermediate English MUST NOT automatically lead to rejection/i);
    assert.match(systemPrompt, /fluent spoken English for daily real-time communication/i);
    assert.match(systemPrompt, /evaluate this as a significant hiring risk.*NEVER as an automatic rejection/i);
    assert.match(systemPrompt, /Unknown, unspecified, or vaguely phrased English requirements.*MUST NEVER penalize/i);
    assert.match(systemPrompt, /evaluated independently of English proficiency/i);
    assert.match(systemPrompt, /strong technical match.*MUST NOT be downgraded to low_priority or reject solely due to English/i);
    assert.match(systemPrompt, /Tailwind CSS, Zustand, Radix UI, TanStack/i);
    assert.match(systemPrompt, /quick_to_learn or nice_to_have, NEVER critical_mismatch/i);
    assert.match(systemPrompt, /strong_match: hireabilityScore >= 85 AND skillsMatchScore >= 80/);
    assert.match(systemPrompt, /worth_applying: hireabilityScore >= 70 AND skillsMatchScore >= 65/);
    assert.match(systemPrompt, /maybe: hireabilityScore >= 50/);

    assert.match(systemPrompt, /LANGUAGE & LOCALIZATION RULES/);
    assert.match(systemPrompt, /MUST be written in natural, fluent, professional RUSSIAN/);
    assert.match(systemPrompt, /DO NOT TRANSLATE: job titles, company names, technology names/);

    assert.match(userPrompt, /Higher salaries above preferredTargetMonthlySalaryUsd are welcome/);
    assert.match(userPrompt, /Reading documentation and written communication are fully comfortable/);
    assert.match(userPrompt, /Evaluate technical skills and Middle seniority independently of English/);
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

  it('evaluates English according to guidelines without false rejections or low_priority downgrades', async () => {
    const basePayload = JSON.parse(createValidAiJsonString()) as Record<string, unknown>;

    const writtenOnlyPayload = {
      ...basePayload,
      englishRequirements: 'Reading technical documentation, written task tracking and code reviews in English',
      skillsMatchScore: 90,
      hireabilityScore: 88,
      criticalSkillGaps: [],
      shortcomingsAndGaps: [],
      overallRecommendation: 'strong_match'
    };

    const b2RequirementPayload = {
      ...basePayload,
      englishRequirements: 'B2+ English level',
      skillsMatchScore: 85,
      hireabilityScore: 78,
      criticalSkillGaps: [],
      shortcomingsAndGaps: ['Требуется уверенный уровень B2 для возможных межкомандных синхронизаций'],
      overallRecommendation: 'worth_applying'
    };

    const dailySpokenEnglishPayload = {
      ...basePayload,
      englishRequirements: 'Fluent spoken English for daily real-time meetings with US product team',
      skillsMatchScore: 88,
      hireabilityScore: 68,
      criticalSkillGaps: [
        {
          skill: 'Spoken English',
          severity: 'nice_to_have',
          note: 'Требуется регулярная устная разговорная практика на дейли'
        }
      ],
      shortcomingsAndGaps: [
        'Существенный риск: ежедневные созвоны на английском в реальном времени потребуют языковой адаптации'
      ],
      overallRecommendation: 'maybe'
    };

    const unspecifiedEnglishPayload = {
      ...basePayload,
      englishRequirements: 'Не указано в описании вакансии',
      skillsMatchScore: 88,
      hireabilityScore: 84,
      criticalSkillGaps: [],
      unknownsAndCaveats: ['Требования к разговорному английскому не конкретизированы'],
      overallRecommendation: 'worth_applying'
    };

    const strongTechnicalWithEnglishGapPayload = {
      ...basePayload,
      englishRequirements: 'Upper-Intermediate / Advanced spoken English',
      skillsMatchScore: 92,
      hireabilityScore: 72,
      criticalSkillGaps: [],
      shortcomingsAndGaps: ['Потребуется подтвердить разговорный английский на техническом интервью'],
      overallRecommendation: 'worth_applying'
    };

    const mockProvider = new GroqProvider({
      apiKey: 'q-key',
      fetchFn: (async (url, init) => {
        const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
        const userContent = body.messages[1]?.content ?? '';
        let chosenPayload: Record<string, unknown> = writtenOnlyPayload;

        if (userContent.includes('Daily live spoken standups')) {
          chosenPayload = dailySpokenEnglishPayload;
        } else if (userContent.includes('B2+ English level required')) {
          chosenPayload = b2RequirementPayload;
        } else if (userContent.includes('Middle Frontend Developer (React, Next.js). Remote Ukraine.')) {
          chosenPayload = unspecifiedEnglishPayload;
        } else if (userContent.includes('Senior-like React, TypeScript, Next.js master')) {
          chosenPayload = strongTechnicalWithEnglishGapPayload;
        }

        return new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify(chosenPayload) } }] }),
          { status: 200 }
        );
      }) as typeof fetch
    });

    const writtenResult = await mockProvider.analyzeVacancy(
      createInput({
        externalId: 'written-job',
        rawDescription: 'React, TypeScript, documentation and written communication in English.'
      })
    );
    assert.equal(writtenResult.overallRecommendation, 'strong_match');
    assert.equal(
      writtenResult.criticalSkillGaps.some((g) => g.skill.toLowerCase().includes('english')),
      false
    );

    const b2Result = await mockProvider.analyzeVacancy(
      createInput({
        externalId: 'b2-job',
        rawDescription: 'React, TypeScript, Next.js. B2+ English level required.'
      })
    );
    assert.equal(b2Result.overallRecommendation, 'worth_applying');
    assert.notEqual(String(b2Result.overallRecommendation), 'reject');
    assert.notEqual(String(b2Result.overallRecommendation), 'low_priority');
    assert.equal(
      b2Result.criticalSkillGaps.some((g) => g.severity === 'critical_mismatch'),
      false
    );

    const spokenResult = await mockProvider.analyzeVacancy(
      createInput({
        externalId: 'daily-speaking-job',
        rawDescription: 'Middle React Dev. Daily live spoken standups with US client.'
      })
    );
    assert.equal(spokenResult.overallRecommendation, 'maybe');
    assert.notEqual(String(spokenResult.overallRecommendation), 'reject');
    assert.notEqual(String(spokenResult.overallRecommendation), 'low_priority');
    assert.ok(spokenResult.shortcomingsAndGaps.some((gap) => gap.includes('ежедневные созвоны')));
    assert.equal(
      spokenResult.criticalSkillGaps.some((g) => g.severity === 'critical_mismatch'),
      false
    );

    const unspecifiedResult = await mockProvider.analyzeVacancy(
      createInput({
        externalId: 'unspecified-job',
        rawDescription: 'Middle Frontend Developer (React, Next.js). Remote Ukraine.'
      })
    );
    assert.equal(unspecifiedResult.hireabilityScore, 84);
    assert.equal(unspecifiedResult.skillsMatchScore, 88);
    assert.equal(unspecifiedResult.overallRecommendation, 'worth_applying');

    const strongTechResult = await mockProvider.analyzeVacancy(
      createInput({
        externalId: 'strong-tech-job',
        rawDescription: 'Senior-like React, TypeScript, Next.js master. Upper-Intermediate English.'
      })
    );
    assert.equal(strongTechResult.skillsMatchScore, 92);
    assert.equal(strongTechResult.overallRecommendation, 'worth_applying');
    assert.notEqual(String(strongTechResult.overallRecommendation), 'low_priority');
    assert.notEqual(String(strongTechResult.overallRecommendation), 'reject');
  });
});
