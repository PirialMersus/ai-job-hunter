import type { RejectionReason } from '../../domain/types.js';
import type { InlineKeyboardMarkup, ReplyKeyboardMarkup } from './telegramClient.js';

export const REPLY_BUTTON_LABELS = {
  RECENT: '💼 Вакансии',
  SAVED: '⭐ Избранное',
  STATS: '📊 Статистика',
  STATUS: '🟢 Состояние',
  RUN_NOW: '🔄 Запустить поиск',
  HELP: '❓ Помощь'
} as const;

export function buildMainReplyKeyboard(): ReplyKeyboardMarkup {
  return {
    keyboard: [
      [{ text: REPLY_BUTTON_LABELS.RECENT }, { text: REPLY_BUTTON_LABELS.SAVED }],
      [{ text: REPLY_BUTTON_LABELS.STATS }, { text: REPLY_BUTTON_LABELS.STATUS }],
      [{ text: REPLY_BUTTON_LABELS.RUN_NOW }, { text: REPLY_BUTTON_LABELS.HELP }]
    ],
    resize_keyboard: true,
    is_persistent: true
  };
}

export function buildVacancyActionKeyboard(
  jobId: string,
  originalUrl: string,
  navigation?: { command: 'recent' | 'saved'; offset: number; hasPrev: boolean; hasNext: boolean }
): InlineKeyboardMarkup {
  const rows: InlineKeyboardMarkup['inline_keyboard'] = [
    [
      { text: '👍 Good job', callback_data: `fb:good:${jobId}` },
      { text: '👎 Not suitable', callback_data: `fb:not:${jobId}` }
    ],
    [
      { text: '⭐ Save', callback_data: `fb:save:${jobId}` },
      { text: '🚫 Hide similar', callback_data: `fb:hide:${jobId}` }
    ],
    [
      { text: '✉️ Draft Cover Letter', callback_data: `draft:${jobId}` },
      { text: '🔗 Open Vacancy', url: originalUrl }
    ]
  ];

  if (navigation && (navigation.hasPrev || navigation.hasNext)) {
    const navRow = [];
    if (navigation.hasPrev) {
      navRow.push({
        text: '⬅️ Prev',
        callback_data: `nav:${navigation.command}:${Math.max(0, navigation.offset - 1)}`
      });
    }
    if (navigation.hasNext) {
      navRow.push({
        text: 'Next ➡️',
        callback_data: `nav:${navigation.command}:${navigation.offset + 1}`
      });
    }
    rows.push(navRow);
  }

  return { inline_keyboard: rows };
}

export function buildRejectionReasonsKeyboard(jobId: string): InlineKeyboardMarkup {
  const reasons: Array<{ label: string; code: RejectionReason }> = [
    { label: 'Salary too low', code: 'salary' },
    { label: 'Wrong technologies', code: 'technologies' },
    { label: 'Seniority mismatch', code: 'seniority' },
    { label: 'English requirements', code: 'english' },
    { label: 'Location restrictions', code: 'location_restrictions' },
    { label: 'Bad work conditions', code: 'poor_conditions' },
    { label: 'Work schedule', code: 'work_schedule' },
    { label: 'Other', code: 'other' }
  ];

  const rows: InlineKeyboardMarkup['inline_keyboard'] = [];
  for (let index = 0; index < reasons.length; index += 2) {
    const first = reasons[index]!;
    const second = reasons[index + 1];
    const row = [{ text: first.label, callback_data: `fb:reason:${jobId}:${first.code}` }];
    if (second) {
      row.push({ text: second.label, callback_data: `fb:reason:${jobId}:${second.code}` });
    }
    rows.push(row);
  }

  rows.push([{ text: '⬅️ Back', callback_data: `fb:back:${jobId}` }]);
  return { inline_keyboard: rows };
}
