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
          'Unauthorized'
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
          '<b>AI Job Hunter</b> is active.',
          'You will receive strong-match instant alerts and a daily digest at 09:00 Europe/Kyiv.',
          '',
          'Use /help to see all commands.'
        ].join('\n'),
        { replyMarkup: mainKeyboard }
      );
      return { handled: true, authorized: true, action: 'command_start' };
    }

    if (command === '/help') {
      await this.telegramClient.sendMessage(
        chatId,
        [
          '<b>Available Commands:</b>',
          '/recent — Browse latest analyzed jobs',
          '/saved — Browse saved jobs',
          '/stats — Search & analysis statistics',
          '/status — Sources, AI queue & last run health',
          '/run_now — Trigger GitHub Actions collector now',
          '/help — Show this message'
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
        ? `\n\n<b>Last GitHub Dispatch:</b>\n<code>${escapeTelegramHtml(lastDispatch)}</code>`
        : '';
      await this.telegramClient.sendMessage(chatId, `${formatStatusHtml(status)}${dispatchNote}`, {
        replyMarkup: mainKeyboard
      });
      return { handled: true, authorized: true, action: 'command_status' };
    }

    if (command === '/run_now') {
      if (!this.onManualDispatchRequest) {
        await this.telegramClient.sendMessage(chatId, 'Manual dispatch is not enabled.', {
          replyMarkup: mainKeyboard
        });
        return { handled: true, authorized: true, action: 'command_run_now_disabled' };
      }
      const dispatchResult = await this.onManualDispatchRequest();
      const messageText = dispatchResult.triggered
        ? `GitHub workflow dispatch succeeded (HTTP ${dispatchResult.httpStatus ?? 204}).`
        : `GitHub workflow dispatch failed: ${escapeTelegramHtml(dispatchResult.reason ?? 'Unknown error')}`;
      await this.telegramClient.sendMessage(chatId, messageText, {
        replyMarkup: mainKeyboard
      });
      return { handled: true, authorized: true, action: 'command_run_now' };
    }

    await this.telegramClient.sendMessage(
      chatId,
      'Unknown command. Use /help to view available commands.',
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
        mode === 'recent' ? 'No analyzed vacancies found yet.' : 'No saved vacancies yet.',
        { replyMarkup: buildMainReplyKeyboard() }
      );
      return;
    }

    const hasPrev = offset > 0;
    const hasNext = items.length > 1;
    const label = mode === 'recent' ? `Recent #${offset + 1}` : `Saved #${offset + 1}`;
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
        await this.telegramClient.answerCallbackQuery(query.id, 'Vacancy not found');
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

      await this.telegramClient.answerCallbackQuery(query.id, 'Draft generated');
      if (chatId !== undefined) {
        await this.telegramClient.sendMessage(
          chatId,
          `<b>Cover Letter Draft (${escapeTelegramHtml(view.title)} @ ${escapeTelegramHtml(view.company)}):</b>\n\n${escapeTelegramHtml(draft)}`
        );
      }
      return { handled: true, authorized: true, action: 'draft_generated' };
    }

    if (data.startsWith('fb:not:')) {
      const jobId = data.slice('fb:not:'.length);
      await this.telegramClient.answerCallbackQuery(query.id, 'Select a reason');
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
        await this.telegramClient.answerCallbackQuery(query.id, 'Invalid reason');
        return { handled: true, authorized: true, action: 'fb_invalid_reason' };
      }

      const result = await this.repository.recordFeedbackIdempotent({
        jobId,
        action: 'not_suitable',
        rejectionReason: reasonRaw as RejectionReason
      });

      const ackText = result.created
        ? `Saved feedback: ${reasonRaw}`
        : `Already recorded: ${reasonRaw}`;
      await this.telegramClient.answerCallbackQuery(query.id, ackText);
      return { handled: true, authorized: true, action: 'fb_reason_recorded' };
    }

    if (data.startsWith('fb:good:') || data.startsWith('fb:save:') || data.startsWith('fb:hide:')) {
      const parts = data.split(':');
      const code = parts[1];
      const jobId = parts[2];
      if (!jobId) {
        await this.telegramClient.answerCallbackQuery(query.id, 'Invalid action');
        return { handled: true, authorized: true, action: 'fb_invalid' };
      }

      const actionMap = {
        good: 'good_job',
        save: 'save',
        hide: 'hide_similar'
      } as const;

      const action = actionMap[code as keyof typeof actionMap];
      if (!action) {
        await this.telegramClient.answerCallbackQuery(query.id, 'Unknown action');
        return { handled: true, authorized: true, action: 'fb_unknown' };
      }

      const result = await this.repository.recordFeedbackIdempotent({
        jobId,
        action,
        rejectionReason: null
      });

      const ackText = result.created ? `Recorded: ${action}` : `Already recorded: ${action}`;
      await this.telegramClient.answerCallbackQuery(query.id, ackText);
      return { handled: true, authorized: true, action: `fb_${action}` };
    }

    await this.telegramClient.answerCallbackQuery(query.id);
    return { handled: false, authorized: true, action: 'callback_unknown' };
  }
}
