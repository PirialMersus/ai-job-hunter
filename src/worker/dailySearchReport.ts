// src/worker/dailySearchReport.ts
import { TelegramApiError, type TelegramClient } from '../providers/telegram/telegramClient.js';
import { escapeTelegramHtml as escape } from '../providers/telegram/telegramFormatter.js';
import type { D1DatabaseLike } from './d1Repository.js';

const zone = 'Europe/Kyiv';
const dateFormatter = new Intl.DateTimeFormat('sv-SE', {
  timeZone: zone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});
const hourFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: zone,
  hour: '2-digit',
  hourCycle: 'h23'
});
const dbTime = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
function nineKyiv(date: string): number {
  const probe = Date.parse(date + 'T09:00:00Z');
  return probe - (Number(hourFormatter.format(probe)) - 9) * 3_600_000;
}

export function reportWindow(now: number) {
  const date = dateFormatter.format(now);
  const end = nineKyiv(date);
  if (now < end) return null;
  const previous = new Date(Date.parse(date + 'T12:00:00Z') - 86_400_000)
    .toISOString()
    .slice(0, 10);
  return { date, previous, start: dbTime(nineKyiv(previous)), end: dbTime(end) };
}

type Window = NonNullable<ReturnType<typeof reportWindow>>;
const scope =
  "run_type IN ('collector_and_ai','queue_only') AND status != 'running' AND finished_at >= ? AND finished_at < ?";
interface Counts {
  runs: number;
  good: number;
  partial: number;
  failed: number;
  sources: number;
  found: number;
  filtered: number;
  added: number;
  pruned: number;
  unknownPruned: number;
  analyzed: number;
  notifications: number;
  errors: number;
}
export async function buildDailyReport(db: D1DatabaseLike, w: Window): Promise<string> {
  const [c, errors, users] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) runs, TOTAL(status='completed') good, TOTAL(status='partial') partial,
      TOTAL(status='failed') failed, TOTAL(sources_count) sources, TOTAL(jobs_discovered) found,
      TOTAL(jobs_filtered_in) filtered, TOTAL(jobs_queued) added, TOTAL(jobs_pruned) pruned,
      TOTAL(jobs_pruned IS NULL AND sources_count > 0) unknownPruned,
      TOTAL(jobs_analyzed) analyzed, TOTAL(notifications_sent) notifications, TOTAL(errors_count) errors
      FROM task_runs WHERE ${scope}`
      )
      .bind(w.start, w.end)
      .first<Counts>(),
    db
      .prepare(
        `SELECT DISTINCT error_summary msg FROM task_runs
      WHERE ${scope} AND length(trim(error_summary))>0 ORDER BY msg`
      )
      .bind(w.start, w.end)
      .all<{ msg: string }>(),
    db
      .prepare('SELECT user_id id, COUNT(*) n FROM jobs GROUP BY user_id ORDER BY user_id')
      .all<{ id: string; n: number }>()
  ]);
  if (!c) throw new Error('Missing daily run totals');
  const details = [...new Set(errors.results.flatMap(r => r.msg.split(' | ')).map(
    message => message.trim().replace(/(HTTP \d+) from https?:\/\/\S+/g, '$1')
  ))].filter(Boolean);
  const errorLines: string[] = [];
  let remaining = 2400;
  for (const message of details) {
    const line = '⚠️ ' + escape(message.length > 140 ? message.slice(0, 139) + '…' : message);
    if (line.length + 1 > remaining) break;
    remaining -= line.length + 1;
    errorLines.push(line);
  }
  if (errorLines.length < details.length) {
    errorLines.push('… Ещё сообщений об ошибках: ' + (details.length - errorLines.length));
  }
  return [
    '<b>📊 Суточный отчёт поиска вакансий</b>',
    `Период: ${w.previous} 09:00 → ${w.date} 09:00 (Киев)`,
    c.runs
      ? `Завершённых запусков: <b>${c.runs}</b> (успешно: ${c.good}, частично: ${c.partial}, сбоев: ${c.failed}).`
      : 'За сутки не завершилось ни одного запуска.',
    '',
    `• Обработано источников (сумма проверок): <b>${c.sources}</b>`,
    `• Найдено вакансий: <b>${c.found}</b>`,
    `• Прошли фильтрацию: <b>${c.filtered}</b>`,
    `• Новых вакансий: <b>${c.added}</b>`,
    `• Удалено устаревших: <b>${c.unknownPruned ? 'не менее ' : ''}${c.pruned}</b>${c.unknownPruned ? ' (есть старые запуски без счётчика)' : ''}`,
    `• Проанализировано ИИ: <b>${c.analyzed}</b>`,
    `• Отправлено уведомлений: <b>${c.notifications}</b>`,
    `• Количество ошибок: <b>${c.errors}</b>`,
    ...errorLines,
    ...(details.some(message => /отложен.*HTTP 429|HTTP 429.*отложен|хранилище паузы/i.test(message))
      ? ['Отложенные по лимиту источники включены в сумму проверок и ошибок; их вакансии сохранены.']
      : []),
    ...(users.results.length
      ? [
          '',
          '<b>По профилям в БД на момент отчёта:</b>',
          ...users.results.map((r) => `• ${escape(r.id)}: ${r.n}`)
        ]
      : []),
    '',
    'Нажмите <b>💼 Вакансии</b>, чтобы просмотреть результаты.'
  ].join('\n');
}

export async function sendDailySearchReport(
  db: D1DatabaseLike,
  client: Pick<TelegramClient, 'sendMessage'>,
  chatId: string,
  scheduledTime: number
): Promise<void> {
  const w = reportWindow(scheduledTime);
  if (!w || !chatId) return;
  const due = await db
    .prepare(
      `SELECT 1 AS due FROM app_settings
     WHERE setting_key='daily_search_report_enabled_at' AND setting_value <= ?
     AND NOT EXISTS (SELECT 1 FROM daily_search_reports WHERE report_date=?
       AND (state!='retry' OR retry_at > ?))`
    )
    .bind(w.end, w.date, scheduledTime)
    .first();
  if (!due) return;
  const html = await buildDailyReport(db, w);
  const reservation = await db
    .prepare(
      `INSERT INTO daily_search_reports(report_date,state) VALUES (?,'reserved')
    ON CONFLICT(report_date) DO UPDATE SET state='reserved',retry_at=0
    WHERE state='retry' AND retry_at <= ?`
    )
    .bind(w.date, scheduledTime)
    .run();
  if (!reservation.meta?.changes) return;
  const mark = (state: string, retryAt: number) =>
    db
      .prepare('UPDATE daily_search_reports SET state=?, retry_at=? WHERE report_date=?')
      .bind(state, retryAt, w.date)
      .run();
  try {
    await client.sendMessage(chatId, html);
  } catch (e) {
    if (e instanceof TelegramApiError && e.statusCode === 429) {
      await mark('retry', Date.now() + 1000 * (e.retryAfterSeconds ?? 60));
    } else {
      await mark(
        e instanceof TelegramApiError && e.statusCode >= 400 && e.statusCode < 500
          ? 'rejected'
          : 'unknown',
        0
      );
    }
    throw e;
  }
  await mark('sent', 0);
}
