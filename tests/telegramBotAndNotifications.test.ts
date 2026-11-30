import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseAndValidateAiAnalysis } from '../src/core/aiAnalysisValidator.js';
import { generateCoverLetterDraft } from '../src/core/coverLetterGenerator.js';
import { collectJobsFromSources } from '../src/core/jobCollector.js';
import { CORE_CANDIDATE_PROFILE } from '../src/domain/candidateProfile.js';
import type { JobSourceAdapter } from '../src/domain/interfaces.js';
import type { RawDiscoveredJob } from '../src/domain/types.js';
import { DEFAULT_BOT_COMMANDS, TelegramBotHandler } from '../src/providers/telegram/telegramBotHandler.js';
import {
  splitTelegramMessage,
  TelegramApiError,
  TelegramClient
} from '../src/providers/telegram/telegramClient.js';
import {
  formatDailyDigestHtml,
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
  }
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
      overallRecommendation: 'strong_match',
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
    assert.equal(DEFAULT_BOT_COMMANDS.length, 8);
    assert.deepEqual(DEFAULT_BOT_COMMANDS, [
      { command: 'start', description: 'Запустить бота' },
      { command: 'help', description: 'Помощь' },
      { command: 'jobs', description: 'Вакансии' },
      { command: 'favorites', description: 'Избранное' },
      { command: 'search', description: 'Запустить поиск' },
      { command: 'last', description: 'Последний поиск' },
      { command: 'stats', description: 'Статистика' },
      { command: 'status', description: 'Состояние системы' }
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
