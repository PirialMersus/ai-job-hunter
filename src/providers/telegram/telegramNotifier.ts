import type { D1JobRepository } from '../../worker/d1Repository.js';
import type { TelegramClient } from './telegramClient.js';
import { formatDailyDigestHtml, formatVacancyCardHtml } from './telegramFormatter.js';
import { buildVacancyActionKeyboard } from './telegramKeyboards.js';

export interface InstantAlertsSummary {
  attempted: number;
  sent: number;
  failed: number;
  errors: Array<{ jobId: string; message: string }>;
}

export interface DailyDigestSummary {
  skippedReason: string | null;
  kyivDate: string;
  jobsIncluded: number;
  sent: boolean;
}

export function getKyivDateAndTime(now: Date = new Date()): {
  dateKey: string;
  timeKey: string;
} {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Kyiv',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });

  const parts = formatter.formatToParts(now);
  const byType: Record<string, string> = {};
  for (const part of parts) {
    byType[part.type] = part.value;
  }

  const hour = byType.hour === '24' ? '00' : (byType.hour ?? '00');
  const dateKey = `${byType.year ?? '1970'}-${byType.month ?? '01'}-${byType.day ?? '01'}`;
  const timeKey = `${hour}:${byType.minute ?? '00'}`;
  return { dateKey, timeKey };
}

export async function sendPendingInstantAlerts(
  repository: D1JobRepository,
  telegramClient: TelegramClient,
  chatId: string | number,
  options: { userId?: string; adminCopyChatId?: string } = {}
): Promise<InstantAlertsSummary> {
  const settings = await repository.getNotificationSettings();
  const candidates = await repository.getPendingInstantAlertJobs(settings);
  const userId = options.userId ?? 'primary';
  const adminCopyChatId = options.adminCopyChatId;

  const summary: InstantAlertsSummary = {
    attempted: candidates.length,
    sent: 0,
    failed: 0,
    errors: []
  };

  for (const view of candidates) {
    try {
      const html = formatVacancyCardHtml(view, '🔥 Подходящая вакансия');
      const keyboard = buildVacancyActionKeyboard(view.jobId, view.originalUrl);
      const sentMessages = await telegramClient.sendMessage(chatId, html, {
        replyMarkup: keyboard
      });

      if (adminCopyChatId && String(adminCopyChatId) !== String(chatId)) {
        await telegramClient
          .sendMessage(adminCopyChatId, `<b>[Копия для админа — ${userId}]</b>\n\n${html}`, {
            replyMarkup: keyboard
          })
          .catch(() => undefined);
      }

      const lastMessageId =
        sentMessages.length > 0 ? String(sentMessages[sentMessages.length - 1]!.messageId) : null;
      await repository.recordNotificationSent(view.jobId, 'instant', lastMessageId);
      summary.sent += 1;
    } catch (error) {
      summary.failed += 1;
      summary.errors.push({
        jobId: view.jobId,
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }

  return summary;
}

export async function sendDailyDigestIfDue(
  repository: D1JobRepository,
  telegramClient: TelegramClient,
  chatId: string | number,
  options: { now?: Date; force?: boolean; userId?: string; adminCopyChatId?: string } = {}
): Promise<DailyDigestSummary> {
  const settings = await repository.getNotificationSettings();
  const { dateKey, timeKey } = getKyivDateAndTime(options.now ?? new Date());

  const lastDigestDate = await repository.getSetting('last_digest_kyiv_date');
  if (!options.force) {
    if (lastDigestDate === dateKey) {
      return {
        skippedReason: 'Digest already sent for today (Europe/Kyiv)',
        kyivDate: dateKey,
        jobsIncluded: 0,
        sent: false
      };
    }

    if (timeKey < settings.digestTimeKyiv) {
      return {
        skippedReason: `Current Kyiv time ${timeKey} is before ${settings.digestTimeKyiv}`,
        kyivDate: dateKey,
        jobsIncluded: 0,
        sent: false
      };
    }
  }

  const digestJobs = await repository.getPendingDailyDigestJobs(settings);
  if (digestJobs.length === 0) {
    return {
      skippedReason: 'No pending jobs for daily digest',
      kyivDate: dateKey,
      jobsIncluded: 0,
      sent: false
    };
  }

  const html = formatDailyDigestHtml(digestJobs, dateKey);
  const sentMessages = await telegramClient.sendMessage(chatId, html);
  const messageId =
    sentMessages.length > 0 ? String(sentMessages[sentMessages.length - 1]!.messageId) : null;

  for (const item of digestJobs) {
    await repository.recordNotificationSent(item.jobId, 'digest', messageId);
  }

  await repository.setSetting('last_digest_kyiv_date', dateKey);

  return {
    skippedReason: null,
    kyivDate: dateKey,
    jobsIncluded: digestJobs.length,
    sent: true
  };
}
