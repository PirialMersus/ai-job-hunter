import { CORE_CANDIDATE_PROFILE } from '../../domain/candidateProfile.js';
import type { RejectionReason } from '../../domain/types.js';
import {
  generateCoverLetterDraft,
  type CoverLetterAiCompleter
} from '../../core/coverLetterGenerator.js';
import type { D1JobRepository } from '../../worker/d1Repository.js';
import type { TelegramClient } from './telegramClient.js';
import {
  escapeTelegramHtml,
  formatStatsHtml,
  formatStatusHtml,
  formatVacancyCardHtml
} from './telegramFormatter.js';
import {
  buildMainReplyKeyboard,
  buildRejectionReasonsKeyboard,
  buildVacancyActionKeyboard,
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
  [REPLY_BUTTON_LABELS.RUN_NOW]: '/run_now',
  [REPLY_BUTTON_LABELS.HELP]: '/help'
};

export class TelegramBotHandler {
  private readonly allowedUserId: string;
  private readonly repository: D1JobRepository;
  private readonly telegramClient: TelegramClient;
  private readonly coverLetterAiCompleter: CoverLetterAiCompleter | undefined;
  private readonly onManualDispatchRequest:
    | (() => Promise<{ triggered: boolean; httpStatus?: number; reason?: string }>)
    | undefined;

  constructor(config: TelegramBotHandlerConfig) {
    this.allowedUserId = String(config.allowedUserId).trim();
    this.repository = config.repository;
    this.telegramClient = config.telegramClient;
    this.coverLetterAiCompleter = config.coverLetterAiCompleter;
    this.onManualDispatchRequest = config.onManualDispatchRequest;
  }

  private isAuthorizedUser(userId: number | undefined): boolean {
    if (userId === undefined || this.allowedUserId.length === 0) {
      return false;
    }
    return String(userId) === this.allowedUserId;
  }

  async handleUpdate(update: TelegramUpdate): Promise<BotHandleResult> {
    if (update.message) {
      const senderId = update.message.from?.id;
      const chatId = update.message.chat.id;

      if (!this.isAuthorizedUser(senderId)) {
        return { handled: true, authorized: false, action: 'rejected_unauthorized_message' };
      }

      const rawText = (update.message.text ?? '').trim();
      const command =
        REPLY_BUTTON_TO_COMMAND[rawText] ?? (rawText.split(/\s+/)[0]?.toLowerCase() ?? '');
      return await this.handleCommand(chatId, command);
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

      return await this.handleCallbackQuery(update.callback_query);
    }

    return { handled: false, authorized: true, action: 'ignored_empty_update' };
  }

  private async handleCommand(chatId: number, command: string): Promise<BotHandleResult> {
    const mainKeyboard = buildMainReplyKeyboard();

    if (command === '/start') {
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
          '/recent — Просмотр последних вакансий',
          '/saved — Сохранённые вакансии',
          '/stats — Статистика поиска и анализа',
          '/status — Источники, очередь AI и состояние',
          '/run_now — Запустить сбор вакансий вручную',
          '/help — Показать это сообщение'
        ].join('\n'),
        { replyMarkup: mainKeyboard }
      );
      return { handled: true, authorized: true, action: 'command_help' };
    }

    if (command === '/recent') {
      await this.sendPaginatedVacancy(chatId, 'recent', 0);
      return { handled: true, authorized: true, action: 'command_recent' };
    }

    if (command === '/saved') {
      await this.sendPaginatedVacancy(chatId, 'saved', 0);
      return { handled: true, authorized: true, action: 'command_saved' };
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

    if (command === '/run_now') {
      if (!this.onManualDispatchRequest) {
        await this.telegramClient.sendMessage(chatId, 'Ручной запуск не подключён.', {
          replyMarkup: mainKeyboard
        });
        return { handled: true, authorized: true, action: 'command_run_now_disabled' };
      }
      const dispatchResult = await this.onManualDispatchRequest();
      const messageText = dispatchResult.triggered
        ? `✅ GitHub workflow запущен (HTTP ${dispatchResult.httpStatus ?? 204}).`
        : `❌ Ошибка запуска GitHub workflow: ${escapeTelegramHtml(dispatchResult.reason ?? 'Неизвестная ошибка')}`;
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
    query: NonNullable<TelegramUpdate['callback_query']>
  ): Promise<BotHandleResult> {
    const data = query.data ?? '';
    const chatId = query.message?.chat.id;
    const messageId = query.message?.message_id;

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
      const jobId = data.slice('fb:not:'.length);
      await this.telegramClient.answerCallbackQuery(query.id, 'Выберите причину');
      if (chatId !== undefined && messageId !== undefined) {
        await this.telegramClient.editMessageReplyMarkup(
          chatId,
          messageId,
          buildRejectionReasonsKeyboard(jobId)
        );
      }
      return { handled: true, authorized: true, action: 'fb_choose_reason' };
    }

    if (data.startsWith('fb:back:')) {
      const jobId = data.slice('fb:back:'.length);
      const view = await this.repository.getAnalyzedJobViewById(jobId);
      await this.telegramClient.answerCallbackQuery(query.id);
      if (chatId !== undefined && messageId !== undefined && view) {
        await this.telegramClient.editMessageReplyMarkup(
          chatId,
          messageId,
          buildVacancyActionKeyboard(jobId, view.originalUrl)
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
