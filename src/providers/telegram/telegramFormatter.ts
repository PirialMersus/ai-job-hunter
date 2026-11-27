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

function formatSalaryLine(view: AnalyzedJobView): string {
  const a = view.analysis;
  if (a.salaryMin === null && a.salaryMax === null) {
    return a.salaryEstimationNote
      ? `Not disclosed (Estimate: ${escapeTelegramHtml(a.salaryEstimationNote)}, confidence: ${a.salaryConfidence})`
      : 'Not disclosed (Unknown)';
  }

  const currency = a.salaryCurrency ?? '';
  const range =
    a.salaryMin !== null && a.salaryMax !== null
      ? `${a.salaryMin}–${a.salaryMax}`
      : String(a.salaryMin ?? a.salaryMax);
  const period = a.salaryPeriod !== 'unknown' ? `/${a.salaryPeriod}` : '';
  const grossNet = a.salaryGrossOrNet !== 'unknown' ? ` (${a.salaryGrossOrNet})` : '';
  const estimateTag = a.salaryEstimated ? ` [ESTIMATE, confidence: ${a.salaryConfidence}]` : '';
  return `${escapeTelegramHtml(range)} ${escapeTelegramHtml(currency)}${period}${grossNet}${estimateTag}`.trim();
}

export function formatVacancyCardHtml(view: AnalyzedJobView, headerTag?: string): string {
  const a = view.analysis;
  const headerPrefix = headerTag ? `<b>${escapeTelegramHtml(headerTag)}</b>\n` : '';
  const techs =
    a.requiredTechnologies.length > 0
      ? escapeTelegramHtml(a.requiredTechnologies.slice(0, 8).join(', '))
      : 'Unknown';

  const pros =
    a.whyMatches.length > 0
      ? a.whyMatches.slice(0, 3).map((item) => `• ${escapeTelegramHtml(item)}`).join('\n')
      : '• Unknown';

  const consAndRisks = [...a.shortcomingsAndGaps, ...a.redFlags];
  const consBlock =
    consAndRisks.length > 0
      ? consAndRisks.slice(0, 3).map((item) => `• ${escapeTelegramHtml(item)}`).join('\n')
      : '• None explicitly noted (unknowns remain)';

  const gapsBlock =
    a.criticalSkillGaps.length > 0
      ? a.criticalSkillGaps
          .slice(0, 3)
          .map((gap) => `• ${escapeTelegramHtml(gap.skill)} (${gap.severity})`)
          .join('\n')
      : '• None identified';

  const wlbUnknowns =
    a.workLifeBalanceEvidence.unknownAreas.length > 0
      ? escapeTelegramHtml(a.workLifeBalanceEvidence.unknownAreas.slice(0, 2).join('; '))
      : 'None';

  const contactsParts: string[] = [];
  if (view.contacts.contactEmails.length > 0) {
    contactsParts.push(view.contacts.contactEmails.join(', '));
  }
  if (view.contacts.publicContactLinks.length > 0) {
    contactsParts.push(view.contacts.publicContactLinks.slice(0, 2).join(', '));
  }

  const lines = [
    `${headerPrefix}<b>${escapeTelegramHtml(a.jobTitle)}</b> — ${escapeTelegramHtml(a.company)}`,
    `<b>Category:</b> Priority ${view.categoryPriority} | <b>Source:</b> ${escapeTelegramHtml(a.source)}`,
    `<b>Format:</b> ${a.workFormat} | <b>Location:</b> ${escapeTelegramHtml(a.location)}`,
    `<b>Ukraine Eligible:</b> ${a.ukraineEligible} (${escapeTelegramHtml(a.ukraineEligibilityEvidence)})`,
    `<b>Salary:</b> ${formatSalaryLine(view)}`,
    `<b>Seniority / Exp:</b> ${escapeTelegramHtml(a.requiredExperience)} | <b>English:</b> ${escapeTelegramHtml(a.englishRequirements)}`,
    '',
    `<b>Scores:</b> Skills <b>${a.skillsMatchScore}</b> | Hireability <b>${a.hireabilityScore}</b> | Quality <b>${a.jobQualityScore}</b> | WLB <b>${a.workLifeBalanceScore}</b>`,
    `<b>Recommendation:</b> <code>${a.overallRecommendation}</code> — ${escapeTelegramHtml(a.recommendationSummary)}`,
    '',
    `<b>Tech:</b> ${techs}`,
    `<b>Pros:</b>\n${pros}`,
    `<b>Risks / Cons:</b>\n${consBlock}`,
    `<b>Skill Gaps:</b>\n${gapsBlock}`,
    `<b>Unknowns (WLB/Conditions):</b> ${wlbUnknowns}`
  ];

  if (contactsParts.length > 0) {
    lines.push(`<b>Public Contacts:</b> ${escapeTelegramHtml(contactsParts.join(' | '))}`);
  }

  lines.push(`<b>Link:</b> ${escapeTelegramHtml(view.originalUrl)}`);
  return lines.join('\n');
}

export function formatDailyDigestHtml(items: AnalyzedJobView[], kyivDateLabel: string): string {
  if (items.length === 0) {
    return `<b>Daily Job Digest (${escapeTelegramHtml(kyivDateLabel)})</b>\n\nNo new analyzed vacancies since the last digest.`;
  }

  const lines = [
    `<b>Daily Job Digest (${escapeTelegramHtml(kyivDateLabel)})</b> — Top ${items.length}`,
    ''
  ];

  items.forEach((item, index) => {
    const a = item.analysis;
    lines.push(
      `${index + 1}. <b>[${item.categoryPriority}] ${escapeTelegramHtml(a.jobTitle)}</b> @ ${escapeTelegramHtml(a.company)}`
    );
    lines.push(
      `   Scores: Hire ${a.hireabilityScore} | Skills ${a.skillsMatchScore} | Qual ${a.jobQualityScore} | WLB ${a.workLifeBalanceScore}`
    );
    lines.push(
      `   UA: ${a.ukraineEligible} | Salary: ${formatSalaryLine(item)}`
    );
    lines.push(`   ${escapeTelegramHtml(a.recommendationSummary)}`);
    lines.push(`   ${escapeTelegramHtml(item.originalUrl)}`);
    lines.push('');
  });

  return lines.join('\n').trim();
}

export function formatStatsHtml(stats: SystemStatsSummary): string {
  return [
    '<b>Job Hunter Statistics</b>',
    `Total discovered: <b>${stats.totalJobs}</b>`,
    `Analyzed by AI: <b>${stats.analyzedJobs}</b>`,
    `Queued for AI: <b>${stats.queuedForAiJobs}</b>`,
    `Saved: <b>${stats.savedJobs}</b> | Dismissed: <b>${stats.dismissedJobs}</b>`,
    `By Priority: A=<b>${stats.byPriority.A}</b>, B=<b>${stats.byPriority.B}</b>, C=<b>${stats.byPriority.C}</b>`,
    `Notifications sent: Instant=<b>${stats.instantNotificationsSent}</b>, Digest=<b>${stats.digestNotificationsSent}</b>`
  ].join('\n');
}

export function formatStatusHtml(status: SystemStatusSummary): string {
  const sourceLines =
    status.sources.length > 0
      ? status.sources
          .map((src) => {
            const state = src.consecutiveFailures > 0 ? `WARN(${src.consecutiveFailures})` : 'OK';
            return `• ${escapeTelegramHtml(src.name)}: <code>${state}</code>`;
          })
          .join('\n')
      : '• No sources registered yet';

  const lastRunText = status.lastTaskRun
    ? `${escapeTelegramHtml(status.lastTaskRun.runType)} (${status.lastTaskRun.status}) at ${escapeTelegramHtml(status.lastTaskRun.startedAt)}`
    : 'No runs recorded';

  return [
    '<b>System Status</b>',
    `AI Queue: pending=<b>${status.pendingQueueCount}</b>, processing=<b>${status.processingQueueCount}</b>, failed=<b>${status.failedQueueCount}</b>`,
    `Last run: ${lastRunText}`,
    '',
    '<b>Sources:</b>',
    sourceLines
  ].join('\n');
}
