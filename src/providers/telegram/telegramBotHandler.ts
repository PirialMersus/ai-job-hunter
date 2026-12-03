import { CORE_CANDIDATE_PROFILE } from '../../domain/candidateProfile.js';
import type { RejectionReason, VacancyFilter } from '../../domain/types.js';
import {
  generateCoverLetterDraft,
  type CoverLetterAiCompleter
} from '../../core/coverLetterGenerator.js';
import type { D1JobRepository } from '../../worker/d1Repository.js';
import type { BotCommand, TelegramClient } from './telegramClient.js';
import {
  escapeTelegramHtml,
  formatLastRunHtml,
  formatStatsHtml,
  formatStatusHtml,
  formatVacancyCardHtml,
  formatVacancyListHtml
} from './telegramFormatter.js';
import {
  buildMainReplyKeyboard,
  buildRejectionReasonsKeyboard,
  buildVacancyActionKeyboard,
  buildVacancyListKeyboard,
  REPLY_BUTTON_LABELS
} from './telegramKeyboards.js';

export interface TelegramUpdate {
  update_id?: number;
  message?: {
    message_id: number;
    from?: { id: number };
    chat: { id: number };
    text?: string;
  };
  callback_query?: {
    id: string;
    from: { id: number };
    message?: {
      message_id: number;
      chat: { id: number };
    };
    data?: string;
  };
}

export interface TelegramBotHandlerConfig {
  allowedUserId: string;
  userChatIds?: Readonly<Record<string, string>>;
  notifyAdminOnVisitor?: boolean;
  repository: D1JobRepository;
  telegramClient: TelegramClient;
  coverLetterAiCompleter?: CoverLetterAiCompleter;
  onManualDispatchRequest?: () => Promise<{
    triggered: boolean;
    httpStatus?: number;
    reason?: string;
  }>;
}

export interface BotHandleResult {
  handled: boolean;
  authorized: boolean;
  action: string;
}

const VALID_REJECTION_REASONS: readonly RejectionReason[] = [
  'salary',
  'technologies',
  'seniority',
  'english',
  'location_restrictions',
  'work_schedule',
  'poor_conditions',
  'other'
];

const REPLY_BUTTON_TO_COMMAND: Readonly<Record<string, string>> = {
  [REPLY_BUTTON_LABELS.RECENT]: '/recent',
  [REPLY_BUTTON_LABELS.SAVED]: '/saved',
  [REPLY_BUTTON_LABELS.STATS]: '/stats',
  [REPLY_BUTTON_LABELS.STATUS]: '/status',
  [REPLY_BUTTON_LABELS.LAST_RUN]: '/last_run',
  [REPLY_BUTTON_LABELS.RUN_NOW]: '/run_now',
  [REPLY_BUTTON_LABELS.HELP]: '/help'
};

export const DEFAULT_BOT_COMMANDS: readonly BotCommand[] = [
  { command: 'start', description: 'Запустить бота' },
  { command: 'help', description: 'Помощь' },
  { command: 'jobs', description: 'Вакансии' },
  { command: 'favorites', description: 'Избранное' },
  { command: 'search', description: 'Запустить поиск' },
  { command: 'last', description: 'Последний поиск' },
  { command: 'stats', description: 'Статистика' },
  { command: 'status', description: 'Состояние системы' },
  { command: 'switch', description: 'Переключить профиль (админ)' }
];

export class TelegramBotHandler {
  private readonly allowedUserId: string;
  private readonly userIdByChatId: Map<string, string>;
  private readonly notifyAdminOnVisitor: boolean;
  private readonly repository: D1JobRepository;
  private readonly telegramClient: TelegramClient;
  private readonly coverLetterAiCompleter: CoverLetterAiCompleter | undefined;
  private readonly onManualDispatchRequest:
    | (() => Promise<{ triggered: boolean; httpStatus?: number; reason?: string }>)
    | undefined;

  constructor(config: TelegramBotHandlerConfig) {
    this.allowedUserId = String(config.allowedUserId).trim();
    this.notifyAdminOnVisitor = config.notifyAdminOnVisitor ?? false;
    this.userIdByChatId = new Map<string, string>();
    if (this.allowedUserId.length > 0 && this.allowedUserId !== '0') {
      this.userIdByChatId.set(this.allowedUserId, 'primary');
    }
    if (config.userChatIds) {
      for (const [userId, chatId] of Object.entries(config.userChatIds)) {
        const normalized = String(chatId).trim();
        if (normalized.length > 0 && normalized !== '0' && normalized !== 'REPLACE_WITH_OLEG_TELEGRAM_ID') {
          this.userIdByChatId.set(normalized, userId);
        }
      }
    }
    this.repository = config.repository;
    this.telegramClient = config.telegramClient;
    this.coverLetterAiCompleter = config.coverLetterAiCompleter;
    this.onManualDispatchRequest = config.onManualDispatchRequest;
  }

  private resolveAuthorizedUserId(telegramUserId: number | undefined): string | null {
    if (telegramUserId === undefined) {
      return null;
    }
    return this.userIdByChatId.get(String(telegramUserId)) ?? null;
  }

  private async notifyAdminAboutVisitor(
    senderId: number | undefined,
    chatId: number,
    text: string,
    authorized: boolean
  ): Promise<void> {
    if (!this.allowedUserId || this.allowedUserId === '0') {
      return;
    }
    const statusLabel = authorized ? 'Авторизованный пользователь нажал /start' : 'Попытка входа (неавторизованный пользователь)';
    const message = [
      statusLabel,
      `ID: ${senderId ?? 'unknown'}`,
      `Chat ID: ${chatId}`,
      `Текст: ${text || '(пусто)'}`
    ].join('\n');
    await this.telegramClient.sendMessage(this.allowedUserId, message).catch(() => undefined);
  }

  private isAuthorizedUser(userId: number | undefined): boolean {
    return this.resolveAuthorizedUserId(userId) !== null;
  }

  async handleUpdate(update: TelegramUpdate): Promise<BotHandleResult> {
    if (update.message) {
      const senderId = update.message.from?.id;
      const chatId = update.message.chat.id;

      const rawText = (update.message.text ?? '').trim();
      const command =
        REPLY_BUTTON_TO_COMMAND[rawText] ?? (rawText.split(/\s+/)[0]?.toLowerCase() ?? '');

      if (!this.isAuthorizedUser(senderId)) {
        if (this.notifyAdminOnVisitor) {
          await this.notifyAdminAboutVisitor(senderId, chatId, rawText, false);
        }
        return { handled: true, authorized: false, action: 'rejected_unauthorized_message' };
      }

      if (this.notifyAdminOnVisitor && command === '/start' && senderId !== undefined && String(senderId) !== this.allowedUserId) {
        await this.notifyAdminAboutVisitor(senderId, chatId, rawText, true);
      }

      let userId = this.resolveAuthorizedUserId(senderId) ?? 'primary';
      if (String(senderId) === this.allowedUserId) {
        const activeAdminProfile = await this.repository.getSetting('admin_active_profile');
        if (activeAdminProfile === 'oleg' || activeAdminProfile === 'primary') {
          userId = activeAdminProfile;
        }
      }
      return await this.handleCommand(chatId, command, userId);
    }

    if (update.callback_query) {
      const senderId = update.callback_query.from.id;
      if (!this.isAuthorizedUser(senderId)) {
        await this.telegramClient.answerCallbackQuery(
          update.callback_query.id,
          'Нет доступа'
        );
        return { handled: true, authorized: false, action: 'rejected_unauthorized_callback' };
      }

      let userId = this.resolveAuthorizedUserId(senderId) ?? 'primary';
      if (String(senderId) === this.allowedUserId) {
        const activeAdminProfile = await this.repository.getSetting('admin_active_profile');
        if (activeAdminProfile === 'oleg' || activeAdminProfile === 'primary') {
          userId = activeAdminProfile;
        }
      }
      return await this.handleCallbackQuery(update.callback_query, userId);
    }

    return { handled: false, authorized: true, action: 'ignored_empty_update' };
  }

  async registerBotCommands(): Promise<boolean> {
    return await this.telegramClient.setMyCommands(DEFAULT_BOT_COMMANDS);
  }

  private async handleCommand(
    chatId: number,
    command: string,
    userId = 'primary'
  ): Promise<BotHandleResult> {
    const mainKeyboard = buildMainReplyKeyboard();

    if (command === '/start') {
      await this.registerBotCommands().catch(() => false);
      await this.telegramClient.sendMessage(
        chatId,
        [
          '<b>🤖 AI Job Hunter</b> активен.',
          'Вы будете получать мгновенные уведомления о подходящих вакансиях и ежедневный дайджест в 09:00 по Киеву.',
          '',
          'Нажмите ❓ Помощь или /help для списка команд.'
        ].join('\n'),
        { replyMarkup: mainKeyboard }
      );
      return { handled: true, authorized: true, action: 'command_start' };
    }

    if (command === '/help') {
      await this.telegramClient.sendMessage(
        chatId,
        [
          '<b>📋 Доступные команды:</b>',
          '/start — Запустить бота',
          '/help — Помощь',
          '/jobs — Вакансии (или /recent)',
          '/favorites — Избранное (или /saved)',
          '/search — Запустить поиск (или /run_now)',
          '/last — Последний поиск (или /last_run)',
          '/stats — Статистика',
          '/status — Состояние системы'
        ].join('\n'),
        { replyMarkup: mainKeyboard }
      );
      return { handled: true, authorized: true, action: 'command_help' };
    }

    if (command === '/switch' && String(chatId) === this.allowedUserId) {
      const current = (await this.repository.getSetting('admin_active_profile')) ?? 'primary';
      const next = current === 'oleg' ? 'primary' : 'oleg';
      await this.repository.setSetting('admin_active_profile', next);
      const label = next === 'oleg' ? 'oleg (Oleg Monastyrny)' : 'primary (Админ)';
      await this.telegramClient.sendMessage(
        chatId,
        `✅ Активный профиль переключён на: <b>${label}</b>`,
        { parseMode: 'HTML', replyMarkup: mainKeyboard }
      );
      return { handled: true, authorized: true, action: 'switch_profile' };
    }

    if (command === '/oleg' && String(chatId) === this.allowedUserId) {
      await this.sendVacanciesListPage(chatId, 'all', 1, 'oleg');
      return { handled: true, authorized: true, action: 'oleg_vacancies' };
    }

    if (command === '/recent' || command === '/jobs') {
      await this.sendVacanciesListPage(chatId, 'all', 1, userId);
      return { handled: true, authorized: true, action: 'command_recent' };
    }

    if (command === '/saved' || command === '/favorites') {
      await this.sendVacanciesListPage(chatId, 'saved', 1, userId);
      return { handled: true, authorized: true, action: 'command_saved' };
    }

    if (command === '/last_run' || command === '/last') {
      const lastRun = await this.repository.getLastTaskRun();
      await this.telegramClient.sendMessage(chatId, formatLastRunHtml(lastRun), {
        replyMarkup: mainKeyboard
      });
      return { handled: true, authorized: true, action: 'command_last_run' };
    }

    if (command === '/stats') {
      const stats = await this.repository.getSystemStats();
      await this.telegramClient.sendMessage(chatId, formatStatsHtml(stats), {
        replyMarkup: mainKeyboard
      });
      return { handled: true, authorized: true, action: 'command_stats' };
    }

    if (command === '/status') {
      const status = await this.repository.getSystemStatus();
      const lastDispatch = await this.repository.getSetting('last_github_dispatch_result');
      const dispatchNote = lastDispatch
        ? `\n\n<b>Последний запуск GitHub:</b>\n<code>${escapeTelegramHtml(lastDispatch)}</code>`
        : '';
      await this.telegramClient.sendMessage(chatId, `${formatStatusHtml(status)}${dispatchNote}`, {
        replyMarkup: mainKeyboard
      });
      return { handled: true, authorized: true, action: 'command_status' };
    }

    if (command === '/run_now' || command === '/search') {
      if (!this.onManualDispatchRequest) {
        await this.telegramClient.sendMessage(chatId, 'Ручной запуск не подключён.', {
          replyMarkup: mainKeyboard
        });
        return { handled: true, authorized: true, action: 'command_run_now_disabled' };
      }
      const dispatchResult = await this.onManualDispatchRequest();
      const messageText = dispatchResult.triggered
        ? [
            '⏳ <b>Запрос на поиск принят GitHub</b> (HTTP 204).',
            '',
            'Поиск и AI-анализ вакансий запущены в фоновом режиме.',
            'После завершения бот автоматически пришлёт итоговый отчёт.',
            'Статус запуска можно проверить кнопкой <b>📊 Последний поиск</b>.'
          ].join('\n')
        : `❌ <b>Ошибка отправки запроса в GitHub:</b> ${escapeTelegramHtml(dispatchResult.reason ?? 'Неизвестная ошибка')}`;
      await this.telegramClient.sendMessage(chatId, messageText, {
        replyMarkup: mainKeyboard
      });
      return { handled: true, authorized: true, action: 'command_run_now' };
    }

    await this.telegramClient.sendMessage(
      chatId,
      'Неизвестная команда. Нажмите ❓ Помощь или /help для списка команд.',
      { replyMarkup: mainKeyboard }
    );
    return { handled: true, authorized: true, action: 'command_unknown' };
  }

  private async sendVacanciesListPage(
    chatId: number,
    filter: VacancyFilter,
    page: number,
    userId = 'primary'
  ): Promise<void> {
    const result = await this.repository.getVacanciesPage(filter, page, 5, userId);
    const html = formatVacancyListHtml(
      result.items,
      result.totalCount,
      result.page,
      result.totalPages,
      result.filter
    );
    const keyboard = buildVacancyListKeyboard(
      result.items,
      result.page,
      result.totalPages,
      result.filter
    );
    await this.telegramClient.sendMessage(chatId, html, { replyMarkup: keyboard });
  }

  private async editOrSendVacanciesListPage(
    chatId: number,
    messageId: number | undefined,
    filter: VacancyFilter,
    page: number,
    userId = 'primary'
  ): Promise<void> {
    const result = await this.repository.getVacanciesPage(filter, page, 5, userId);
    const html = formatVacancyListHtml(
      result.items,
      result.totalCount,
      result.page,
      result.totalPages,
      result.filter
    );
    const keyboard = buildVacancyListKeyboard(
      result.items,
      result.page,
      result.totalPages,
      result.filter
    );

    if (messageId !== undefined) {
      try {
        await this.telegramClient.editMessageText(chatId, messageId, html, {
          replyMarkup: keyboard
        });
        return;
      } catch {
      }
    }

    await this.telegramClient.sendMessage(chatId, html, { replyMarkup: keyboard });
  }

  private async sendPaginatedVacancy(
    chatId: number,
    mode: 'recent' | 'saved',
    offset: number
  ): Promise<void> {
    const items =
      mode === 'recent'
        ? await this.repository.getRecentAnalyzedJobs(2, offset)
        : await this.repository.getSavedJobs(2, offset);

    const current = items[0];
    if (!current) {
      await this.telegramClient.sendMessage(
        chatId,
        mode === 'recent' ? 'Проанализированных вакансий пока нет.' : 'Сохранённых вакансий пока нет.',
        { replyMarkup: buildMainReplyKeyboard() }
      );
      return;
    }

    const hasPrev = offset > 0;
    const hasNext = items.length > 1;
    const label = mode === 'recent' ? `Вакансия #${offset + 1}` : `Сохранённая #${offset + 1}`;
    const html = formatVacancyCardHtml(current, label);
    const keyboard = buildVacancyActionKeyboard(current.jobId, current.originalUrl, {
      command: mode,
      offset,
      hasPrev,
      hasNext
    });

    await this.telegramClient.sendMessage(chatId, html, { replyMarkup: keyboard });
  }

  private async handleCallbackQuery(
    query: NonNullable<TelegramUpdate['callback_query']>,
    userId = 'primary'
  ): Promise<BotHandleResult> {
    const data = query.data ?? '';
    const chatId = query.message?.chat.id;
    const messageId = query.message?.message_id;

    if (data === 'v:noop') {
      await this.telegramClient.answerCallbackQuery(query.id);
      return { handled: true, authorized: true, action: 'v_noop' };
    }

    if (data.startsWith('v:flt:')) {
      const filterRaw = data.slice('v:flt:'.length) as VacancyFilter;
      await this.telegramClient.answerCallbackQuery(query.id);
      if (chatId !== undefined) {
        await this.editOrSendVacanciesListPage(chatId, messageId, filterRaw, 1, userId);
      }
      return { handled: true, authorized: true, action: `filter_${filterRaw}` };
    }

    if (data.startsWith('v:page:')) {
      const [, , filterRaw, pageRaw] = data.split(':');
      const filter = (filterRaw ?? 'all') as VacancyFilter;
      const page = Math.max(1, Number.parseInt(pageRaw ?? '1', 10) || 1);
      await this.telegramClient.answerCallbackQuery(query.id);
      if (chatId !== undefined) {
        await this.editOrSendVacanciesListPage(chatId, messageId, filter, page, userId);
      }
      return { handled: true, authorized: true, action: `page_${filter}_${page}` };
    }

    if (data.startsWith('v:open:')) {
      const [, , jobId, filterRaw, pageRaw] = data.split(':');
      if (!jobId) {
        await this.telegramClient.answerCallbackQuery(query.id, 'Вакансия не найдена');
        return { handled: true, authorized: true, action: 'vacancy_not_found' };
      }
      const filter = (filterRaw ?? 'all') as VacancyFilter;
      const page = Math.max(1, Number.parseInt(pageRaw ?? '1', 10) || 1);
      const view = await this.repository.getAnalyzedJobViewById(jobId);
      if (!view) {
        await this.telegramClient.answerCallbackQuery(query.id, 'Вакансия не найдена');
        return { handled: true, authorized: true, action: 'vacancy_not_found' };
      }

      await this.telegramClient.answerCallbackQuery(query.id);
      const cardHtml = formatVacancyCardHtml(view, '💼 Вакансия');
      const cardKeyboard = buildVacancyActionKeyboard(
        view.jobId,
        view.originalUrl,
        undefined,
        { filter, page }
      );

      if (chatId !== undefined && messageId !== undefined) {
        try {
          await this.telegramClient.editMessageText(chatId, messageId, cardHtml, {
            replyMarkup: cardKeyboard
          });
          return { handled: true, authorized: true, action: 'open_vacancy_card' };
        } catch {
        }
      }

      if (chatId !== undefined) {
        await this.telegramClient.sendMessage(chatId, cardHtml, { replyMarkup: cardKeyboard });
      }
      return { handled: true, authorized: true, action: 'open_vacancy_card' };
    }

    if (data.startsWith('nav:')) {
      const [, modeRaw, offsetRaw] = data.split(':');
      const mode = modeRaw === 'saved' ? 'saved' : 'recent';
      const offset = Math.max(0, Number.parseInt(offsetRaw ?? '0', 10) || 0);
      await this.telegramClient.answerCallbackQuery(query.id);
      if (chatId !== undefined) {
        await this.sendPaginatedVacancy(chatId, mode, offset);
      }
      return { handled: true, authorized: true, action: `nav_${mode}` };
    }

    if (data.startsWith('draft:')) {
      const jobId = data.slice('draft:'.length);
      const view = await this.repository.getAnalyzedJobViewById(jobId);
      if (!view) {
        await this.telegramClient.answerCallbackQuery(query.id, 'Вакансия не найдена');
        return { handled: true, authorized: true, action: 'draft_not_found' };
      }

      const draft =
        view.coverLetterDraft ??
        (await generateCoverLetterDraft(
          view.analysis,
          CORE_CANDIDATE_PROFILE,
          this.coverLetterAiCompleter
        ));

      if (!view.coverLetterDraft) {
        await this.repository.saveCoverLetterDraft(jobId, draft);
      }

      await this.telegramClient.answerCallbackQuery(query.id, 'Черновик создан');
      if (chatId !== undefined) {
        await this.telegramClient.sendMessage(
          chatId,
          `<b>Черновик сопроводительного письма (${escapeTelegramHtml(view.title)} @ ${escapeTelegramHtml(view.company)}):</b>\n\n${escapeTelegramHtml(draft)}`
        );
      }
      return { handled: true, authorized: true, action: 'draft_generated' };
    }

    if (data.startsWith('fb:not:')) {
      const parts = data.split(':');
      const jobId = parts[2];
      const returnFilter = parts[3] as VacancyFilter | undefined;
      const returnPage = parts[4] ? Number.parseInt(parts[4], 10) : undefined;
      const returnToList = returnFilter && returnPage ? { filter: returnFilter, page: returnPage } : undefined;

      await this.telegramClient.answerCallbackQuery(query.id, 'Выберите причину');
      if (chatId !== undefined && messageId !== undefined && jobId) {
        await this.telegramClient.editMessageReplyMarkup(
          chatId,
          messageId,
          buildRejectionReasonsKeyboard(jobId, returnToList)
        );
      }
      return { handled: true, authorized: true, action: 'fb_choose_reason' };
    }

    if (data.startsWith('fb:back:')) {
      const parts = data.split(':');
      const jobId = parts[2];
      const returnFilter = parts[3] as VacancyFilter | undefined;
      const returnPage = parts[4] ? Number.parseInt(parts[4], 10) : undefined;
      const returnToList = returnFilter && returnPage ? { filter: returnFilter, page: returnPage } : undefined;

      const view = jobId ? await this.repository.getAnalyzedJobViewById(jobId) : null;
      await this.telegramClient.answerCallbackQuery(query.id);
      if (chatId !== undefined && messageId !== undefined && view) {
        await this.telegramClient.editMessageReplyMarkup(
          chatId,
          messageId,
          buildVacancyActionKeyboard(view.jobId, view.originalUrl, undefined, returnToList)
        );
      }
      return { handled: true, authorized: true, action: 'fb_back' };
    }

    if (data.startsWith('fb:reason:')) {
      const [, , jobId, reasonRaw] = data.split(':');
      if (!jobId || !reasonRaw || !VALID_REJECTION_REASONS.includes(reasonRaw as RejectionReason)) {
        await this.telegramClient.answerCallbackQuery(query.id, 'Некорректная причина');
        return { handled: true, authorized: true, action: 'fb_invalid_reason' };
      }

      const result = await this.repository.recordFeedbackIdempotent({
        jobId,
        action: 'not_suitable',
        rejectionReason: reasonRaw as RejectionReason
      });

      const REJECTION_REASON_DISPLAY: Readonly<Record<string, string>> = {
        salary: 'Низкая зарплата',
        technologies: 'Не те технологии',
        seniority: 'Не мой уровень',
        english: 'Требования к английскому',
        location_restrictions: 'Ограничения по локации',
        poor_conditions: 'Плохие условия',
        work_schedule: 'График работы',
        other: 'Другое'
      };
      const reasonLabel = REJECTION_REASON_DISPLAY[reasonRaw] ?? reasonRaw;
      const ackText = result.created
        ? `✅ Сохранено: ${reasonLabel}`
        : `Уже сохранено: ${reasonLabel}`;
      await this.telegramClient.answerCallbackQuery(query.id, ackText);
      return { handled: true, authorized: true, action: 'fb_reason_recorded' };
    }

    if (data.startsWith('fb:good:') || data.startsWith('fb:save:') || data.startsWith('fb:hide:')) {
      const parts = data.split(':');
      const code = parts[1];
      const jobId = parts[2];
      if (!jobId) {
        await this.telegramClient.answerCallbackQuery(query.id, 'Некорректное действие');
        return { handled: true, authorized: true, action: 'fb_invalid' };
      }

      const actionMap = {
        good: 'good_job',
        save: 'save',
        hide: 'hide_similar'
      } as const;

      const action = actionMap[code as keyof typeof actionMap];
      if (!action) {
        await this.telegramClient.answerCallbackQuery(query.id, 'Неизвестное действие');
        return { handled: true, authorized: true, action: 'fb_unknown' };
      }

      const result = await this.repository.recordFeedbackIdempotent({
        jobId,
        action,
        rejectionReason: null
      });

      const FEEDBACK_ACTION_DISPLAY: Readonly<Record<string, string>> = {
        good_job: '👍 Подходит',
        save: '⭐ В избранное',
        hide_similar: '🚫 Скрыть похожие'
      };
      const actionLabel = FEEDBACK_ACTION_DISPLAY[action] ?? action;
      const ackText = result.created ? `✅ ${actionLabel}` : `Уже сохранено: ${actionLabel}`;
      await this.telegramClient.answerCallbackQuery(query.id, ackText);
      return { handled: true, authorized: true, action: `fb_${action}` };
    }

    await this.telegramClient.answerCallbackQuery(query.id);
    return { handled: false, authorized: true, action: 'callback_unknown' };
  }
}
