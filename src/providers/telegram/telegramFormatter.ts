import type {
  AnalyzedJobView,
  SystemStatsSummary,
  SystemStatusSummary,
  TaskRunRecord,
  VacancyFilter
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

const WORK_FORMAT_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  remote: 'Удалённо',
  hybrid: 'Гибрид',
  office: 'Офис',
  unknown: 'Не указан'
};

const SALARY_PERIOD_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  monthly: '/мес.',
  yearly: '/год',
  hourly: '/час',
  project: '/проект'
};

const SALARY_GROSS_NET_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  gross: 'до вычетов',
  net: 'на руки'
};

const SALARY_CONFIDENCE_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  high: 'высокая',
  medium: 'средняя',
  low: 'низкая',
  none: 'нет'
};

const UKRAINE_ELIGIBLE_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  eligible: '✅ Да',
  not_eligible: '❌ Нет',
  uncertain: '❓ Неизвестно'
};

function formatRecommendationDisplay(rawValue: string): string {
  return RECOMMENDATION_DISPLAY_LABELS[rawValue] ?? rawValue;
}

function formatSeverityDisplay(rawSeverity: string): string {
  return SEVERITY_DISPLAY_LABELS[rawSeverity] ?? rawSeverity;
}

function formatWorkFormatDisplay(rawValue: string): string {
  return WORK_FORMAT_DISPLAY_LABELS[rawValue] ?? rawValue;
}

function formatUkraineEligibleDisplay(rawValue: string): string {
  return UKRAINE_ELIGIBLE_DISPLAY_LABELS[rawValue] ?? rawValue;
}

function formatSalaryLine(view: AnalyzedJobView): string {
  const a = view.analysis;
  const confidenceLabel = SALARY_CONFIDENCE_DISPLAY_LABELS[a.salaryConfidence] ?? a.salaryConfidence;
  if (a.salaryMin === null && a.salaryMax === null) {
    return a.salaryEstimationNote
      ? `Не указана (Оценка: ${escapeTelegramHtml(a.salaryEstimationNote)}, достоверность: ${confidenceLabel})`
      : 'Не указана';
  }

  const currency = a.salaryCurrency ?? '';
  const range =
    a.salaryMin !== null && a.salaryMax !== null
      ? `${a.salaryMin}–${a.salaryMax}`
      : String(a.salaryMin ?? a.salaryMax);
  const period =
    a.salaryPeriod !== 'unknown'
      ? (SALARY_PERIOD_DISPLAY_LABELS[a.salaryPeriod] ?? `/${a.salaryPeriod}`)
      : '';
  const grossNet =
    a.salaryGrossOrNet !== 'unknown'
      ? ` (${SALARY_GROSS_NET_DISPLAY_LABELS[a.salaryGrossOrNet] ?? a.salaryGrossOrNet})`
      : '';
  const estimateTag = a.salaryEstimated ? ` [ОЦЕНКА, достоверность: ${confidenceLabel}]` : '';
  return `${escapeTelegramHtml(range)} ${escapeTelegramHtml(currency)}${period}${grossNet}${estimateTag}`.trim();
}

export function formatVacancyCardHtml(view: AnalyzedJobView, headerTag?: string): string {
  const a = view.analysis;
  const headerPrefix = headerTag ? `<b>${escapeTelegramHtml(headerTag)}</b>\n` : '';
  const techs =
    a.requiredTechnologies.length > 0
      ? escapeTelegramHtml(a.requiredTechnologies.slice(0, 8).join(', '))
      : 'Неизвестно';

  const allPros = [...a.whyMatches, ...a.whyHireable];
  const uniquePros = Array.from(new Set(allPros.filter((item) => item && item.trim().length > 0)));
  const pros =
    uniquePros.length > 0
      ? uniquePros.slice(0, 3).map((item) => `• ${escapeTelegramHtml(item)}`).join('\n')
      : '• Нет данных';

  const consAndRisks = [...a.shortcomingsAndGaps, ...a.redFlags];
  const uniqueCons = Array.from(new Set(consAndRisks.filter((item) => item && item.trim().length > 0)));
  const consBlock =
    uniqueCons.length > 0
      ? uniqueCons.slice(0, 3).map((item) => `• ${escapeTelegramHtml(item)}`).join('\n')
      : '• Явных недостатков не выявлено (есть неизвестные)';

  const gapsBlock =
    a.criticalSkillGaps.length > 0
      ? a.criticalSkillGaps
          .slice(0, 3)
          .map((gap) => {
            const noteSuffix = gap.note ? `: ${escapeTelegramHtml(gap.note)}` : '';
            return `• ${escapeTelegramHtml(gap.skill)} (${formatSeverityDisplay(gap.severity)})${noteSuffix}`;
          })
          .join('\n')
      : '• Не выявлено';

  const allUnknowns = [
    ...a.workLifeBalanceEvidence.unknownAreas,
    ...a.jobQualityEvidence.unknownAreas,
    ...a.unknownsAndCaveats
  ];
  const uniqueUnknowns = Array.from(new Set(allUnknowns.filter((item) => item && item.trim().length > 0)));
  const unknownsText =
    uniqueUnknowns.length > 0
      ? escapeTelegramHtml(uniqueUnknowns.slice(0, 3).join('; '))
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
    `<b>Формат работы:</b> ${formatWorkFormatDisplay(a.workFormat)} | <b>Местоположение:</b> ${escapeTelegramHtml(a.location)}`,
    `<b>Работа из Украины:</b> ${formatUkraineEligibleDisplay(a.ukraineEligible)} (${escapeTelegramHtml(a.ukraineEligibilityEvidence)})`,
    `<b>Зарплата:</b> ${formatSalaryLine(view)}`,
    `<b>Уровень и опыт:</b> ${escapeTelegramHtml(a.requiredExperience)} | <b>Английский:</b> ${escapeTelegramHtml(a.englishRequirements)}`,
    '',
    `<b>Оценки:</b> Навыки <b>${a.skillsMatchScore}</b> | Шансы <b>${a.hireabilityScore}</b> | Качество <b>${a.jobQualityScore}</b> | Баланс <b>${a.workLifeBalanceScore}</b>`,
    a.hireabilityExplanation ? `<b>Шансы на найм:</b> ${escapeTelegramHtml(a.hireabilityExplanation)}` : '',
    `<b>Рекомендация:</b> ${formatRecommendationDisplay(a.overallRecommendation)} — ${escapeTelegramHtml(a.recommendationSummary)}`,
    '',
    `<b>Технологии:</b> ${techs}`,
    `<b>Преимущества:</b>\n${pros}`,
    `<b>Недостатки и риски:</b>\n${consBlock}`,
    `<b>Недостающие навыки:</b>\n${gapsBlock}`,
    `<b>Неизвестные условия:</b> ${unknownsText}`
  ].filter((line) => line !== '');

  if (contactsParts.length > 0) {
    lines.push(`<b>Контакты:</b> ${escapeTelegramHtml(contactsParts.join(' | '))}`);
  }

  lines.push(`<b>Ссылка:</b> ${escapeTelegramHtml(view.originalUrl)}`);
  return lines.join('\n');
}

export function formatDailyDigestHtml(items: AnalyzedJobView[], kyivDateLabel: string): string {
  if (items.length === 0) {
    return `<b>Ежедневный дайджест вакансий (${escapeTelegramHtml(kyivDateLabel)})</b>\n\nПодходящих вакансий, удовлетворяющих критериям отбора, сегодня не найдено.`;
  }

  const topLabel = items.length === 1 ? '1 вакансия' : `Топ ${items.length}`;
  const lines = [
    `<b>Ежедневный дайджест вакансий (${escapeTelegramHtml(kyivDateLabel)})</b> — ${topLabel}`,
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

export function formatLastRunHtml(run: TaskRunRecord | null): string {
  if (!run) {
    return '<b>📊 Последний поиск</b>\n\nИнформации о запусках пока нет.';
  }

  const isAiQuotaPaused =
    run.status === 'partial' &&
    Boolean(
      run.errorSummary &&
        (run.errorSummary.includes('приостановлен') ||
          run.errorSummary.includes('квот') ||
          run.errorSummary.includes('провайдер'))
    );

  const statusIcons: Record<string, string> = {
    running: '⏳ Выполняется',
    completed: '✅ Успешно',
    partial: isAiQuotaPaused
      ? '⚠️ Сбор завершён, AI-анализ приостановлен (квоты ИИ)'
      : '⚠️ Частично (с предупреждениями)',
    failed: '❌ Ошибка'
  };
  const statusLabel = statusIcons[run.status] ?? run.status;
  const finishLabel = run.finishedAt ? escapeTelegramHtml(run.finishedAt) : 'ещё выполняется';

  const lines = [
    '<b>📊 Информация о последнем поиске</b>',
    '',
    `<b>ID запуска:</b> <code>${escapeTelegramHtml(run.id)}</code>`,
    `<b>Статус:</b> ${statusLabel}`,
    `<b>Время начала:</b> ${escapeTelegramHtml(run.startedAt)}`,
    `<b>Время завершения:</b> ${finishLabel}`,
    '',
    `• Обработано источников: <b>${run.sourcesCount}</b>`,
    `• Найдено вакансий: <b>${run.jobsDiscovered}</b>`,
    `• Прошли фильтрацию: <b>${run.jobsFilteredIn}</b>`,
    `• Новых вакансий: <b>${run.jobsQueued}</b>`,
    `• Проанализировано ИИ: <b>${run.jobsAnalyzed}</b>`,
    `• Отправлено уведомлений: <b>${run.notificationsSent}</b>`,
    `• Количество ошибок: <b>${run.errorsCount}</b>`
  ];

  if (run.errorSummary) {
    const errorBlockLabel = run.errorsCount === 0 || isAiQuotaPaused ? 'Предупреждение:' : 'Ошибки:';
    lines.push('', `<b>${errorBlockLabel}</b> <code>${escapeTelegramHtml(run.errorSummary)}</code>`);
  }

  return lines.join('\n');
}

export function formatSearchSummaryHtml(run: TaskRunRecord, jobsPruned = 0): string {
  const isAiQuotaPaused =
    run.status === 'partial' &&
    Boolean(
      run.errorSummary &&
        (run.errorSummary.includes('приостановлен') ||
          run.errorSummary.includes('квот') ||
          run.errorSummary.includes('провайдер'))
    );

  const statusIcons: Record<string, string> = {
    running: '⏳ Выполняется',
    completed: '✅ Успешно',
    partial: isAiQuotaPaused
      ? '⚠️ Сбор завершён, AI-анализ приостановлен (квоты ИИ)'
      : '⚠️ Частично (с предупреждениями)',
    failed: '❌ Ошибка'
  };
  const statusLabel = statusIcons[run.status] ?? run.status;
  const finishLabel = run.finishedAt ? escapeTelegramHtml(run.finishedAt) : '';

  const lines = [
    '<b>🏁 Поиск вакансий завершён</b>',
    '',
    `<b>ID запуска:</b> <code>${escapeTelegramHtml(run.id)}</code>`,
    `<b>Статус:</b> ${statusLabel}`,
    `<b>Время:</b> с ${escapeTelegramHtml(run.startedAt)} по ${finishLabel}`,
    '',
    `• Обработано источников: <b>${run.sourcesCount}</b>`,
    `• Найдено вакансий: <b>${run.jobsDiscovered}</b>`,
    `• Прошли фильтрацию: <b>${run.jobsFilteredIn}</b>`,
    `• Новых вакансий: <b>${run.jobsQueued}</b>`,
    `• Удалено устаревших: <b>${jobsPruned}</b>`,
    `• Проанализировано ИИ: <b>${run.jobsAnalyzed}</b>`,
    `• Отправлено уведомлений: <b>${run.notificationsSent}</b>`,
    `• Количество ошибок: <b>${run.errorsCount}</b>`
  ];

  if (run.errorSummary) {
    const errorBlockLabel = run.errorsCount === 0 || isAiQuotaPaused ? 'Предупреждение:' : 'Ошибки:';
    lines.push('', `<b>${errorBlockLabel}</b> <code>${escapeTelegramHtml(run.errorSummary)}</code>`);
  }

  lines.push('', 'Нажмите <b>💼 Вакансии</b>, чтобы просмотреть результаты.');
  return lines.join('\n');
}

export function formatVacancyListHtml(
  items: AnalyzedJobView[],
  totalCount: number,
  page: number,
  totalPages: number,
  filter: VacancyFilter
): string {
  const filterTitles: Record<VacancyFilter, string> = {
    all: 'Все вакансии',
    new: 'Новые вакансии',
    strong_match: 'Отличное совпадение',
    worth_applying: 'Стоит откликнуться',
    saved: 'Избранные вакансии'
  };

  const currentFilterTitle = filterTitles[filter] ?? 'Вакансии';

  if (items.length === 0) {
    return [
      `<b>💼 ${currentFilterTitle}</b>`,
      '',
      'В этом разделе пока нет подходящих вакансий.',
      'Используйте фильтры ниже для выбора другой категории.'
    ].join('\n');
  }

  const lines = [
    `<b>💼 ${currentFilterTitle}</b>`,
    `Страница <b>${page}</b> из <b>${totalPages}</b> (всего: <b>${totalCount}</b>)`,
    ''
  ];

  items.forEach((item, index) => {
    const itemNumber = (page - 1) * 5 + index + 1;
    const a = item.analysis;
    const recDisplay = formatRecommendationDisplay(a.overallRecommendation);
    lines.push(
      `<b>${itemNumber}. ${escapeTelegramHtml(a.jobTitle)}</b> — ${escapeTelegramHtml(a.company)}`,
      `   Оценки: Навыки <b>${a.skillsMatchScore}</b> | Шансы <b>${a.hireabilityScore}</b> | ${recDisplay}`,
      `   Зарплата: ${formatSalaryLine(item)}`,
      ''
    );
  });

  lines.push('<i>Нажмите номер вакансии в кнопках ниже, чтобы открыть её полное описание.</i>');
  return lines.join('\n');
}
