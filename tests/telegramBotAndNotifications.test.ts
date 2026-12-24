import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseAndValidateAiAnalysis } from '../src/core/aiAnalysisValidator.js';
import { generateCoverLetterDraft } from '../src/core/coverLetterGenerator.js';
import { collectJobsFromSources } from '../src/core/jobCollector.js';
import { CORE_CANDIDATE_PROFILE } from '../src/domain/candidateProfile.js';
import type { JobSourceAdapter } from '../src/domain/interfaces.js';
import type { OverallRecommendation, RawDiscoveredJob } from '../src/domain/types.js';
import { DEFAULT_BOT_COMMANDS, TelegramBotHandler } from '../src/providers/telegram/telegramBotHandler.js';
import {
  splitTelegramMessage,
  TelegramApiError,
  TelegramClient
} from '../src/providers/telegram/telegramClient.js';
import {
  formatDailyDigestHtml,formatStatusHtml,formatVacancyListHtml,
  formatLastRunHtml,
  formatSearchSummaryHtml,
  formatVacancyCardHtml
} from '../src/providers/telegram/telegramFormatter.js';
import {
  getKyivDateAndTime,
  sendDailyDigestIfDue,
  sendPendingInstantAlerts
} from '../src/providers/telegram/telegramNotifier.js';
import { D1JobRepository } from '../src/worker/d1Repository.js';
import { InMemoryD1Database } from './helpers/inMemoryD1.js';

interface RecordedTelegramCall {
  method: string;
  body: Record<string, unknown>;
}

function createMockTelegramClient(options: {
  failTimesBeforeSuccess?: number;
  failStatus?: number;
  alwaysFail?: boolean;
} = {}): { client: TelegramClient; calls: RecordedTelegramCall[] } {
  const calls: RecordedTelegramCall[] = [];
  let attemptCounter = 0;

  const client = new TelegramClient({
    botToken: 'mock-bot-token',
    maxRetries: 2,
    sleepFn: async () => undefined,
    fetchFn: (async (url, init) => {
      const urlString = String(url);
      const method = urlString.split('/').pop() ?? 'unknown';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ method, body });
      attemptCounter += 1;

      if (options.alwaysFail) {
        return new Response(
          JSON.stringify({ ok: false, description: 'Internal Server Error' }),
          { status: options.failStatus ?? 500 }
        );
      }

      if (
        options.failTimesBeforeSuccess !== undefined &&
        attemptCounter <= options.failTimesBeforeSuccess
      ) {
        return new Response(
          JSON.stringify({
            ok: false,
            description: 'Too Many Requests',
            parameters: { retry_after: 1 }
          }),
          { status: options.failStatus ?? 429 }
        );
      }

      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 100 + attemptCounter } }),
        { status: 200 }
      );
    }) as typeof fetch
  });

  return { client, calls };
}

async function seedAnalyzedJob(
  repository: D1JobRepository,
  overrides: {
    idSuffix: string;
    title: string;
    company: string;
    priority: 'A' | 'B' | 'C';
    skillsMatchScore: number;
    hireabilityScore: number;
    jobQualityScore: number;
    ukraineEligible: 'eligible' | 'not_eligible' | 'uncertain';
    overallRecommendation?: OverallRecommendation;
    analyzedAt?: string;
    discoveredAt?: string;
  },
  db?: InMemoryD1Database
): Promise<string> {
  const rawJob: RawDiscoveredJob = {
    sourceId: 'dou-rss',
    sourceName: 'DOU.ua RSS',
    externalId: overrides.idSuffix,
    originalUrl: `https://jobs.dou.ua/vacancies/${overrides.idSuffix}`,
    title: overrides.title,
    company: overrides.company,
    rawDescription: 'React, TypeScript, Next.js. Contact: hr@company.dev',
    location: 'Remote (Ukraine)',
    workFormatHint: 'remote',
    employmentTypeHint: 'full_time',
    salaryTextHint: '$1600-$2000',
    publishedAt: '2026-11-27T08:00:00Z'
  };

  const source: JobSourceAdapter = {
    sourceId: 'dou-rss',
    sourceName: 'DOU.ua RSS',
    sourceType: 'rss',
    async fetchLatestJobs() {
      return [rawJob];
    }
  };

  await collectJobsFromSources([source], repository);
  const batch = await repository.claimNextPendingBatch(1);
  const jobId = batch[0]!.jobId;

  const analysis = parseAndValidateAiAnalysis(
    JSON.stringify({
      workFormat: 'remote',
      employmentType: 'full_time',
      salaryMin: 1600,
      salaryMax: 2000,
      salaryCurrency: 'USD',
      salaryPeriod: 'monthly',
      salaryGrossOrNet: 'unknown',
      salaryTransparency: 'disclosed',
      salaryEstimated: false,
      salaryConfidence: 'high',
      salaryEstimationNote: null,
      ukraineEligible: overrides.ukraineEligible,
      ukraineEligibilityEvidence: 'Explicitly mentions Ukraine',
      requiredTechnologies: ['React', 'TypeScript', 'Next.js'],
      requiredExperience: '2-3 years',
      englishRequirements: 'Intermediate',
      skillsMatchScore: overrides.skillsMatchScore,
      hireabilityScore: overrides.hireabilityScore,
      hireabilityExplanation: 'Matches 3 years React/TS background.',
      criticalSkillGaps: [],
      jobQualityScore: overrides.jobQualityScore,
      jobQualityEvidence: {
        verifiedFacts: ['Salary disclosed'],
        indirectSignals: [],
        unknownAreas: ['Interview stages unknown']
      },
      workLifeBalanceScore: 65,
      workLifeBalanceEvidence: {
        verifiedFacts: [],
        indirectSignals: [],
        unknownAreas: ['Overtime policy not mentioned']
      },
      whyMatches: ['React + TypeScript + Next.js'],
      whyHireable: ['3 years commercial experience'],
      shortcomingsAndGaps: [],
      redFlags: [],
      unknownsAndCaveats: ['Gross/Net not specified'],
      overallRecommendation: overrides.overallRecommendation ?? 'strong_match',
      recommendationSummary: 'Strong match for frontend profile.'
    }),
    {
      job: rawJob,
      canonicalUrl: rawJob.originalUrl,
      priority: overrides.priority,
      matchedCategoryLabel: 'Frontend',
      candidateProfile: CORE_CANDIDATE_PROFILE,
      recentFeedbackSummary: null
    },
    'gemini:gemini-2.5-flash'
  );

  await repository.saveAnalysisResult(jobId, analysis);
  await repository.markCompleted(batch[0]!.id);
  if (db && (overrides.analyzedAt || overrides.discoveredAt)) {
    if (overrides.analyzedAt) {
      db.rawDatabase
        .prepare('UPDATE jobs SET analyzed_at = ? WHERE id = ?')
        .run(overrides.analyzedAt, jobId);
    }
    if (overrides.discoveredAt) {
      db.rawDatabase
        .prepare('UPDATE jobs SET discovered_at = ? WHERE id = ?')
        .run(overrides.discoveredAt, jobId);
    }
  }
  return jobId;
}

describe('Telegram bot handler, authorization, feedback, and cover letter drafts', () => {
  it('blocks unauthorized users on both messages and callback queries', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);
    const { client, calls } = createMockTelegramClient();

    const bot = new TelegramBotHandler({
      allowedUserId: '123456',
      repository,
      telegramClient: client
    });

    const msgResult = await bot.handleUpdate({
      message: { message_id: 1, from: { id: 999999 }, chat: { id: 999999 }, text: '/stats' }
    });
    const cbResult = await bot.handleUpdate({
      callback_query: { id: 'cb-1', from: { id: 999999 }, data: 'fb:good:abc' }
    });

    assert.equal(msgResult.authorized, false);
    assert.equal(cbResult.authorized, false);
    assert.equal(calls.some((call) => call.method === 'sendMessage'), false);
  });

  it('handles /start, /help, /recent, /saved, /stats, /status and feedback idempotently', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);
    const jobId = await seedAnalyzedJob(repository, {
      idSuffix: 'job-1',
      title: 'Middle React Developer',
      company: 'GoodTech',
      priority: 'A',
      skillsMatchScore: 88,
      hireabilityScore: 85,
      jobQualityScore: 78,
      ukraineEligible: 'eligible'
    });

    const { client, calls } = createMockTelegramClient();
    const bot = new TelegramBotHandler({
      allowedUserId: '123456',
      repository,
      telegramClient: client
    });

    for (const cmd of ['/start', '/help', '/recent', '/stats', '/status']) {
      const res = await bot.handleUpdate({
        message: { message_id: 1, from: { id: 123456 }, chat: { id: 123456 }, text: cmd }
      });
      assert.equal(res.authorized, true);
    }

    assert.equal(calls.filter((c) => c.method === 'sendMessage').length, 5);

    await bot.handleUpdate({
      callback_query: {
        id: 'cb-save-1',
        from: { id: 123456 },
        message: { message_id: 10, chat: { id: 123456 } },
        data: `fb:save:${jobId}`
      }
    });

    await bot.handleUpdate({
      callback_query: {
        id: 'cb-save-2',
        from: { id: 123456 },
        message: { message_id: 10, chat: { id: 123456 } },
        data: `fb:save:${jobId}`
      }
    });

    const feedbackCount = db.rawDatabase
      .prepare('SELECT COUNT(*) as cnt FROM job_feedback WHERE job_id = ?')
      .get(jobId) as { cnt: number };
    assert.equal(feedbackCount.cnt, 1);

    const savedBefore = calls.length;
    await bot.handleUpdate({
      message: { message_id: 2, from: { id: 123456 }, chat: { id: 123456 }, text: '/saved' }
    });
    const savedReply = calls.slice(savedBefore).find((c) => c.method === 'sendMessage');
    assert.match(String(savedReply?.body.text ?? ''), /Middle React Developer/);

    await bot.handleUpdate({
      callback_query: {
        id: 'cb-not-1',
        from: { id: 123456 },
        message: { message_id: 10, chat: { id: 123456 } },
        data: `fb:not:${jobId}`
      }
    });
    assert.equal(
      calls.some((c) => c.method === 'editMessageReplyMarkup'),
      true
    );

    await bot.handleUpdate({
      callback_query: {
        id: 'cb-reason-1',
        from: { id: 123456 },
        message: { message_id: 10, chat: { id: 123456 } },
        data: `fb:reason:${jobId}:salary`
      }
    });

    const reasonRow = db.rawDatabase
      .prepare("SELECT rejection_reason FROM job_feedback WHERE action = 'not_suitable'")
      .get() as { rejection_reason: string };
    assert.equal(reasonRow.rejection_reason, 'salary');

    await bot.handleUpdate({
      callback_query: {
        id: 'cb-hide-1',
        from: { id: 123456 },
        message: { message_id: 10, chat: { id: 123456 } },
        data: `fb:hide:${jobId}`
      }
    });
    const suppressedRow = db.rawDatabase
      .prepare('SELECT company_normalized FROM suppressed_patterns LIMIT 1')
      .get() as { company_normalized: string };
    assert.equal(suppressedRow.company_normalized, 'goodtech');
  });

  it('generates cover letter drafts without inventing experience and caches them', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);
    const jobId = await seedAnalyzedJob(repository, {
      idSuffix: 'job-draft',
      title: 'TypeScript Frontend Engineer',
      company: 'DraftCo',
      priority: 'A',
      skillsMatchScore: 90,
      hireabilityScore: 86,
      jobQualityScore: 80,
      ukraineEligible: 'eligible'
    });

    const view = await repository.getAnalyzedJobViewById(jobId);
    assert.ok(view !== null);

    const fallbackDraft = await generateCoverLetterDraft(view.analysis, CORE_CANDIDATE_PROFILE);
    assert.match(fallbackDraft, /3 years of commercial frontend development experience/);
    assert.match(fallbackDraft, /Odesa, Ukraine/);

    const { client, calls } = createMockTelegramClient();
    const bot = new TelegramBotHandler({
      allowedUserId: '123456',
      repository,
      telegramClient: client,
      coverLetterAiCompleter: {
        async generateText() {
          return 'Custom concise cover letter mentioning 3 years of React and TypeScript.';
        }
      }
    });

    await bot.handleUpdate({
      callback_query: {
        id: 'cb-draft',
        from: { id: 123456 },
        message: { message_id: 20, chat: { id: 123456 } },
        data: `draft:${jobId}`
      }
    });

    const draftMessage = calls.find((c) => c.method === 'sendMessage');
    assert.match(String(draftMessage?.body.text ?? ''), /Custom concise cover letter/);
  });

  it('shows persistent ReplyKeyboardMarkup after /start and maps all 6 Russian buttons to existing commands', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);
    for (let index = 1; index <= 6; index += 1) {
      await seedAnalyzedJob(repository, {
        idSuffix: `btn-${index}`,
        title: `Frontend React Dev ${index}`,
        company: `BtnCo${index}`,
        priority: 'A',
        skillsMatchScore: 85,
        hireabilityScore: 80,
        jobQualityScore: 75,
        ukraineEligible: 'eligible'
      });
    }

    const { client, calls } = createMockTelegramClient();
    let manualDispatchCalled = 0;
    const bot = new TelegramBotHandler({
      allowedUserId: '123456',
      repository,
      telegramClient: client,
      onManualDispatchRequest: async () => {
        manualDispatchCalled += 1;
        return { triggered: true, httpStatus: 204 };
      }
    });

    const registerResult = await bot.registerBotCommands();
    assert.equal(registerResult, true);
    assert.equal(DEFAULT_BOT_COMMANDS.length, 9);
    assert.deepEqual(DEFAULT_BOT_COMMANDS, [
      { command: 'start', description: 'Запустить бота' },
      { command: 'help', description: 'Помощь' },
      { command: 'jobs', description: 'Вакансии' },
      { command: 'favorites', description: 'Избранное' },
      { command: 'search', description: 'Запустить поиск' },
      { command: 'last', description: 'Последний поиск' },
      { command: 'stats', description: 'Статистика' },
      { command: 'status', description: 'Состояние системы' },
      { command: 'switch', description: 'Переключить профиль (админ)' }
    ]);

    const setCommandsCall = calls.find((c) => c.method === 'setMyCommands');
    assert.ok(setCommandsCall !== undefined);
    assert.deepEqual(setCommandsCall?.body.commands, DEFAULT_BOT_COMMANDS);

    await bot.handleUpdate({
      message: { message_id: 1, from: { id: 123456 }, chat: { id: 123456 }, text: '/start' }
    });

    const startCall = calls.find((c) => c.method === 'sendMessage');
    const startReplyMarkup = startCall?.body.reply_markup as {
      keyboard?: Array<Array<{ text: string }>>;
      resize_keyboard?: boolean;
      is_persistent?: boolean;
    };
    assert.equal(startReplyMarkup?.is_persistent, true);
    assert.equal(startReplyMarkup?.resize_keyboard, true);
    assert.equal(startReplyMarkup?.keyboard?.length, 2);
    assert.equal(startReplyMarkup?.keyboard?.flat().length, 4);
    assert.deepEqual(startReplyMarkup?.keyboard, [
      [{ text: '💼 Вакансии' }, { text: '⭐ Избранное' }],
      [{ text: '🔄 Запустить поиск' }, { text: '📊 Статистика' }]
    ]);

    const inputToExpectedAction: Array<[string, string]> = [
      ['💼 Вакансии', 'command_recent'],
      ['⭐ Избранное', 'command_saved'],
      ['📊 Статистика', 'command_stats'],
      ['🟢 Состояние', 'command_status'],
      ['📊 Последний поиск', 'command_last_run'],
      ['🔄 Запустить поиск', 'command_run_now'],
      ['❓ Помощь', 'command_help'],
      ['/jobs', 'command_recent'],
      ['/favorites', 'command_saved'],
      ['/search', 'command_run_now'],
      ['/last', 'command_last_run'],
      ['/recent', 'command_recent'],
      ['/saved', 'command_saved'],
      ['/run_now', 'command_run_now'],
      ['/last_run', 'command_last_run'],
      ['/stats', 'command_stats'],
      ['/status', 'command_status'],
      ['/help', 'command_help']
    ];

    for (const [inputText, expectedAction] of inputToExpectedAction) {
      const result = await bot.handleUpdate({
        message: { message_id: 2, from: { id: 123456 }, chat: { id: 123456 }, text: inputText }
      });
      assert.equal(result.action, expectedAction);
    }

    assert.equal(manualDispatchCalled, 3);

    const recentCalls = calls.filter(
      (c) =>
        c.method === 'sendMessage' &&
        typeof c.body.reply_markup === 'object' &&
        c.body.reply_markup !== null &&
        'inline_keyboard' in c.body.reply_markup
    );
    assert.ok(recentCalls.length > 0);
    const recentInlineMarkup = recentCalls[0]?.body.reply_markup as {
      inline_keyboard?: Array<Array<{ text: string }>>;
    };
    assert.equal(
      recentInlineMarkup?.inline_keyboard?.flat().some((btn) => btn.text === 'Вперёд ➡️'),
      true
    );
  });

  it('tracks search runs, records metrics, recovers from abnormal termination, and formats /last_run', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);
    const { client, calls } = createMockTelegramClient();
    const bot = new TelegramBotHandler({
      allowedUserId: '123456',
      repository,
      telegramClient: client
    });

    const runId = await repository.acquireRunLock('collector_and_ai', 900);
    assert.ok(runId !== null);

    const activeRun = await repository.getTaskRunById(runId);
    assert.equal(activeRun?.status, 'running');

    await repository.finishRunLock('collector_and_ai', runId, {
      status: 'completed',
      jobsDiscovered: 24,
      jobsQueued: 6,
      jobsAnalyzed: 5,
      notificationsSent: 1,
      sourcesCount: 5,
      jobsFilteredIn: 10,
      errorsCount: 0,
      errorSummary: null
    });

    const finishedRun = await repository.getLastTaskRun();
    assert.equal(finishedRun?.status, 'completed');
    assert.equal(finishedRun?.jobsDiscovered, 24);
    assert.equal(finishedRun?.sourcesCount, 5);
    assert.equal(finishedRun?.jobsFilteredIn, 10);
    assert.equal(finishedRun?.jobsQueued, 6);
    assert.equal(finishedRun?.jobsAnalyzed, 5);

    await bot.handleUpdate({
      message: { message_id: 1, from: { id: 123456 }, chat: { id: 123456 }, text: '/last_run' }
    });

    const lastRunCall = calls.find((c) => c.method === 'sendMessage');
    assert.match(String(lastRunCall?.body.text ?? ''), /Информация о последнем поиске/);
    assert.match(String(lastRunCall?.body.text ?? ''), /Обработано источников: <b>5<\/b>/);
    assert.match(String(lastRunCall?.body.text ?? ''), /Найдено вакансий: <b>24<\/b>/);

    const staleRunId = await repository.acquireRunLock('collector_and_ai', 900);
    assert.ok(staleRunId !== null);

    db.rawDatabase
      .prepare("UPDATE task_runs SET started_at = datetime('now', '-25 minutes') WHERE id = ?")
      .run(staleRunId);

    await repository.expireStaleTaskRuns(20);
    const recovered = await repository.getTaskRunById(staleRunId);
    assert.equal(recovered?.id, staleRunId);
    assert.equal(recovered?.status, 'failed');
    assert.match(String(recovered?.errorSummary ?? ''), /Аварийное завершение/);

    const quotaPausedRunId = await repository.acquireRunLock('collector_and_ai', 900);
    assert.ok(quotaPausedRunId !== null);
    await repository.finishRunLock('collector_and_ai', quotaPausedRunId, {
      status: 'partial',
      jobsDiscovered: 374,
      jobsQueued: 40,
      jobsAnalyzed: 0,
      notificationsSent: 0,
      sourcesCount: 5,
      jobsFilteredIn: 40,
      errorsCount: 0,
      errorSummary:
        'Сбор завершён успешно. AI-анализ приостановлен: исчерпан лимит квот или недоступны провайдеры ИИ. Оставшиеся вакансии сохранены в очереди.'
    });

    const quotaRunRecord = await repository.getTaskRunById(quotaPausedRunId);
    assert.ok(quotaRunRecord !== null);
    const formattedLastRun = formatLastRunHtml(quotaRunRecord);
    assert.match(formattedLastRun, /Сбор завершён, AI-анализ приостановлен \(квоты ИИ\)/);
    assert.match(formattedLastRun, /Количество ошибок: <b>0<\/b>/);
    assert.match(formattedLastRun, /<b>Предупреждение:<\/b>/);
    assert.ok(!formattedLastRun.includes('<b>Ошибки:</b>'));

    const formattedSearchSummary = formatSearchSummaryHtml(quotaRunRecord);
    assert.match(formattedSearchSummary, /Сбор завершён, AI-анализ приостановлен \(квоты ИИ\)/);
    assert.match(formattedSearchSummary, /Количество ошибок: <b>0<\/b>/);
    assert.match(formattedSearchSummary, /<b>Предупреждение:<\/b>/);
    assert.ok(!formattedSearchSummary.includes('<b>Ошибки:</b>'));
  });

  it('paginates vacancy list with 5 items per page, supports filters, and opens detailed vacancy card', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);

    for (let index = 1; index <= 7; index += 1) {
      await seedAnalyzedJob(repository, {
        idSuffix: `page-job-${index}`,
        title: `Frontend Engineer ${index}`,
        company: `Company ${index}`,
        priority: 'A',
        skillsMatchScore: 80 + index,
        hireabilityScore: 75 + index,
        jobQualityScore: 75,
        ukraineEligible: 'eligible'
      });
    }

    const { client, calls } = createMockTelegramClient();
    const bot = new TelegramBotHandler({
      allowedUserId: '123456',
      repository,
      telegramClient: client
    });

    await bot.handleUpdate({
      message: { message_id: 1, from: { id: 123456 }, chat: { id: 123456 }, text: '/recent' }
    });

    const listMessage = calls.find((c) => c.method === 'sendMessage');
    const listText = String(listMessage?.body.text ?? '');
    assert.match(listText, /Страница <b>1<\/b> из <b>2<\/b> \(всего: <b>7<\/b>\)/);
    assert.match(listText, /1\. Frontend Engineer/);
    assert.match(listText, /5\. Frontend Engineer/);

    const listMarkup = listMessage?.body.reply_markup as {
      inline_keyboard?: Array<Array<{ text: string; callback_data?: string }>>;
    };
    const rowNumbers = listMarkup?.inline_keyboard?.[0];
    assert.equal(rowNumbers?.length, 5);

    const openTargetCallback = rowNumbers?.[0]?.callback_data;
    assert.ok(openTargetCallback?.startsWith('v:open:'));

    await bot.handleUpdate({
      callback_query: {
        id: 'cb-open-target',
        from: { id: 123456 },
        message: { message_id: 10, chat: { id: 123456 } },
        data: openTargetCallback
      }
    });

    const editedCardCall = calls.find((c) => c.method === 'editMessageText');
    assert.match(String(editedCardCall?.body.text ?? ''), /<b>Формат работы:<\/b>/);

    const cardMarkup = editedCardCall?.body.reply_markup as {
      inline_keyboard?: Array<Array<{ text: string; callback_data?: string }>>;
    };
    assert.ok(
      cardMarkup?.inline_keyboard?.flat().some((btn) => btn.text === '⬅️ К списку вакансий')
    );

    await bot.handleUpdate({
      callback_query: {
        id: 'cb-filter-strong',
        from: { id: 123456 },
        message: { message_id: 10, chat: { id: 123456 } },
        data: 'v:flt:strong_match'
      }
    });

    const filteredCall = calls.filter((c) => c.method === 'editMessageText').pop();
    assert.match(String(filteredCall?.body.text ?? ''), /Отличное совпадение/);
  });

  it('sorts /jobs by recommendation category, AI scores, and analysis date across all pagination pages', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);

    const seededJobs: Array<{
      idSuffix: string;
      title: string;
      overallRecommendation: OverallRecommendation;
      hireabilityScore: number;
      skillsMatchScore: number;
      jobQualityScore: number;
      analyzedAt: string;
    }> = [
      {
        idSuffix: 'sort-reject-newest',
        title: 'Reject Newest Role',
        overallRecommendation: 'reject',
        hireabilityScore: 95,
        skillsMatchScore: 95,
        jobQualityScore: 95,
        analyzedAt: '2026-12-01 12:00:00'
      },
      {
        idSuffix: 'sort-low-newer',
        title: 'Low Priority Newer',
        overallRecommendation: 'low_priority',
        hireabilityScore: 90,
        skillsMatchScore: 90,
        jobQualityScore: 90,
        analyzedAt: '2026-12-01 11:00:00'
      },
      {
        idSuffix: 'sort-maybe-lower',
        title: 'Maybe Lower Skills',
        overallRecommendation: 'maybe',
        hireabilityScore: 70,
        skillsMatchScore: 65,
        jobQualityScore: 70,
        analyzedAt: '2026-12-01 10:00:00'
      },
      {
        idSuffix: 'sort-maybe-higher',
        title: 'Maybe Higher Skills',
        overallRecommendation: 'maybe',
        hireabilityScore: 70,
        skillsMatchScore: 80,
        jobQualityScore: 70,
        analyzedAt: '2026-11-30 10:00:00'
      },
      {
        idSuffix: 'sort-worth-older',
        title: 'Worth Applying Older Tie',
        overallRecommendation: 'worth_applying',
        hireabilityScore: 80,
        skillsMatchScore: 75,
        jobQualityScore: 75,
        analyzedAt: '2026-11-28 09:00:00'
      },
      {
        idSuffix: 'sort-worth-newer',
        title: 'Worth Applying Newer Tie',
        overallRecommendation: 'worth_applying',
        hireabilityScore: 80,
        skillsMatchScore: 75,
        jobQualityScore: 75,
        analyzedAt: '2026-11-29 09:00:00'
      },
      {
        idSuffix: 'sort-worth-quality',
        title: 'Worth Applying Higher Quality',
        overallRecommendation: 'worth_applying',
        hireabilityScore: 80,
        skillsMatchScore: 75,
        jobQualityScore: 88,
        analyzedAt: '2026-11-27 09:00:00'
      },
      {
        idSuffix: 'sort-worth-top',
        title: 'Worth Applying Top Hireability',
        overallRecommendation: 'worth_applying',
        hireabilityScore: 84,
        skillsMatchScore: 72,
        jobQualityScore: 70,
        analyzedAt: '2026-11-26 09:00:00'
      },
      {
        idSuffix: 'sort-strong-2',
        title: 'Strong Match Second',
        overallRecommendation: 'strong_match',
        hireabilityScore: 86,
        skillsMatchScore: 85,
        jobQualityScore: 80,
        analyzedAt: '2026-11-25 09:00:00'
      },
      {
        idSuffix: 'sort-strong-1',
        title: 'Strong Match Oldest But Best',
        overallRecommendation: 'strong_match',
        hireabilityScore: 92,
        skillsMatchScore: 90,
        jobQualityScore: 85,
        analyzedAt: '2026-11-24 09:00:00'
      },
      {
        idSuffix: 'sort-reject-older',
        title: 'Reject Older Lower Score',
        overallRecommendation: 'reject',
        hireabilityScore: 20,
        skillsMatchScore: 25,
        jobQualityScore: 30,
        analyzedAt: '2026-11-23 09:00:00'
      }
    ];

    for (const item of seededJobs) {
      await seedAnalyzedJob(
        repository,
        {
          idSuffix: item.idSuffix,
          title: item.title,
          company: `Co-${item.idSuffix}`,
          priority: 'A',
          skillsMatchScore: item.skillsMatchScore,
          hireabilityScore: item.hireabilityScore,
          jobQualityScore: item.jobQualityScore,
          ukraineEligible: 'eligible',
          overallRecommendation: item.overallRecommendation,
          analyzedAt: item.analyzedAt,
          discoveredAt: item.analyzedAt
        },
        db
      );
    }

    const expectedOrder = [
      'Strong Match Oldest But Best',
      'Strong Match Second',
      'Worth Applying Top Hireability',
      'Worth Applying Higher Quality',
      'Worth Applying Newer Tie',
      'Worth Applying Older Tie',
      'Maybe Higher Skills',
      'Maybe Lower Skills',
      'Low Priority Newer',
      'Reject Newest Role',
      'Reject Older Lower Score'
    ];

    const page1 = await repository.getVacanciesPage('all', 1, 5);
    const page2 = await repository.getVacanciesPage('all', 2, 5);
    const page3 = await repository.getVacanciesPage('all', 3, 5);

    assert.equal(page1.totalCount, 11);
    assert.equal(page1.totalPages, 3);
    assert.deepEqual(
      [...page1.items, ...page2.items, ...page3.items].map((item) => item.title),
      expectedOrder
    );

    const { client, calls } = createMockTelegramClient();
    const bot = new TelegramBotHandler({
      allowedUserId: '123456',
      repository,
      telegramClient: client
    });

    await bot.handleUpdate({
      message: { message_id: 1, from: { id: 123456 }, chat: { id: 123456 }, text: '/jobs' }
    });

    const jobsPage1Msg = calls.find((c) => c.method === 'sendMessage');
    const jobsPage1Text = String(jobsPage1Msg?.body.text ?? '');
    assert.match(jobsPage1Text, /1\. Strong Match Oldest But Best/);
    assert.match(jobsPage1Text, /2\. Strong Match Second/);
    assert.match(jobsPage1Text, /5\. Worth Applying Newer Tie/);
    assert.ok(!jobsPage1Text.includes('Reject Newest Role'));

    await bot.handleUpdate({
      callback_query: {
        id: 'cb-jobs-page-2',
        from: { id: 123456 },
        message: { message_id: 10, chat: { id: 123456 } },
        data: 'v:page:all:2'
      }
    });
    const jobsPage2Call = calls.filter((c) => c.method === 'editMessageText').pop();
    const jobsPage2Text = String(jobsPage2Call?.body.text ?? '');
    assert.match(jobsPage2Text, /6\. Worth Applying Older Tie/);
    assert.match(jobsPage2Text, /9\. Low Priority Newer/);
    assert.match(jobsPage2Text, /10\. Reject Newest Role/);

    await bot.handleUpdate({
      callback_query: {
        id: 'cb-jobs-page-3',
        from: { id: 123456 },
        message: { message_id: 10, chat: { id: 123456 } },
        data: 'v:page:all:3'
      }
    });
    const jobsPage3Call = calls.filter((c) => c.method === 'editMessageText').pop();
    const jobsPage3Text = String(jobsPage3Call?.body.text ?? '');
    assert.match(jobsPage3Text, /11\. Reject Older Lower Score/);
  });

  it('preserves attractiveness ordering across Telegram filters, saved jobs, card navigation, and legacy lists', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);

    const rejectSavedId = await seedAnalyzedJob(
      repository,
      {
        idSuffix: 'flt-reject-saved',
        title: 'Saved Reject Job',
        company: 'SavedRejectCo',
        priority: 'A',
        skillsMatchScore: 40,
        hireabilityScore: 30,
        jobQualityScore: 50,
        ukraineEligible: 'not_eligible',
        overallRecommendation: 'reject',
        analyzedAt: '2026-12-01 12:00:00'
      },
      db
    );
    const worthSavedId = await seedAnalyzedJob(
      repository,
      {
        idSuffix: 'flt-worth-saved',
        title: 'Saved Worth Applying Job',
        company: 'SavedWorthCo',
        priority: 'B',
        skillsMatchScore: 76,
        hireabilityScore: 78,
        jobQualityScore: 80,
        ukraineEligible: 'eligible',
        overallRecommendation: 'worth_applying',
        analyzedAt: '2026-11-28 10:00:00'
      },
      db
    );
    const strongNewId = await seedAnalyzedJob(
      repository,
      {
        idSuffix: 'flt-strong-new',
        title: 'New Strong Match Job',
        company: 'StrongNewCo',
        priority: 'A',
        skillsMatchScore: 91,
        hireabilityScore: 90,
        jobQualityScore: 85,
        ukraineEligible: 'eligible',
        overallRecommendation: 'strong_match',
        analyzedAt: '2026-11-25 10:00:00'
      },
      db
    );
    await seedAnalyzedJob(
      repository,
      {
        idSuffix: 'flt-maybe-new',
        title: 'New Maybe Job',
        company: 'MaybeNewCo',
        priority: 'A',
        skillsMatchScore: 60,
        hireabilityScore: 62,
        jobQualityScore: 65,
        ukraineEligible: 'eligible',
        overallRecommendation: 'maybe',
        analyzedAt: '2026-12-01 11:00:00'
      },
      db
    );

    const { client, calls } = createMockTelegramClient();
    const bot = new TelegramBotHandler({
      allowedUserId: '123456',
      repository,
      telegramClient: client
    });

    await bot.handleUpdate({
      callback_query: {
        id: 'cb-save-reject',
        from: { id: 123456 },
        message: { message_id: 20, chat: { id: 123456 } },
        data: `fb:save:${rejectSavedId}`
      }
    });
    await bot.handleUpdate({
      callback_query: {
        id: 'cb-save-worth',
        from: { id: 123456 },
        message: { message_id: 21, chat: { id: 123456 } },
        data: `fb:save:${worthSavedId}`
      }
    });

    const savedPage = await repository.getVacanciesPage('saved', 1, 5);
    assert.deepEqual(
      savedPage.items.map((item) => item.title),
      ['Saved Worth Applying Job', 'Saved Reject Job']
    );

    const newPage = await repository.getVacanciesPage('new', 1, 5);
    assert.deepEqual(
      newPage.items.map((item) => item.title),
      ['New Strong Match Job', 'New Maybe Job']
    );

    const strongPage = await repository.getVacanciesPage('strong_match', 1, 5);
    assert.deepEqual(
      strongPage.items.map((item) => item.jobId),
      [strongNewId]
    );

    const recentLegacy = await repository.getRecentAnalyzedJobs(10, 0);
    assert.deepEqual(
      recentLegacy.map((item) => item.title),
      ['New Strong Match Job', 'Saved Worth Applying Job', 'New Maybe Job', 'Saved Reject Job']
    );

    const savedLegacy = await repository.getSavedJobs(10, 0);
    assert.deepEqual(
      savedLegacy.map((item) => item.title),
      ['Saved Worth Applying Job', 'Saved Reject Job']
    );

    await bot.handleUpdate({
      callback_query: {
        id: 'cb-flt-saved',
        from: { id: 123456 },
        message: { message_id: 30, chat: { id: 123456 } },
        data: 'v:flt:saved'
      }
    });
    const savedFilterEdit = calls.filter((c) => c.method === 'editMessageText').pop();
    const savedFilterText = String(savedFilterEdit?.body.text ?? '');
    assert.ok(
      savedFilterText.indexOf('Saved Worth Applying Job') <
        savedFilterText.indexOf('Saved Reject Job')
    );

    await bot.handleUpdate({
      callback_query: {
        id: 'cb-open-saved-first',
        from: { id: 123456 },
        message: { message_id: 30, chat: { id: 123456 } },
        data: `v:open:${worthSavedId}:saved:1`
      }
    });
    const openedCardEdit = calls.filter((c) => c.method === 'editMessageText').pop();
    assert.match(String(openedCardEdit?.body.text ?? ''), /Saved Worth Applying Job/);

    await bot.handleUpdate({
      callback_query: {
        id: 'cb-return-saved',
        from: { id: 123456 },
        message: { message_id: 30, chat: { id: 123456 } },
        data: 'v:page:saved:1'
      }
    });
    const returnedListEdit = calls.filter((c) => c.method === 'editMessageText').pop();
    assert.match(String(returnedListEdit?.body.text ?? ''), /Избранные вакансии/);
  });
});

describe('Telegram notifications, Europe/Kyiv digest, message splitting, and API errors', () => {
  it('sends instant alerts once and prevents duplicates via notification_logs', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);

    await seedAnalyzedJob(repository, {
      idSuffix: 'inst-1',
      title: 'React Next.js Engineer',
      company: 'TopCo',
      priority: 'A',
      skillsMatchScore: 85,
      hireabilityScore: 82,
      jobQualityScore: 75,
      ukraineEligible: 'eligible'
    });

    const { client } = createMockTelegramClient();
    const firstRun = await sendPendingInstantAlerts(repository, client, 123456);
    const secondRun = await sendPendingInstantAlerts(repository, client, 123456);

    assert.equal(firstRun.sent, 1);
    assert.equal(secondRun.attempted, 0);
    assert.equal(secondRun.sent, 0);
  });

  it('does not mark notification as sent when Telegram API fails', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);

    await seedAnalyzedJob(repository, {
      idSuffix: 'inst-fail',
      title: 'Frontend Engineer',
      company: 'FailAlertCo',
      priority: 'A',
      skillsMatchScore: 90,
      hireabilityScore: 88,
      jobQualityScore: 80,
      ukraineEligible: 'eligible'
    });

    const { client: failingClient } = createMockTelegramClient({ alwaysFail: true, failStatus: 500 });
    const failedRun = await sendPendingInstantAlerts(repository, failingClient, 123456);

    assert.equal(failedRun.failed, 1);
    assert.equal(failedRun.sent, 0);

    const { client: healthyClient } = createMockTelegramClient();
    const retryRun = await sendPendingInstantAlerts(repository, healthyClient, 123456);
    assert.equal(retryRun.sent, 1);
  });

  it('respects Europe/Kyiv time for daily digest and orders Priority A > B > C', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);

    await seedAnalyzedJob(repository, {
      idSuffix: 'dig-c',
      title: 'AI Evaluator',
      company: 'EvalCo',
      priority: 'C',
      skillsMatchScore: 70,
      hireabilityScore: 75,
      jobQualityScore: 70,
      ukraineEligible: 'eligible'
    });
    await seedAnalyzedJob(repository, {
      idSuffix: 'dig-a',
      title: 'Frontend Developer',
      company: 'FrontCo',
      priority: 'A',
      skillsMatchScore: 75,
      hireabilityScore: 75,
      jobQualityScore: 70,
      ukraineEligible: 'eligible'
    });
    await seedAnalyzedJob(repository, {
      idSuffix: 'dig-b',
      title: 'Manual QA',
      company: 'QACo',
      priority: 'B',
      skillsMatchScore: 72,
      hireabilityScore: 72,
      jobQualityScore: 70,
      ukraineEligible: 'eligible'
    });

    const { client, calls } = createMockTelegramClient();
    const earlyUtc = new Date('2026-11-27T06:30:00Z');
    const kyivEarly = getKyivDateAndTime(earlyUtc);
    assert.equal(kyivEarly.timeKey, '08:30');

    const earlyResult = await sendDailyDigestIfDue(repository, client, 123456, { now: earlyUtc });
    assert.equal(earlyResult.sent, false);

    const nineAmKyivUtc = new Date('2026-11-27T07:05:00Z');
    const dueResult = await sendDailyDigestIfDue(repository, client, 123456, {
      now: nineAmKyivUtc
    });

    assert.equal(dueResult.sent, true);
    assert.equal(dueResult.jobsIncluded, 3);

    const digestText = String(calls[0]?.body.text ?? '');
    const indexA = digestText.indexOf('[A]');
    const indexB = digestText.indexOf('[B]');
    const indexC = digestText.indexOf('[C]');
    assert.ok(indexA !== -1 && indexB !== -1 && indexC !== -1);
    assert.ok(indexA < indexB && indexB < indexC);

    const sameDaySecondRun = await sendDailyDigestIfDue(repository, client, 123456, {
      now: nineAmKyivUtc
    });
    assert.equal(sameDaySecondRun.sent, false);

    const emptyDigestHtml = formatDailyDigestHtml([], '2026-11-28');
    assert.match(emptyDigestHtml, /Подходящих вакансий/);
  });

  it('retries Telegram 429 errors and splits messages exceeding 4096 characters', async () => {
    const { client, calls } = createMockTelegramClient({
      failTimesBeforeSuccess: 1,
      failStatus: 429
    });

    const longText = `${'A'.repeat(3000)}\n${'B'.repeat(3000)}`;
    const chunks = splitTelegramMessage(longText);
    assert.equal(chunks.length, 2);
    assert.ok(chunks.every((chunk) => chunk.length <= 4096));

    const results = await client.sendMessage(123456, longText);
    assert.equal(results.length, 2);
    assert.equal(calls.length, 3);

    const { client: permanentFailClient } = createMockTelegramClient({
      alwaysFail: true,
      failStatus: 400
    });
    await assert.rejects(() => permanentFailClient.sendMessage(123456, 'hi'), TelegramApiError);
  });

  it('formats vacancy card with all required scores and unknown markers', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);
    const jobId = await seedAnalyzedJob(repository, {
      idSuffix: 'fmt-1',
      title: 'UI Engineer',
      company: 'FmtCo',
      priority: 'A',
      skillsMatchScore: 81,
      hireabilityScore: 80,
      jobQualityScore: 74,
      ukraineEligible: 'eligible'
    });

    const view = await repository.getAnalyzedJobViewById(jobId);
    assert.ok(view !== null);
    const html = formatVacancyCardHtml(view);

    assert.match(html, /UI Engineer/);
    assert.match(html, /Навыки <b>81<\/b>/);
    assert.match(html, /Шансы <b>80<\/b>/);
    assert.match(html, /Качество <b>74<\/b>/);
    assert.match(html, /Баланс <b>65<\/b>/);
    assert.match(html, /Неизвестные условия:/);
  });

  it('excludes reject, not_eligible, low scores, and critical blockers from daily digest', async () => {
    const db = new InMemoryD1Database();
    const repository = new D1JobRepository(db);

    const goodJobId = await seedAnalyzedJob(repository, {
      idSuffix: 'good-dig',
      title: 'React Middle Engineer',
      company: 'GoodCo',
      priority: 'A',
      skillsMatchScore: 82,
      hireabilityScore: 78,
      jobQualityScore: 75,
      ukraineEligible: 'eligible'
    });

    const rejectJobId = await seedAnalyzedJob(repository, {
      idSuffix: 'reject-dig',
      title: 'Angular Senior Lead',
      company: 'BadRejectCo',
      priority: 'A',
      skillsMatchScore: 90,
      hireabilityScore: 30,
      jobQualityScore: 70,
      ukraineEligible: 'eligible'
    });

    const notEligibleJobId = await seedAnalyzedJob(repository, {
      idSuffix: 'not-el-dig',
      title: 'Frontend Onsite DE',
      company: 'GermanyCo',
      priority: 'A',
      skillsMatchScore: 85,
      hireabilityScore: 70,
      jobQualityScore: 70,
      ukraineEligible: 'not_eligible'
    });

    const lowScoreJobId = await seedAnalyzedJob(repository, {
      idSuffix: 'low-dig',
      title: 'Low Score Junior',
      company: 'LowCo',
      priority: 'A',
      skillsMatchScore: 40,
      hireabilityScore: 35,
      jobQualityScore: 60,
      ukraineEligible: 'eligible'
    });

    const criticalGapJobId = await seedAnalyzedJob(repository, {
      idSuffix: 'crit-dig',
      title: 'Army Frontend Specialist',
      company: 'BattalionCo',
      priority: 'A',
      skillsMatchScore: 95,
      hireabilityScore: 55,
      jobQualityScore: 70,
      ukraineEligible: 'eligible'
    });

    const rejectAnalysis = (await repository.getAnalyzedJobViewById(rejectJobId))!.analysis;
    rejectAnalysis.overallRecommendation = 'reject';
    await repository.saveAnalysisResult(rejectJobId, rejectAnalysis);

    const criticalAnalysis = (await repository.getAnalyzedJobViewById(criticalGapJobId))!.analysis;
    criticalAnalysis.criticalSkillGaps = [
      { skill: 'Military Service', severity: 'critical_mismatch', note: 'Mobilization required' }
    ];
    await repository.saveAnalysisResult(criticalGapJobId, criticalAnalysis);

    const settings = await repository.getNotificationSettings();
    const digestCandidates = await repository.getPendingDailyDigestJobs(settings);

    assert.equal(digestCandidates.length, 1);
    assert.equal(digestCandidates[0]!.jobId, goodJobId);
    assert.equal(digestCandidates[0]!.company, 'GoodCo');

    const { client, calls } = createMockTelegramClient();
    const digestSummary = await sendDailyDigestIfDue(repository, client, 123456, {
      now: new Date('2026-11-27T07:15:00Z')
    });

    assert.equal(digestSummary.sent, true);
    assert.equal(digestSummary.jobsIncluded, 1);
    const sentText = String(calls[0]?.body.text ?? '');
    assert.match(sentText, /React Middle Engineer/);
    assert.ok(!sentText.includes('BadRejectCo'));
    assert.ok(!sentText.includes('GermanyCo'));
    assert.ok(!sentText.includes('LowCo'));
    assert.ok(!sentText.includes('BattalionCo'));
  });
});

describe('Telegram profile, navigation and scheduled-report contracts',()=>{
  function create(config:Partial<ConstructorParameters<typeof TelegramBotHandler>[0]>={}) {
    const db=new InMemoryD1Database();const repository=new D1JobRepository(db);
    const {calls,client}=createMockTelegramClient();
    const bot=new TelegramBotHandler({allowedUserId:'101',notifyAdminOnVisitor:true,userChatIds:{oleg:'202',empty:'',none:'0',pending:'REPLACE_WITH_OLEG_TELEGRAM_ID'},
      repository,telegramClient:client,...config});
    const msg=(text?:string,id?:number)=>bot.handleUpdate({message:{chat:{id:id??303},message_id:4,...(id===undefined?{}:{from:{id}}),...(text===undefined?{}:{text})}});
    const cb=(data?:string,id=101,inline=false)=>bot.handleUpdate({callback_query:{id:'abc',from:{id},...(data===undefined?{}:{data}),...(!inline?{message:{chat:{id},message_id:4}}:{})}});
    return {db,repository,calls,client,bot,msg,cb};
  }
  it('isolates admin commands, ignores empty updates and handles visitors with or without an owner',async()=>{
    const {repository,calls,bot,msg,cb}=create();
    assert.equal((await bot.handleUpdate({})).action,'ignored_empty_update');
    assert.equal((await msg()).authorized,false); assert.match(String(calls.at(-1)!.body.text),/ID: unknown/);
    assert.equal((await msg('/start',202)).action,'command_start');assert.ok(calls.some(c=>String(c.body.text).includes('Авторизованный пользователь')));
    assert.equal((await msg('/switch',202)).action,'command_unknown');
    assert.equal((await msg('/switch',101)).action,'switch_profile');assert.equal(await repository.getSetting('admin_active_profile'),'oleg');
    assert.equal((await cb('v:noop')).action,'v_noop');
    assert.equal((await msg('/oleg',101)).action,'oleg_vacancies');
    assert.equal((await msg('/switch',101)).action,'switch_profile');assert.equal(await repository.getSetting('admin_active_profile'),'primary');
    await repository.setSetting('last_github_dispatch_result','bad <upstream>');
    assert.equal((await msg('/status',101)).action,'command_status');assert.match(String(calls.at(-1)!.body.text),/&lt;upstream&gt;/);
    for(const owner of ['', '0']){
      const x=create({allowedUserId:owner});assert.equal((await x.msg('x',301)).authorized,false);
      assert.equal(x.calls.length,0);
    }
  });
  it('manual search distinguishes a daily report from run status and dispatch errors',async()=>{
    const x=create();assert.equal((await x.msg('/search',101)).action,'command_run_now_disabled');
    for(const result of [{triggered:false},{triggered:false,reason:'<missing>'},{triggered:true}]){
      const y=create({onManualDispatchRequest:async()=>result});assert.equal((await y.msg('/search',101)).action,'command_run_now');
      const html=String(y.calls.at(-1)!.body.text);
      assert.match(html,result.triggered?/09:00 по Киеву/:result.reason?/&lt;missing&gt;/:/Неизвестная ошибка/);
      assert.doesNotMatch(html,/После завершения бот автоматически/);
    }
  });
  it('handles deleted jobs, stale pagination, inline callbacks and missing data',async()=>{
    const {cb,calls}=create();
    for(const [data,action] of [[undefined,'callback_unknown'],['v:open:','vacancy_not_found'],['v:open:unknown','vacancy_not_found'],['draft:unknown','draft_not_found'],
      ['fb:good:','fb_invalid'],['fb:back:','fb_back'],['fb:not:','fb_choose_reason'],['fb:reason:','fb_invalid_reason'],['fb:reason:j:other-value','fb_invalid_reason'],
      ['nav:saved','nav_saved'],['nav:recent:-2','nav_recent'],['v:page:all:not-a-number','page_all_1'],['v:page:saved','page_saved_1'],['v:flt:all','filter_all']] as const){
      assert.equal((await cb(data)).action,action);
      assert.equal((await cb(data,101,true)).action,action);
    }
    assert.ok(calls.some(c=>String(c.body.text).includes('Сохранённых вакансий пока нет')));
  });
  it('opens, saves and paginates real fixture jobs; sends a new card when an edit is rejected',async()=>{
    const {repository,client,cb,calls}=create();
    const seed=(id:string)=>seedAnalyzedJob(repository,{idSuffix:id,title:id,company:'c',priority:'A',skillsMatchScore:88,hireabilityScore:88,jobQualityScore:88,ukraineEligible:'eligible'});
    const j=await seed('First');await seed('Second');
    for(const state of ['hide','good','save']) {assert.match((await cb('fb:'+state+':'+j)).action,/^fb_/);await cb('fb:'+state+':'+j);assert.match(String(calls.at(-1)!.body.text),/Уже сохранено/);}
    assert.equal((await cb('nav:saved:0')).action,'nav_saved'); assert.match(String(calls.at(-1)!.body.text),/Сохранённая #1/);
    for(const offset of [0,1]){await cb('nav:recent:'+offset);assert.match(String(calls.at(-1)!.body.text),new RegExp('Вакансия #'+(offset+1)));}
    for(const a of ['fb:not:','fb:back:']) {await cb(a+j+':saved:2');assert.equal(calls.at(-1)!.method,'editMessageReplyMarkup');}
    await cb('fb:reason:'+j+':salary');await cb('fb:reason:'+j+':salary');assert.match(String(calls.at(-1)!.body.text),/Уже сохранено/);
    assert.equal((await cb('v:open:'+j)).action,'open_vacancy_card');assert.equal(calls.at(-1)!.method,'editMessageText');
    client.editMessageText=async()=>{throw Error('message expired');};
    for(const data of ['v:flt:saved','v:page:all:2','v:open:'+j+':saved:bad']){
      await cb(data);assert.equal(calls.at(-1)!.method,'sendMessage');
    }
    assert.equal((await cb('v:open:'+j,101,true)).action,'open_vacancy_card');
    await cb('draft:'+j);await cb('draft:'+j,101,true);assert.equal((await repository.getAnalyzedJobViewById(j))?.coverLetterDraft?.length!>0,true);
  });
  it('handles missing Telegram credentials, network recovery and original transport error shapes',async()=>{
    const nil=new TelegramClient({botToken:' '});
    await assert.rejects(nil.sendMessage(1,'x'),/not configured/);
    let n=0;const retried=new TelegramClient({botToken:'x',maxRetries:1,fetchFn:async()=>{if(!n++)throw 'no network';return Response.json({ok:true,result:true});}});
    assert.equal(await retried.setMyCommands([]),true);assert.equal(n,2);
    for(const failure of [Error('timeout'),'dns']) {
      const t=new TelegramClient({botToken:'x',maxRetries:0,fetchFn:async()=>{throw failure;}});
      await assert.rejects(t.answerCallbackQuery('callback'),/timeout|dns/);
    }
    const malformed=new TelegramClient({botToken:'x',maxRetries:0,fetchFn:async()=>new Response('no json',{status:503})});
    await assert.rejects(malformed.editMessageText(1,2,'x'),/HTTP 503/);
    await assert.rejects(malformed.editMessageReplyMarkup(1,2,undefined),/HTTP 503/);
    const text='<b>test</b><span>abc</span><i>'+('1234567890'.repeat(80))+'</i>';
    const split=splitTelegramMessage(text,256);assert.ok(split.length>2);assert.ok(split[1]?.startsWith('<i>'));
  });
});

it('renders sparse and legacy vacancy cards honestly, including alternative salary and unknown display values',async()=>{
  const db=new InMemoryD1Database();const repo=new D1JobRepository(db);
  const id=await seedAnalyzedJob(repo,{idSuffix:'edge',title:'Edge',company:'Acme',priority:'A',skillsMatchScore:90,jobQualityScore:88,hireabilityScore:93,ukraineEligible:'eligible'});
  const view=(await repo.getAnalyzedJobViewById(id))!;
  view.contacts.publicContactLinks=['https://example.test/contact'];const a=view.analysis;
  a.requiredTechnologies=[];a.whyMatches=[];a.whyHireable=[];a.unknownsAndCaveats=[];a.workLifeBalanceEvidence.unknownAreas=[];a.jobQualityEvidence.unknownAreas=[];
  a.hireabilityExplanation='';a.salaryEstimated=true;a.salaryCurrency=null;a.salaryMin=null;a.salaryMax=null;
  a.criticalSkillGaps=[{severity:'quick_to_learn',skill:'CSS',note:''}];
  assert.match(formatVacancyCardHtml(view),/Зарплата:<\/b> Не указана/);assert.match(formatVacancyCardHtml(view),/Нет данных/);
  a.salaryEstimationNote='<estimate>';assert.match(formatVacancyCardHtml(view),/&lt;estimate&gt;/);
  a.salaryMax=100;a.salaryPeriod='unknown';a.salaryGrossOrNet='net';assert.match(formatVacancyCardHtml(view),/100.*на руки.*ОЦЕНКА/);
  Object.assign(a,{salaryMin:10,salaryMax:null,salaryPeriod:'per-shift',salaryConfidence:'legacy-confidence',salaryGrossOrNet:'legacy-tax',
    workFormat:'legacy-format',ukraineEligible:'legacy-region',overallRecommendation:'legacy-recommendation'});
  Object.assign(a.criticalSkillGaps[0]!,{severity:'legacy-gap'});
  const str=formatVacancyCardHtml(view);for(const term of ['per-shift','legacy-confidence','legacy-tax','legacy-format','legacy-region','legacy-recommendation','legacy-gap','https://example.test/contact'])assert.ok(str.includes(term),term);
  await repo.acquireRunLock('fixture');await repo.recordSourceRunFailure('dou-rss','network');
  assert.match(formatStatusHtml(await repo.getSystemStatus()),/ВНИМАНИЕ\(1\)/);
  assert.match(formatVacancyListHtml([],0,1,1,'legacy' as never),/Вакансии/);
  const run=(await repo.getLastTaskRun())!;
  for(const [status,err,count,expected] of [['partial','провайдер',7,'Предупреждение:'],['partial','квота',0,'Предупреждение:'],['partial','приостановлен',2,'Предупреждение:'],
    ['partial','feed error',2,'Ошибки:'],['failed','network',1,'Ошибки:'],['legacy','warning',0,'Предупреждение:']] as const){
    const sample={...run,status:status as typeof run.status,errorSummary:err,errorsCount:count};
    for(const render of [formatSearchSummaryHtml,formatLastRunHtml])assert.ok(render(sample).includes(expected));
  }
});
it('does not lose the owner alert when an optional recipient copy fails',async()=>{
  const db=new InMemoryD1Database();const repo=new D1JobRepository(db);
  const seed=(id:string)=>seedAnalyzedJob(repo,{idSuffix:id,title:'Dev '+id,company:'A',priority:'A',skillsMatchScore:99,hireabilityScore:95,jobQualityScore:91,ukraineEligible:'eligible'});
  const client=new TelegramClient({botToken:'test',maxRetries:0,fetchFn:async()=>{throw Error('unexpected real send');}});
  const seen:string[]=[];client.sendMessage=async(id)=>{seen.push(String(id));if(id==='copy')throw 'copy blocked';return [];};
  await seed('a');const r=await sendPendingInstantAlerts(repo,client,'user',{userId:'test',adminCopyChatId:'copy'});assert.equal(r.sent,1);assert.deepEqual(seen,['user','copy']);
  await seed('b');client.sendMessage=async()=>{throw 'network';};
  const bad=await sendPendingInstantAlerts(repo,client,'user',{adminCopyChatId:'user'});assert.equal(bad.errors[0]?.message,'network');
  client.sendMessage=async()=>[];assert.equal((await sendDailyDigestIfDue(repo,client,'user',{force:true})).sent,true);
});

it('splits before a tag when the nominal cut falls inside its name; indicates the selected filter',async()=>{
  const prefix='x'.repeat(190);const chunks=splitTelegramMessage(prefix+'<strong>bold</strong>'+'y'.repeat(250),256);
  assert.equal(chunks[0],prefix);assert.ok(chunks[1]?.startsWith('<strong>'));
  const {buildVacancyListKeyboard}=await import('../src/providers/telegram/telegramKeyboards.js');
  for(const filter of ['new','worth_applying'] as const){
    const keys=buildVacancyListKeyboard([],1,1,filter).inline_keyboard.flat();assert.ok(keys.find(k=>k.callback_data==='v:flt:'+filter)?.text.startsWith('•'));
  }
});

it('represents local midnight as 00:00 on both UTC offsets',()=>{
  assert.deepEqual(getKyivDateAndTime(new Date('2026-12-01T22:00:00Z')),{dateKey:'2026-12-02',timeKey:'00:00'});
  assert.deepEqual(getKyivDateAndTime(new Date('2026-06-01T21:00:00Z')),{dateKey:'2026-06-02',timeKey:'00:00'});
});
