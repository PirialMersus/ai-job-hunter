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
      { text: '👍 Подходит', callback_data: `fb:good:${jobId}` },
      { text: '👎 Не подходит', callback_data: `fb:not:${jobId}` }
    ],
    [
      { text: '⭐ В избранное', callback_data: `fb:save:${jobId}` },
      { text: '🚫 Скрыть похожие', callback_data: `fb:hide:${jobId}` }
    ],
    [
      { text: '✉️ Черновик письма', callback_data: `draft:${jobId}` },
      { text: '🔗 Открыть вакансию', url: originalUrl }
    ]
  ];

  if (navigation && (navigation.hasPrev || navigation.hasNext)) {
    const navRow = [];
    if (navigation.hasPrev) {
      navRow.push({
        text: '⬅️ Назад',
        callback_data: `nav:${navigation.command}:${Math.max(0, navigation.offset - 1)}`
      });
    }
    if (navigation.hasNext) {
      navRow.push({
        text: 'Вперёд ➡️',
        callback_data: `nav:${navigation.command}:${navigation.offset + 1}`
      });
    }
    rows.push(navRow);
  }

  return { inline_keyboard: rows };
}

export function buildRejectionReasonsKeyboard(jobId: string): InlineKeyboardMarkup {
  const reasons: Array<{ label: string; code: RejectionReason }> = [
    { label: 'Низкая зарплата', code: 'salary' },
    { label: 'Не те технологии', code: 'technologies' },
    { label: 'Не мой уровень', code: 'seniority' },
    { label: 'Требования к английскому', code: 'english' },
    { label: 'Ограничения по локации', code: 'location_restrictions' },
    { label: 'Плохие условия', code: 'poor_conditions' },
    { label: 'График работы', code: 'work_schedule' },
    { label: 'Другое', code: 'other' }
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

  rows.push([{ text: '⬅️ Назад', callback_data: `fb:back:${jobId}` }]);
  return { inline_keyboard: rows };
}
