import type {
  AnalyzedJobView,
  SystemStatsSummary,
  SystemStatusSummary
} from '../../domain/types.js';

export function escapeTelegramHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const RECOMMENDATION_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  strong_match: '🟢 Отличное совпадение',
  worth_applying: '🔵 Стоит откликнуться',
  maybe: '🟡 Возможно стоит рассмотреть',
  low_priority: '🟠 Низкий приоритет',
  reject: '🔴 Не рекомендуется'
};

const SEVERITY_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  critical_mismatch: 'Существенное несовпадение',
  quick_to_learn: 'Можно быстро освоить',
  nice_to_have: 'Будет преимуществом'
};

function formatRecommendationDisplay(rawValue: string): string {
  return RECOMMENDATION_DISPLAY_LABELS[rawValue] ?? rawValue;
}

function formatSeverityDisplay(rawSeverity: string): string {
  return SEVERITY_DISPLAY_LABELS[rawSeverity] ?? rawSeverity;
}

function formatSalaryLine(view: AnalyzedJobView): string {
  const a = view.analysis;
  if (a.salaryMin === null && a.salaryMax === null) {
    return a.salaryEstimationNote
      ? `Не указана (Оценка: ${escapeTelegramHtml(a.salaryEstimationNote)}, достоверность: ${a.salaryConfidence})`
      : 'Не указана';
  }

  const currency = a.salaryCurrency ?? '';
  const range =
    a.salaryMin !== null && a.salaryMax !== null
      ? `${a.salaryMin}–${a.salaryMax}`
      : String(a.salaryMin ?? a.salaryMax);
  const period = a.salaryPeriod !== 'unknown' ? `/${a.salaryPeriod}` : '';
  const grossNet = a.salaryGrossOrNet !== 'unknown' ? ` (${a.salaryGrossOrNet})` : '';
  const estimateTag = a.salaryEstimated ? ` [ОЦЕНКА, достоверность: ${a.salaryConfidence}]` : '';
  return `${escapeTelegramHtml(range)} ${escapeTelegramHtml(currency)}${period}${grossNet}${estimateTag}`.trim();
}

const UKRAINE_ELIGIBLE_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  eligible: '✅ Да',
  not_eligible: '❌ Нет',
  uncertain: '❓ Неизвестно'
};

function formatUkraineEligibleDisplay(rawValue: string): string {
  return UKRAINE_ELIGIBLE_DISPLAY_LABELS[rawValue] ?? rawValue;
}

export function formatVacancyCardHtml(view: AnalyzedJobView, headerTag?: string): string {
  const a = view.analysis;
  const headerPrefix = headerTag ? `<b>${escapeTelegramHtml(headerTag)}</b>\n` : '';
  const techs =
    a.requiredTechnologies.length > 0
      ? escapeTelegramHtml(a.requiredTechnologies.slice(0, 8).join(', '))
      : 'Неизвестно';

  const pros =
    a.whyMatches.length > 0
      ? a.whyMatches.slice(0, 3).map((item) => `• ${escapeTelegramHtml(item)}`).join('\n')
      : '• Нет данных';

  const consAndRisks = [...a.shortcomingsAndGaps, ...a.redFlags];
  const consBlock =
    consAndRisks.length > 0
      ? consAndRisks.slice(0, 3).map((item) => `• ${escapeTelegramHtml(item)}`).join('\n')
      : '• Явных недостатков не выявлено (есть неизвестные)';

  const gapsBlock =
    a.criticalSkillGaps.length > 0
      ? a.criticalSkillGaps
          .slice(0, 3)
          .map((gap) => `• ${escapeTelegramHtml(gap.skill)} (${formatSeverityDisplay(gap.severity)})`)
          .join('\n')
      : '• Не выявлено';

  const wlbUnknowns =
    a.workLifeBalanceEvidence.unknownAreas.length > 0
      ? escapeTelegramHtml(a.workLifeBalanceEvidence.unknownAreas.slice(0, 2).join('; '))
      : 'Нет';

  const contactsParts: string[] = [];
  if (view.contacts.contactEmails.length > 0) {
    contactsParts.push(view.contacts.contactEmails.join(', '));
  }
  if (view.contacts.publicContactLinks.length > 0) {
    contactsParts.push(view.contacts.publicContactLinks.slice(0, 2).join(', '));
  }

  const lines = [
    `${headerPrefix}<b>${escapeTelegramHtml(a.jobTitle)}</b> — ${escapeTelegramHtml(a.company)}`,
    `<b>Категория:</b> Приоритет ${view.categoryPriority} | <b>Источник:</b> ${escapeTelegramHtml(a.source)}`,
    `<b>Формат работы:</b> ${a.workFormat} | <b>Местоположение:</b> ${escapeTelegramHtml(a.location)}`,
    `<b>Работа из Украины:</b> ${formatUkraineEligibleDisplay(a.ukraineEligible)} (${escapeTelegramHtml(a.ukraineEligibilityEvidence)})`,
    `<b>Зарплата:</b> ${formatSalaryLine(view)}`,
    `<b>Уровень и опыт:</b> ${escapeTelegramHtml(a.requiredExperience)} | <b>Английский:</b> ${escapeTelegramHtml(a.englishRequirements)}`,
    '',
    `<b>Оценки:</b> Навыки <b>${a.skillsMatchScore}</b> | Шансы <b>${a.hireabilityScore}</b> | Качество <b>${a.jobQualityScore}</b> | Баланс <b>${a.workLifeBalanceScore}</b>`,
    `<b>Рекомендация:</b> ${formatRecommendationDisplay(a.overallRecommendation)} — ${escapeTelegramHtml(a.recommendationSummary)}`,
    '',
    `<b>Технологии:</b> ${techs}`,
    `<b>Преимущества:</b>\n${pros}`,
    `<b>Недостатки и риски:</b>\n${consBlock}`,
    `<b>Недостающие навыки:</b>\n${gapsBlock}`,
    `<b>Неизвестные условия:</b> ${wlbUnknowns}`
  ];

  if (contactsParts.length > 0) {
    lines.push(`<b>Контакты:</b> ${escapeTelegramHtml(contactsParts.join(' | '))}`);
  }

  lines.push(`<b>Ссылка:</b> ${escapeTelegramHtml(view.originalUrl)}`);
  return lines.join('\n');
}

export function formatDailyDigestHtml(items: AnalyzedJobView[], kyivDateLabel: string): string {
  if (items.length === 0) {
    return `<b>Ежедневный дайджест вакансий (${escapeTelegramHtml(kyivDateLabel)})</b>\n\nНовых проанализированных вакансий с момента последнего дайджеста нет.`;
  }

  const lines = [
    `<b>Ежедневный дайджест вакансий (${escapeTelegramHtml(kyivDateLabel)})</b> — Топ ${items.length}`,
    ''
  ];

  items.forEach((item, index) => {
    const a = item.analysis;
    lines.push(
      `${index + 1}. <b>[${item.categoryPriority}] ${escapeTelegramHtml(a.jobTitle)}</b> @ ${escapeTelegramHtml(a.company)}`
    );
    lines.push(
      `   Оценки: Шансы ${a.hireabilityScore} | Навыки ${a.skillsMatchScore} | Качество ${a.jobQualityScore} | Баланс ${a.workLifeBalanceScore}`
    );
    lines.push(
      `   Украина: ${formatUkraineEligibleDisplay(a.ukraineEligible)} | Зарплата: ${formatSalaryLine(item)}`
    );
    lines.push(`   ${escapeTelegramHtml(a.recommendationSummary)}`);
    lines.push(`   ${escapeTelegramHtml(item.originalUrl)}`);
    lines.push('');
  });

  return lines.join('\n').trim();
}

export function formatStatsHtml(stats: SystemStatsSummary): string {
  return [
    '<b>📊 Статистика Job Hunter</b>',
    `Всего обнаружено: <b>${stats.totalJobs}</b>`,
    `Проанализировано AI: <b>${stats.analyzedJobs}</b>`,
    `В очереди AI: <b>${stats.queuedForAiJobs}</b>`,
    `Сохранено: <b>${stats.savedJobs}</b> | Отклонено: <b>${stats.dismissedJobs}</b>`,
    `По приоритетам: A=<b>${stats.byPriority.A}</b>, B=<b>${stats.byPriority.B}</b>, C=<b>${stats.byPriority.C}</b>`,
    `Уведомлений отправлено: Мгновенных=<b>${stats.instantNotificationsSent}</b>, Дайджестов=<b>${stats.digestNotificationsSent}</b>`
  ].join('\n');
}

export function formatStatusHtml(status: SystemStatusSummary): string {
  const sourceLines =
    status.sources.length > 0
      ? status.sources
          .map((src) => {
            const state = src.consecutiveFailures > 0 ? `ВНИМАНИЕ(${src.consecutiveFailures})` : 'OK';
            return `• ${escapeTelegramHtml(src.name)}: <code>${state}</code>`;
          })
          .join('\n')
      : '• Источники ещё не зарегистрированы';

  const lastRunText = status.lastTaskRun
    ? `${escapeTelegramHtml(status.lastTaskRun.runType)} (${status.lastTaskRun.status}) в ${escapeTelegramHtml(status.lastTaskRun.startedAt)}`
    : 'Запусков не было';

  return [
    '<b>🟢 Состояние системы</b>',
    `Очередь AI: ожидают=<b>${status.pendingQueueCount}</b>, обрабатываются=<b>${status.processingQueueCount}</b>, ошибки=<b>${status.failedQueueCount}</b>`,
    `Последний запуск: ${lastRunText}`,
    '',
    '<b>Источники:</b>',
    sourceLines
  ].join('\n');
}
