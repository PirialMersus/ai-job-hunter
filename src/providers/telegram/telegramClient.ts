import { withRequestDeadline } from '../../utils/request.js';
import type { FetchFunction } from '../sources/httpFetchHelper.js';

const RETRY = Symbol('retry');

export interface InlineKeyboardButton {
  text: string;
  callback_data?: string;
  url?: string;
}

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

export interface ReplyKeyboardButton {
  text: string;
}

export interface ReplyKeyboardMarkup {
  keyboard: ReplyKeyboardButton[][];
  resize_keyboard?: boolean;
  is_persistent?: boolean;
}

export interface TelegramReplyMarkup {
  inline_keyboard?: InlineKeyboardButton[][];
  keyboard?: ReplyKeyboardButton[][];
  resize_keyboard?: boolean;
  is_persistent?: boolean;
}

export interface BotCommand {
  command: string;
  description: string;
}

export interface TelegramSendMessageResult {
  messageId: number;
}

export class TelegramApiError extends Error {
  readonly statusCode: number;
  readonly retryAfterSeconds: number | null;

  constructor(message: string, statusCode: number, retryAfterSeconds: number | null = null) {
    super(message);
    this.name = 'TelegramApiError';
    this.statusCode = statusCode;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface TelegramClientConfig {
  botToken: string;
  fetchFn?: FetchFunction;
  timeoutMs?: number;
  maxRetries?: number;
  sleepFn?: (ms: number) => Promise<void>;
}

const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function updateOpenHtmlTagStack(chunk: string, initialStack: string[]): string[] {
  const stack = [...initialStack];
  const tagMatches = chunk.matchAll(/<\/?([a-zA-Z0-9]+)(?:\s[^>]*)?>/g);

  for (const match of tagMatches) {
    const fullTag = match[0];
    const tagName = match[1]!.toLowerCase();
    if (!['b', 'strong', 'i', 'em', 'u', 's', 'code', 'pre', 'a'].includes(tagName)) {
      continue;
    }

    if (fullTag.startsWith('</')) {
      const lastIndex = stack.lastIndexOf(tagName);
      if (lastIndex !== -1) {
        stack.splice(lastIndex, 1);
      }
    } else if (!fullTag.endsWith('/>')) {
      stack.push(tagName);
    }
  }

  return stack;
}

function findSafeHtmlSplitIndex(text: string, maxLength: number): number {
  let splitIndex = text.lastIndexOf('\n', maxLength);
  if (splitIndex < Math.floor(maxLength * 0.4)) {
    splitIndex = text.lastIndexOf(' ', maxLength);
  }
  if (splitIndex <= 0) {
    splitIndex = maxLength;
  }

  const lastOpenBracket = text.lastIndexOf('<', splitIndex);
  const lastCloseBracket = text.lastIndexOf('>', splitIndex);
  if (lastOpenBracket > lastCloseBracket && lastOpenBracket > 0) {
    splitIndex = lastOpenBracket;
  }

  return splitIndex;
}

export function splitTelegramMessage(text: string, maxLength = TELEGRAM_MAX_MESSAGE_LENGTH): string[] {
  const normalized = text.trim();
  if (normalized.length <= maxLength) {
    return [normalized];
  }

  const chunks: string[] = [];
  let remaining = normalized;
  let openTagsStack: string[] = [];

  while (remaining.length > maxLength) {
    const reopenPrefix = openTagsStack.map((tag) => `<${tag}>`).join('');
    const effectiveLimit = Math.max(100, maxLength - reopenPrefix.length - 64);
    const splitIndex = findSafeHtmlSplitIndex(remaining, effectiveLimit);
    const rawSlice = remaining.slice(0, splitIndex).trimEnd();
    const withPrefix = `${reopenPrefix}${rawSlice}`;
    openTagsStack = updateOpenHtmlTagStack(rawSlice, openTagsStack);
    const closingSuffix = [...openTagsStack].reverse().map((tag) => `</${tag}>`).join('');
    chunks.push(`${withPrefix}${closingSuffix}`);
    remaining = remaining.slice(splitIndex).trimStart();
  }

  if (remaining.length > 0) {
    const reopenPrefix = openTagsStack.map((tag) => `<${tag}>`).join('');
    chunks.push(`${reopenPrefix}${remaining}`);
  }

  return chunks;
}

export class TelegramClient {
  private readonly botToken: string;
  private readonly fetchFn: FetchFunction;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(config: TelegramClientConfig) {
    this.botToken = config.botToken.trim();
    this.fetchFn = config.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.timeoutMs = config.timeoutMs ?? 15000;
    this.maxRetries = Math.max(0, config.maxRetries ?? 2);
    this.sleepFn = config.sleepFn ?? defaultSleep;
  }

  private async callMethod<T>(methodName: string, body: Record<string, unknown>): Promise<T> {
    if (!this.botToken) {
      throw new Error('Telegram bot token is not configured');
    }

    const url = `https://api.telegram.org/bot${this.botToken}/${methodName}`;
    const totalAttempts = 1 + this.maxRetries;

    for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
      const result = await withRequestDeadline<T | typeof RETRY>(this.timeoutMs, async signal => {
        try {
          const invokeFetch = this.fetchFn;
          const response = await invokeFetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: signal
          });

          const payload = (await response.json().catch(() => null)) as {
            ok?: boolean;
            description?: string;
            parameters?: { retry_after?: number };
            result?: T;
          } | null;

          if (response.ok && payload?.ok && payload.result !== undefined) {
            return payload.result;
          }

          const retryAfter = payload?.parameters?.retry_after ?? null;
          const description = payload?.description ?? `HTTP ${response.status}`;
          const isRetryable = response.status === 429 || response.status >= 500;

          if (isRetryable && attempt < totalAttempts) {
            const waitMs = retryAfter !== null ? retryAfter * 1000 : 500 * attempt;
            await this.sleepFn(waitMs);
            return RETRY;
          }

          throw new TelegramApiError(
            `Telegram ${methodName} failed: ${description}`,
            response.status,
            retryAfter
          );
        } catch (error) {
          if (error instanceof TelegramApiError) {
            throw error;
          }
          if (attempt < totalAttempts) {
            await this.sleepFn(500 * attempt);
            return RETRY;
          }
          const message = error instanceof Error ? error.message : String(error);
          throw new TelegramApiError(`Telegram ${methodName} error: ${message}`, 0, null);
        }
      });
      if (result !== RETRY) return result;
    }

    throw new TelegramApiError(`Telegram ${methodName} exhausted retries`, 0, null);
  }

  async sendMessage(
    chatId: string | number,
    text: string,
    options: {
      parseMode?: 'HTML';
      disableWebPagePreview?: boolean;
      replyMarkup?: TelegramReplyMarkup;
    } = {}
  ): Promise<TelegramSendMessageResult[]> {
    const chunks = splitTelegramMessage(text);
    const results: TelegramSendMessageResult[] = [];

    for (let index = 0; index < chunks.length; index += 1) {
      const isLastChunk = index === chunks.length - 1;
      const response = await this.callMethod<{ message_id: number }>('sendMessage', {
        chat_id: chatId,
        text: chunks[index],
        parse_mode: options.parseMode ?? 'HTML',
        disable_web_page_preview: options.disableWebPagePreview ?? true,
        ...(isLastChunk && options.replyMarkup ? { reply_markup: options.replyMarkup } : {})
      });
      results.push({ messageId: response.message_id });
    }

    return results;
  }

  async editMessageText(
    chatId: string | number,
    messageId: number,
    text: string,
    options: {
      parseMode?: 'HTML' | 'MarkdownV2';
      replyMarkup?: InlineKeyboardMarkup;
      disableWebPagePreview?: boolean;
    } = {}
  ): Promise<void> {
    await this.callMethod('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: options.parseMode ?? 'HTML',
      reply_markup: options.replyMarkup ?? { inline_keyboard: [] },
      disable_web_page_preview: options.disableWebPagePreview ?? true
    });
  }

  async editMessageReplyMarkup(
    chatId: string | number,
    messageId: number,
    replyMarkup?: InlineKeyboardMarkup
  ): Promise<void> {
    await this.callMethod('editMessageReplyMarkup', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: replyMarkup ?? { inline_keyboard: [] }
    });
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    await this.callMethod('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      ...(text ? { text } : {})
    });
  }

  async setMyCommands(commands: readonly BotCommand[]): Promise<boolean> {
    const result = await this.callMethod<boolean>('setMyCommands', { commands });
    return Boolean(result);
  }
}
