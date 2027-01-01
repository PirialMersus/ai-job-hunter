import { applyHiringLocationEvidence, assessHiringLocation, hiringLocationSourceIds } from '../core/hiringLocation.js';
import { getUserProfileConfig } from '../domain/candidateProfile.js';
import type { GeoBlockedDiscovery } from '../jobs/internalApiClient.js';
import { normalizeCompanyName, normalizeJobTitle } from '../core/deduplicator.js';
import type {
  AnalysisQueueRepository,
  JobRepository
} from '../domain/interfaces.js';
import type {
  AnalysisQueueItem,
  AnalyzedJobView,
  EmploymentType,
  FeedbackAction,
  JobPriority,
  JobStatus,
  NotificationSettings,
  PaginatedVacanciesResult,
  PriorityRank,
  PublicContacts,
  QueueItemStatus,
  RawDiscoveredJob,
  RejectionReason,
  SourceHealthRow,
  StoredJobRecord,
  StructuredJobAnalysis,
  SuppressedPattern,
  SystemStatsSummary,
  SystemStatusSummary,
  TaskRunRecord,
  VacancyFilter,
  WorkFormat
} from '../domain/types.js';

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  digestTimeKyiv: '09:00',
  instantAlertsEnabled: true,
  instantMinHireabilityScore: 70,
  instantMinSkillsMatchScore: 70,
  instantMinJobQualityScore: 70,
  maxDigestJobs: 10,
  includePriorityB: true,
  includePriorityC: true
};

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(columnName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ success: boolean; meta?: { changes?: number } }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
}

export interface UpsertDiscoveredJobResult {
  jobId: string;
  isNew: boolean;
  requeuedForAnalysis: boolean;
}

const metric = (value?: number | null): number => value ?? 0;

function toPriorityRank(priority: JobPriority): PriorityRank {
  if (priority === 'A') {
    return 1;
  }
  if (priority === 'B') {
    return 2;
  }
  return 3;
}

function buildVacancyAttractivenessOrderBy(tableAlias?: string): string {
  const prefix = tableAlias ? `${tableAlias}.` : '';
  const recommendationRankExpr = [
    `CASE json_extract(${prefix}ai_analysis_json, '$.overallRecommendation')`,
    `  WHEN 'strong_match' THEN 1`,
    `  WHEN 'worth_applying' THEN 2`,
    `  WHEN 'maybe' THEN 3`,
    `  WHEN 'low_priority' THEN 4`,
    `  WHEN 'reject' THEN 5`,
    `  ELSE 6`,
    `END ASC`
  ].join('\n');

  return [
    recommendationRankExpr,
    `COALESCE(${prefix}hireability_score, json_extract(${prefix}ai_analysis_json, '$.hireabilityScore'), 0) DESC`,
    `COALESCE(${prefix}skills_match_score, json_extract(${prefix}ai_analysis_json, '$.skillsMatchScore'), 0) DESC`,
    `COALESCE(${prefix}job_quality_score, json_extract(${prefix}ai_analysis_json, '$.jobQualityScore'), 0) DESC`,
    `COALESCE(${prefix}analyzed_at, ${prefix}discovered_at) DESC`,
    `${prefix}discovered_at DESC`,
    `${prefix}id ASC`
  ].join(',\n         ');
}

export class D1JobRepository implements JobRepository, AnalysisQueueRepository {
  private readonly database: D1DatabaseLike;

  constructor(database: D1DatabaseLike) {
    this.database = database;
  }

  async ensureSourceRegistered(params: {
    id: string;
    name: string;
    sourceType: string;
    endpointOrToken: string;
  }): Promise<void> {
    await this.database
      .prepare(
        `INSERT INTO sources (id, name, source_type, endpoint_or_token)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           source_type = excluded.source_type,
           endpoint_or_token = excluded.endpoint_or_token`
      )
      .bind(params.id, params.name, params.sourceType, params.endpointOrToken)
      .run();
  }

  async recordSourceRunSuccess(sourceId: string): Promise<void> {
    await this.database
      .prepare(
        `UPDATE sources
         SET last_run_at = datetime('now'),
             last_success_at = datetime('now'),
             consecutive_failures = 0,
             last_error = NULL
         WHERE id = ?`
      )
      .bind(sourceId)
      .run();
  }

  async recordSourceRunFailure(sourceId: string, errorMessage: string): Promise<void> {
    await this.database
      .prepare(
        `UPDATE sources
         SET last_run_at = datetime('now'),
             consecutive_failures = consecutive_failures + 1,
             last_error = ?
         WHERE id = ?`
      )
      .bind(errorMessage.slice(0, 1000), sourceId)
      .run();
  }

  async findExistingByDedupeHash(dedupeHash: string, userId = 'primary'): Promise<string | null> {
    const row = await this.database
      .prepare(`SELECT id FROM jobs WHERE dedupe_hash = ? AND user_id = ? LIMIT 1`)
      .bind(dedupeHash, userId)
      .first<{ id: string }>();

    return row?.id ?? null;
  }

  async getJobById(jobId: string): Promise<StoredJobRecord | null> {
    const row = await this.database
      .prepare(
        `SELECT id, user_id, dedupe_hash, source_id, external_id, original_url, canonical_url,
                title, company, raw_description, content_hash, category_priority,
                matched_category_label, prefilter_score, location, work_format,
                employment_type, status, discovered_at
         FROM jobs WHERE id = ? LIMIT 1`
      )
      .bind(jobId)
      .first<{
        id: string;
        user_id: string;
        dedupe_hash: string;
        source_id: string;
        external_id: string | null;
        original_url: string;
        canonical_url: string;
        title: string;
        company: string;
        raw_description: string;
        content_hash: string;
        category_priority: JobPriority;
        matched_category_label: string;
        prefilter_score: number;
        location: string;
        work_format: WorkFormat;
        employment_type: EmploymentType;
        status: JobStatus;
        discovered_at: string;
      }>();

    if (!row) {
      return null;
    }

    return {
      id: row.id,
      userId: row.user_id,
      dedupeHash: row.dedupe_hash,
      sourceId: row.source_id,
      externalId: row.external_id,
      originalUrl: row.original_url,
      canonicalUrl: row.canonical_url,
      title: row.title,
      company: row.company,
      rawDescription: row.raw_description,
      contentHash: row.content_hash,
      categoryPriority: row.category_priority,
      matchedCategoryLabel: row.matched_category_label,
      prefilterScore: row.prefilter_score,
      location: row.location,
      workFormat: row.work_format,
      employmentType: row.employment_type,
      status: row.status,
      discoveredAt: row.discovered_at
    };
  }

  async insertQueuedJob(params: {
    id: string;
    userId?: string;
    dedupeHash: string;
    canonicalUrl: string;
    contentHash: string;
    job: RawDiscoveredJob;
    priority: JobPriority;
    matchedCategoryLabel: string;
    prefilterScore: number;
    contacts: PublicContacts;
  }): Promise<void> {
    const userId = params.userId ?? 'primary';
    await this.database
      .prepare(
        `INSERT INTO jobs (
          id, user_id, dedupe_hash, source_id, external_id, original_url, canonical_url,
          title, company, raw_description, content_hash, category_priority, matched_category_label,
          prefilter_score, location, work_format, employment_type, contacts_json, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued_for_ai')`
      )
      .bind(
        params.id,
        userId,
        params.dedupeHash,
        params.job.sourceId,
        params.job.externalId,
        params.job.originalUrl,
        params.canonicalUrl,
        params.job.title,
        params.job.company,
        params.job.rawDescription,
        params.contentHash,
        params.priority,
        params.matchedCategoryLabel,
        params.prefilterScore,
        params.job.location,
        params.job.workFormatHint,
        params.job.employmentTypeHint,
        JSON.stringify(params.contacts)
      )
      .run();
  }

  async upsertJobFromDiscovery(params: {
    userId?: string;
    dedupeHash: string;
    canonicalUrl: string;
    contentHash: string;
    job: RawDiscoveredJob;
    priority: JobPriority;
    matchedCategoryLabel: string;
    prefilterScore: number;
    contacts: PublicContacts;
  }): Promise<UpsertDiscoveredJobResult> {
    const userId = params.userId ?? 'primary';
    const existingRow = await this.database
      .prepare(`SELECT id, content_hash, status FROM jobs WHERE dedupe_hash = ? AND user_id = ? LIMIT 1`)
      .bind(params.dedupeHash, userId)
      .first<{ id: string; content_hash: string; status: JobStatus }>();

    if (existingRow) {
      const contentChanged = existingRow.content_hash !== params.contentHash;
      const shouldRequeue = contentChanged && existingRow.status === 'analyzed';
      const nextStatus: JobStatus = shouldRequeue ? 'queued_for_ai' : existingRow.status;

      await this.database
        .prepare(
          `UPDATE jobs
           SET original_url = ?,
               canonical_url = ?,
               raw_description = ?,
               content_hash = ?,
               category_priority = ?,
               matched_category_label = ?,
               prefilter_score = ?,
               location = ?,
               work_format = ?,
               employment_type = ?,
               contacts_json = ?,
               status = ?
           WHERE id = ?`
        )
        .bind(
          params.job.originalUrl,
          params.canonicalUrl,
          params.job.rawDescription,
          params.contentHash,
          params.priority,
          params.matchedCategoryLabel,
          params.prefilterScore,
          params.job.location,
          params.job.workFormatHint,
          params.job.employmentTypeHint,
          JSON.stringify(params.contacts),
          nextStatus,
          existingRow.id
        )
        .run();

      if (shouldRequeue) {
        await this.enqueueJob(existingRow.id, params.priority, params.prefilterScore, true);
      }

      return {
        jobId: existingRow.id,
        isNew: false,
        requeuedForAnalysis: shouldRequeue
      };
    }

    const newJobId = globalThis.crypto.randomUUID();
    await this.insertQueuedJob({
      id: newJobId,
      userId,
      dedupeHash: params.dedupeHash,
      canonicalUrl: params.canonicalUrl,
      contentHash: params.contentHash,
      job: params.job,
      priority: params.priority,
      matchedCategoryLabel: params.matchedCategoryLabel,
      prefilterScore: params.prefilterScore,
      contacts: params.contacts
    });

    await this.enqueueJob(newJobId, params.priority, params.prefilterScore, false);
    return { jobId: newJobId, isNew: true, requeuedForAnalysis: false };
  }

  async updateBlockedHiringLocation(item: GeoBlockedDiscovery): Promise<void> {
    const job = item.job;
    await this.database
      .prepare(
        `UPDATE jobs SET location=?, raw_description=?, work_format=?
         WHERE user_id=? AND dedupe_hash=? AND source_id=?`
      )
      .bind(job.location, job.rawDescription, job.workFormatHint,
        item.userId, item.dedupeHash, job.sourceId)
      .run();
  }

  private async geoBlockedJobIds(userId?: string): Promise<string> {
    const placeholders = hiringLocationSourceIds.map(() => '?').join(',');
    const rows = await this.database.prepare(
      `SELECT id, user_id, source_id, location, title, raw_description, work_format
       FROM jobs WHERE (source_id IN (${placeholders})
         OR lower(location || ' ' || title) LIKE '%only%'
         OR lower(raw_description) LIKE '%only%'
         OR lower(raw_description) LIKE '%must%'
         OR lower(raw_description) LIKE '%countries%')
         AND (? IS NULL OR user_id = ?)`
    ).bind(...hiringLocationSourceIds, userId ?? null, userId ?? null).all<{
      id: string; user_id: string; source_id: string; location: string;
      title: string; raw_description: string; work_format: WorkFormat;
    }>();
    return JSON.stringify(rows.results.filter(row =>
      assessHiringLocation({
        sourceId: row.source_id, location: row.location, title: row.title,
        rawDescription: row.raw_description, workFormatHint: row.work_format
      }, getUserProfileConfig(row.user_id).candidateProfile.locationCountry).status === 'not_eligible'
    ).map(row => row.id));
  }

  async pruneMissingJobsForSource(sourceId: string, activeExternalIds: string[]): Promise<number> {
    if (activeExternalIds.length === 0) {
      return 0;
    }

    const activeSet = new Set(activeExternalIds);
    const rows = await this.database
      .prepare(
        `SELECT id, external_id FROM jobs
         WHERE source_id = ? AND status NOT IN ('saved', 'applied')`
      )
      .bind(sourceId)
      .all<{ id: string; external_id: string }>();

    const idsToDelete = rows.results
      .filter((row) => !activeSet.has(row.external_id))
      .map((row) => row.id);

    if (idsToDelete.length === 0) {
      return 0;
    }

    let deletedCount = 0;
    for (let offset = 0; offset < idsToDelete.length; offset += 50) {
      const chunk = idsToDelete.slice(offset, offset + 50);
      const placeholders = chunk.map(() => '?').join(', ');
      const res = await this.database
        .prepare(`DELETE FROM jobs WHERE id IN (${placeholders})`)
        .bind(...chunk)
        .run();
      deletedCount += res.meta?.changes ?? chunk.length;
    }

    return deletedCount;
  }

  async enqueueJob(
    jobId: string,
    priority: JobPriority,
    prefilterScore: number,
    resetForReanalysis = false
  ): Promise<void> {
    const queueId = globalThis.crypto.randomUUID();
    const priorityRank = toPriorityRank(priority);

    if (resetForReanalysis) {
      await this.database
        .prepare(
          `INSERT INTO analysis_queue (
            id, job_id, priority_rank, prefilter_score, attempts, status, next_retry_at, last_error
          ) VALUES (?, ?, ?, ?, 0, 'pending', datetime('now'), NULL)
          ON CONFLICT(job_id) DO UPDATE SET
            priority_rank = excluded.priority_rank,
            prefilter_score = excluded.prefilter_score,
            attempts = 0,
            status = 'pending',
            next_retry_at = datetime('now'),
            last_error = NULL,
            updated_at = datetime('now')`
        )
        .bind(queueId, jobId, priorityRank, prefilterScore)
        .run();
      return;
    }

    await this.database
      .prepare(
        `INSERT INTO analysis_queue (
          id, job_id, priority_rank, prefilter_score, status
        ) VALUES (?, ?, ?, ?, 'pending')
        ON CONFLICT(job_id) DO UPDATE SET
          priority_rank = excluded.priority_rank,
          prefilter_score = excluded.prefilter_score,
          updated_at = datetime('now')`
      )
      .bind(queueId, jobId, priorityRank, prefilterScore)
      .run();
  }

  async recoverStaleProcessingItems(staleAfterMinutes = 30): Promise<number> {
    const safeMinutes = Math.max(1, Math.floor(staleAfterMinutes));
    const result = await this.database
      .prepare(
        `UPDATE analysis_queue
         SET status = 'pending',
             last_error = COALESCE(last_error, 'Recovered from interrupted processing'),
             updated_at = datetime('now')
         WHERE status = 'processing'
           AND updated_at <= datetime('now', '-' || ? || ' minutes')`
      )
      .bind(safeMinutes)
      .run();

    return result.meta?.changes ?? 0;
  }

  async claimNextPendingBatch(limit: number): Promise<AnalysisQueueItem[]> {
    const selected = await this.database
      .prepare(
        `SELECT id, job_id, priority_rank, prefilter_score, attempts, max_attempts, status, next_retry_at, last_error
         FROM analysis_queue
         WHERE status = 'pending' AND next_retry_at <= datetime('now')
           AND job_id NOT IN (SELECT value FROM json_each(?))
         ORDER BY priority_rank ASC, prefilter_score DESC, created_at ASC
         LIMIT ?`
      )
      .bind(await this.geoBlockedJobIds(), limit)
      .all<{
        id: string;
        job_id: string;
        priority_rank: PriorityRank;
        prefilter_score: number;
        attempts: number;
        max_attempts: number;
        status: QueueItemStatus;
        next_retry_at: string;
        last_error: string | null;
      }>();

    const claimedItems: AnalysisQueueItem[] = [];
    for (const row of selected.results) {
      const updateResult = await this.database
        .prepare(
          `UPDATE analysis_queue
           SET status = 'processing',
               attempts = attempts + 1,
               updated_at = datetime('now')
           WHERE id = ? AND status = 'pending'`
        )
        .bind(row.id)
        .run();

      if ((updateResult.meta?.changes ?? 1) > 0) {
        claimedItems.push({
          id: row.id,
          jobId: row.job_id,
          priorityRank: row.priority_rank,
          prefilterScore: row.prefilter_score,
          attempts: row.attempts + 1,
          maxAttempts: row.max_attempts,
          status: 'processing',
          nextRetryAt: row.next_retry_at,
          lastError: row.last_error
        });
      }
    }

    return claimedItems;
  }

  async markCompleted(queueItemId: string): Promise<void> {
    await this.database
      .prepare(
        `UPDATE analysis_queue
         SET status = 'completed',
             last_error = NULL,
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(queueItemId)
      .run();
  }

  async scheduleRetry(
    queueItemId: string,
    errorMessage: string,
    retryDelaySeconds: number,
    preserveAttempts = false
  ): Promise<void> {
    const safeDelaySeconds = Math.max(0, Math.floor(retryDelaySeconds));
    const attemptsUpdate = preserveAttempts ? 'attempts = MAX(0, attempts - 1),' : '';
    await this.database
      .prepare(
        `UPDATE analysis_queue
         SET status = 'pending',
             ${attemptsUpdate}
             last_error = ?,
             next_retry_at = datetime('now', '+' || ? || ' seconds'),
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(errorMessage.slice(0, 1000), safeDelaySeconds, queueItemId)
      .run();
  }

  async releaseClaimWithoutAttemptPenalty(queueItemId: string, reason: string): Promise<void> {
    await this.database
      .prepare(
        `UPDATE analysis_queue
         SET status = 'pending',
             attempts = MAX(0, attempts - 1),
             last_error = ?,
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(reason.slice(0, 1000), queueItemId)
      .run();
  }

  async markFailedPermanently(queueItemId: string, errorMessage: string): Promise<void> {
    await this.database
      .prepare(
        `UPDATE analysis_queue
         SET status = 'failed',
             last_error = ?,
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(errorMessage.slice(0, 1000), queueItemId)
      .run();
  }

  async saveAnalysisResult(
    jobId: string,
    analysis: StructuredJobAnalysis,
    telemetry?: { providerName: string; modelName: string | null }
  ): Promise<void> {
    await this.database
      .prepare(
        `UPDATE jobs
         SET salary_min = ?,
             salary_max = ?,
             salary_currency = ?,
             salary_period = ?,
             salary_estimated = ?,
             ukraine_eligible = ?,
             required_technologies_json = ?,
             required_experience = ?,
             english_level = ?,
             skills_match_score = ?,
             hireability_score = ?,
             job_quality_score = ?,
             work_life_balance_score = ?,
             ai_analysis_json = ?,
             ai_provider = ?,
             ai_model = ?,
             status = 'analyzed',
             analyzed_at = datetime('now')
         WHERE id = ?`
      )
      .bind(
        analysis.salaryMin,
        analysis.salaryMax,
        analysis.salaryCurrency,
        analysis.salaryPeriod,
        analysis.salaryEstimated ? 1 : 0,
        analysis.ukraineEligible,
        JSON.stringify(analysis.requiredTechnologies),
        analysis.requiredExperience,
        analysis.englishRequirements,
        analysis.skillsMatchScore,
        analysis.hireabilityScore,
        analysis.jobQualityScore,
        analysis.workLifeBalanceScore,
        JSON.stringify(analysis),
        telemetry?.providerName ?? null,
        telemetry?.modelName ?? null,
        jobId
      )
      .run();
  }

  async recordAiProviderEvents(
    jobId: string | null,
    events: ReadonlyArray<{
      providerName: string;
      modelName: string | null;
      eventType: 'success' | 'error' | 'fallback' | 'deferred';
      errorKind: string | null;
      httpStatus: number | null;
      message: string | null;
    }>
  ): Promise<void> {
    if (events.length === 0) {
      return;
    }

    for (const event of events) {
      await this.database
        .prepare(
          `INSERT INTO ai_provider_events (
             id, job_id, provider_name, model_name, event_type, error_kind, http_status, message
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          crypto.randomUUID(),
          jobId,
          event.providerName,
          event.modelName,
          event.eventType,
          event.errorKind,
          event.httpStatus,
          event.message ? event.message.slice(0, 500) : null
        )
        .run();
    }
  }

  async markJobDismissedOrSaved(
    jobId: string,
    status: 'saved' | 'dismissed' | 'applied_manual'
  ): Promise<void> {
    await this.database
      .prepare(`UPDATE jobs SET status = ? WHERE id = ?`)
      .bind(status, jobId)
      .run();
  }

  async getRecentFeedbackSummary(limit = 15): Promise<string | null> {
    const rows = await this.database
      .prepare(
        `SELECT jf.action, jf.rejection_reason, j.title, j.company
         FROM job_feedback jf
         JOIN jobs j ON j.id = jf.job_id
         ORDER BY jf.created_at DESC
         LIMIT ?`
      )
      .bind(limit)
      .all<{
        action: string;
        rejection_reason: string | null;
        title: string;
        company: string;
      }>();

    if (rows.results.length === 0) {
      return null;
    }

    return rows.results
      .map((row) =>
        `${row.action}${row.rejection_reason ? ` (${row.rejection_reason})` : ''}: ${row.title} @ ${row.company}`
      )
      .join('; ');
  }

  async getActiveSuppressedPatterns(): Promise<SuppressedPattern[]> {
    const result = await this.database
      .prepare(`SELECT id, company_normalized, title_keywords_json FROM suppressed_patterns`)
      .all<{
        id: string;
        company_normalized: string | null;
        title_keywords_json: string;
      }>();

    const patterns: SuppressedPattern[] = [];
    for (const row of result.results) {
      try {
        const keywords = JSON.parse(row.title_keywords_json) as unknown;
        if (Array.isArray(keywords)) {
          patterns.push({
            id: row.id,
            companyNormalized: row.company_normalized,
            titleKeywords: keywords.filter((item): item is string => typeof item === 'string')
          });
        }
      } catch {
        continue;
      }
    }

    return patterns;
  }

  async getSetting(key: string): Promise<string | null> {
    const row = await this.database
      .prepare(`SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1`)
      .bind(key)
      .first<{ setting_value: string }>();
    return row?.setting_value ?? null;
  }

  async setSetting(key: string, value: string): Promise<void> {
    await this.database
      .prepare(
        `INSERT INTO app_settings (setting_key, setting_value, updated_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(setting_key) DO UPDATE SET
           setting_value = excluded.setting_value,
           updated_at = datetime('now')`
      )
      .bind(key, value)
      .run();
  }

  async getNotificationSettings(): Promise<NotificationSettings> {
    const raw = await this.getSetting('notification_settings');
    if (!raw) {
      return { ...DEFAULT_NOTIFICATION_SETTINGS };
    }
    try {
      const parsed = JSON.parse(raw) as Partial<NotificationSettings>;
      return {
        ...DEFAULT_NOTIFICATION_SETTINGS,
        ...parsed
      };
    } catch {
      return { ...DEFAULT_NOTIFICATION_SETTINGS };
    }
  }

  async updateNotificationSettings(
    patch: Partial<NotificationSettings>
  ): Promise<NotificationSettings> {
    const current = await this.getNotificationSettings();
    const updated: NotificationSettings = {
      ...current,
      ...patch
    };
    await this.setSetting('notification_settings', JSON.stringify(updated));
    return updated;
  }

  private mapAnalyzedRow(row: {
    id: string;
    title: string;
    company: string;
    source_id: string;
    user_id: string;
    location: string;
    raw_description: string;
    work_format: WorkFormat;
    original_url: string;
    canonical_url: string;
    category_priority: JobPriority;
    status: JobStatus;
    discovered_at: string;
    analyzed_at: string | null;
    contacts_json: string | null;
    ai_analysis_json: string;
    cover_letter_draft: string | null;
  }): AnalyzedJobView | null {
    try {
      const analysis = applyHiringLocationEvidence(JSON.parse(row.ai_analysis_json) as StructuredJobAnalysis,
        { sourceId: row.source_id, location: row.location, title: row.title,
          rawDescription: row.raw_description, workFormatHint: row.work_format },
        getUserProfileConfig(row.user_id).candidateProfile.locationCountry);
      const contacts: PublicContacts = row.contacts_json
        ? (JSON.parse(row.contacts_json) as PublicContacts)
        : { careerPageUrl: null, recruiterNames: [], contactEmails: [], publicContactLinks: [] };

      return {
        jobId: row.id,
        title: row.title,
        company: row.company,
        sourceId: row.source_id,
        originalUrl: row.original_url,
        canonicalUrl: row.canonical_url,
        categoryPriority: row.category_priority,
        status: row.status,
        discoveredAt: row.discovered_at,
        analyzedAt: row.analyzed_at,
        contacts,
        analysis,
        coverLetterDraft: row.cover_letter_draft
      };
    } catch {
      return null;
    }
  }

  async getAnalyzedJobViewById(jobId: string): Promise<AnalyzedJobView | null> {
    const row = await this.database
      .prepare(
        `SELECT id, title, company, source_id, user_id, location, raw_description, work_format, original_url, canonical_url,
                category_priority, status, discovered_at, analyzed_at,
                contacts_json, ai_analysis_json, cover_letter_draft
         FROM jobs
         WHERE id = ? AND ai_analysis_json IS NOT NULL
         LIMIT 1`
      )
      .bind(jobId)
      .first<{
        id: string;
        title: string;
        company: string;
        source_id: string;
        user_id: string;
        location: string;
        raw_description: string;
        work_format: WorkFormat;
        original_url: string;
        canonical_url: string;
        category_priority: JobPriority;
        status: JobStatus;
        discovered_at: string;
        analyzed_at: string | null;
        contacts_json: string | null;
        ai_analysis_json: string;
        cover_letter_draft: string | null;
      }>();

    return row ? this.mapAnalyzedRow(row) : null;
  }

  async saveCoverLetterDraft(jobId: string, draft: string): Promise<void> {
    await this.database
      .prepare(`UPDATE jobs SET cover_letter_draft = ? WHERE id = ?`)
      .bind(draft, jobId)
      .run();
  }

  async getRecentAnalyzedJobs(limit = 5, offset = 0): Promise<AnalyzedJobView[]> {
    const orderByClause = buildVacancyAttractivenessOrderBy();
    const rows = await this.database
      .prepare(
        `SELECT id, title, company, source_id, user_id, location, raw_description, work_format, original_url, canonical_url,
                category_priority, status, discovered_at, analyzed_at,
                contacts_json, ai_analysis_json, cover_letter_draft
         FROM jobs
         WHERE ai_analysis_json IS NOT NULL AND status != 'dismissed'
           AND id NOT IN (SELECT value FROM json_each(?))
         ORDER BY ${orderByClause}
         LIMIT ? OFFSET ?`
      )
      .bind(await this.geoBlockedJobIds(), limit, offset)
      .all<{
        id: string;
        title: string;
        company: string;
        source_id: string;
        user_id: string;
        location: string;
        raw_description: string;
        work_format: WorkFormat;
        original_url: string;
        canonical_url: string;
        category_priority: JobPriority;
        status: JobStatus;
        discovered_at: string;
        analyzed_at: string | null;
        contacts_json: string | null;
        ai_analysis_json: string;
        cover_letter_draft: string | null;
      }>();

    return rows.results
      .map((row) => this.mapAnalyzedRow(row))
      .filter((item): item is AnalyzedJobView => item !== null);
  }

  async getSavedJobs(limit = 5, offset = 0): Promise<AnalyzedJobView[]> {
    const orderByClause = buildVacancyAttractivenessOrderBy();
    const rows = await this.database
      .prepare(
        `SELECT id, title, company, source_id, user_id, location, raw_description, work_format, original_url, canonical_url,
                category_priority, status, discovered_at, analyzed_at,
                contacts_json, ai_analysis_json, cover_letter_draft
         FROM jobs
         WHERE status = 'saved' AND ai_analysis_json IS NOT NULL
         ORDER BY ${orderByClause}
         LIMIT ? OFFSET ?`
      )
      .bind(limit, offset)
      .all<{
        id: string;
        title: string;
        company: string;
        source_id: string;
        user_id: string;
        location: string;
        raw_description: string;
        work_format: WorkFormat;
        original_url: string;
        canonical_url: string;
        category_priority: JobPriority;
        status: JobStatus;
        discovered_at: string;
        analyzed_at: string | null;
        contacts_json: string | null;
        ai_analysis_json: string;
        cover_letter_draft: string | null;
      }>();

    return rows.results
      .map((row) => this.mapAnalyzedRow(row))
      .filter((item): item is AnalyzedJobView => item !== null);
  }

  async getVacanciesPage(
    filter: VacancyFilter = 'all',
    page = 1,
    pageSize = 5,
    userId = 'primary'
  ): Promise<PaginatedVacanciesResult> {
    let whereCondition: string;

    if (filter === 'saved') {
      whereCondition = `WHERE user_id = ? AND ai_analysis_json IS NOT NULL AND (status = 'saved' OR id IN (SELECT job_id FROM job_feedback WHERE action = 'save'))`;
    } else if (filter === 'new') {
      whereCondition = `WHERE user_id = ? AND ai_analysis_json IS NOT NULL AND status != 'dismissed' AND id NOT IN (SELECT job_id FROM job_feedback)`;
    } else if (filter === 'strong_match') {
      whereCondition = `WHERE user_id = ? AND ai_analysis_json IS NOT NULL AND status != 'dismissed' AND json_extract(ai_analysis_json, '$.overallRecommendation') = 'strong_match'`;
    } else if (filter === 'worth_applying') {
      whereCondition = `WHERE user_id = ? AND ai_analysis_json IS NOT NULL AND status != 'dismissed' AND json_extract(ai_analysis_json, '$.overallRecommendation') = 'worth_applying'`;
    } else {
      whereCondition = `WHERE user_id = ? AND ai_analysis_json IS NOT NULL AND status != 'dismissed'`;
    }

    const blocked = filter === 'saved' ? '[]' : await this.geoBlockedJobIds(userId);
    whereCondition += ' AND id NOT IN (SELECT value FROM json_each(?))';

    const countRow = await this.database
      .prepare(`SELECT COUNT(*) as total FROM jobs ${whereCondition}`)
      .bind(userId, blocked)
      .first<{ total: number }>();

    const totalCount = countRow?.total ?? 0;
    const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
    const targetPage = Math.min(Math.max(1, page), totalPages);
    const offset = (targetPage - 1) * pageSize;
    const orderByClause = buildVacancyAttractivenessOrderBy();

    const rows = await this.database
      .prepare(
        `SELECT id, title, company, source_id, user_id, location, raw_description, work_format, original_url, canonical_url,
                category_priority, status, discovered_at, analyzed_at,
                contacts_json, ai_analysis_json, cover_letter_draft
         FROM jobs
         ${whereCondition}
         ORDER BY ${orderByClause}
         LIMIT ? OFFSET ?`
      )
      .bind(userId, blocked, pageSize, offset)
      .all<{
        id: string;
        title: string;
        company: string;
        source_id: string;
        user_id: string;
        location: string;
        raw_description: string;
        work_format: WorkFormat;
        original_url: string;
        canonical_url: string;
        category_priority: JobPriority;
        status: JobStatus;
        discovered_at: string;
        analyzed_at: string | null;
        contacts_json: string | null;
        ai_analysis_json: string;
        cover_letter_draft: string | null;
      }>();

    const items = rows.results
      .map((row) => this.mapAnalyzedRow(row))
      .filter((item): item is AnalyzedJobView => item !== null);

    return {
      items,
      totalCount,
      page: targetPage,
      pageSize,
      totalPages,
      filter
    };
  }

  async getPendingInstantAlertJobs(settings: NotificationSettings): Promise<AnalyzedJobView[]> {
    if (!settings.instantAlertsEnabled) {
      return [];
    }

    const rows = await this.database
      .prepare(
        `SELECT j.id, j.title, j.company, j.source_id, j.user_id, j.location, j.raw_description, j.work_format, j.original_url, j.canonical_url,
                j.category_priority, j.status, j.discovered_at, j.analyzed_at,
                j.contacts_json, j.ai_analysis_json, j.cover_letter_draft
         FROM jobs j
         LEFT JOIN notification_logs nl
           ON nl.job_id = j.id AND nl.notification_type = 'instant'
         WHERE j.status = 'analyzed'
           AND j.ai_analysis_json IS NOT NULL
           AND j.category_priority = 'A'
           AND j.ukraine_eligible = 'eligible'
           AND j.id NOT IN (SELECT value FROM json_each(?))
           AND j.hireability_score >= ?
           AND j.skills_match_score >= ?
           AND j.job_quality_score >= ?
           AND nl.id IS NULL
         ORDER BY j.hireability_score DESC, j.skills_match_score DESC
         LIMIT 20`
      )
      .bind(
        await this.geoBlockedJobIds(),
        settings.instantMinHireabilityScore,
        settings.instantMinSkillsMatchScore,
        settings.instantMinJobQualityScore
      )
      .all<{
        id: string;
        title: string;
        company: string;
        source_id: string;
        user_id: string;
        location: string;
        raw_description: string;
        work_format: WorkFormat;
        original_url: string;
        canonical_url: string;
        category_priority: JobPriority;
        status: JobStatus;
        discovered_at: string;
        analyzed_at: string | null;
        contacts_json: string | null;
        ai_analysis_json: string;
        cover_letter_draft: string | null;
      }>();

    return rows.results
      .map((row) => this.mapAnalyzedRow(row))
      .filter((item): item is AnalyzedJobView => item !== null);
  }

  async getPendingDailyDigestJobs(settings: NotificationSettings): Promise<AnalyzedJobView[]> {
    const allowedPriorities: JobPriority[] = ['A'];
    if (settings.includePriorityB) {
      allowedPriorities.push('B');
    }
    if (settings.includePriorityC) {
      allowedPriorities.push('C');
    }
    const placeholders = allowedPriorities.map(() => '?').join(', ');
    const attractivenessOrderBy = buildVacancyAttractivenessOrderBy('j');

    const rows = await this.database
      .prepare(
        `SELECT j.id, j.title, j.company, j.source_id, j.user_id, j.location, j.raw_description, j.work_format, j.original_url, j.canonical_url,
                j.category_priority, j.status, j.discovered_at, j.analyzed_at,
                j.contacts_json, j.ai_analysis_json, j.cover_letter_draft
         FROM jobs j
         LEFT JOIN notification_logs nl_digest
           ON nl_digest.job_id = j.id AND nl_digest.notification_type = 'digest'
         LEFT JOIN notification_logs nl_instant
           ON nl_instant.job_id = j.id AND nl_instant.notification_type = 'instant'
         WHERE j.status IN ('analyzed', 'saved')
           AND j.ai_analysis_json IS NOT NULL
           AND j.category_priority IN (${placeholders})
           AND j.ukraine_eligible != 'not_eligible'
           AND j.id NOT IN (SELECT value FROM json_each(?))
           AND COALESCE(j.hireability_score, 0) >= 50
           AND COALESCE(j.skills_match_score, 0) >= 45
           AND json_extract(j.ai_analysis_json, '$.overallRecommendation') != 'reject'
           AND j.ai_analysis_json NOT LIKE '%"severity":"critical_mismatch"%'
           AND nl_digest.id IS NULL
           AND nl_instant.id IS NULL
         ORDER BY
           CASE j.category_priority WHEN 'A' THEN 1 WHEN 'B' THEN 2 ELSE 3 END ASC,
           ${attractivenessOrderBy}
         LIMIT ?`
      )
      .bind(...allowedPriorities, await this.geoBlockedJobIds(), settings.maxDigestJobs)
      .all<{
        id: string;
        title: string;
        company: string;
        source_id: string;
        user_id: string;
        location: string;
        raw_description: string;
        work_format: WorkFormat;
        original_url: string;
        canonical_url: string;
        category_priority: JobPriority;
        status: JobStatus;
        discovered_at: string;
        analyzed_at: string | null;
        contacts_json: string | null;
        ai_analysis_json: string;
        cover_letter_draft: string | null;
      }>();

    return rows.results
      .map((row) => this.mapAnalyzedRow(row))
      .filter((item): item is AnalyzedJobView => item !== null);
  }

  async recordNotificationSent(
    jobId: string,
    notificationType: 'instant' | 'digest',
    telegramMessageId: string | null
  ): Promise<void> {
    const id = globalThis.crypto.randomUUID();
    await this.database
      .prepare(
        `INSERT OR IGNORE INTO notification_logs (id, job_id, notification_type, telegram_message_id)
         VALUES (?, ?, ?, ?)`
      )
      .bind(id, jobId, notificationType, telegramMessageId)
      .run();

    if (notificationType === 'instant') {
      await this.database
        .prepare(`UPDATE jobs SET notified_instant_at = COALESCE(notified_instant_at, datetime('now')) WHERE id = ?`)
        .bind(jobId)
        .run();
    } else {
      await this.database
        .prepare(`UPDATE jobs SET included_in_digest_at = COALESCE(included_in_digest_at, datetime('now')) WHERE id = ?`)
        .bind(jobId)
        .run();
    }
  }

  async recordFeedbackIdempotent(params: {
    jobId: string;
    action: FeedbackAction;
    rejectionReason: RejectionReason | null;
    notes?: string | null;
  }): Promise<{ created: boolean; feedbackId: string }> {
    const existing = await this.database
      .prepare(
        `SELECT id FROM job_feedback
         WHERE job_id = ? AND action = ? AND COALESCE(rejection_reason, '') = COALESCE(?, '')
         LIMIT 1`
      )
      .bind(params.jobId, params.action, params.rejectionReason)
      .first<{ id: string }>();

    if (existing) {
      return { created: false, feedbackId: existing.id };
    }

    const feedbackId = globalThis.crypto.randomUUID();
    await this.database
      .prepare(
        `INSERT INTO job_feedback (id, job_id, action, rejection_reason, notes)
         VALUES (?, ?, ?, ?, ?)`
      )
      .bind(feedbackId, params.jobId, params.action, params.rejectionReason, params.notes ?? null)
      .run();

    if (params.action === 'save') {
      await this.markJobDismissedOrSaved(params.jobId, 'saved');
    } else if (params.action === 'not_suitable' || params.action === 'hide_similar') {
      await this.markJobDismissedOrSaved(params.jobId, 'dismissed');
    }

    if (params.action === 'hide_similar') {
      const job = await this.getJobById(params.jobId);
      if (job) {
        const companyNormalized = normalizeCompanyName(job.company) || null;
        const keywords = normalizeJobTitle(job.title)
          .split(' ')
          .filter((token) => token.length >= 3)
          .slice(0, 4);

        if (keywords.length > 0) {
          await this.database
            .prepare(
              `INSERT INTO suppressed_patterns (id, source_feedback_id, company_normalized, title_keywords_json)
               VALUES (?, ?, ?, ?)`
            )
            .bind(globalThis.crypto.randomUUID(), feedbackId, companyNormalized, JSON.stringify(keywords))
            .run();
        }
      }
    }

    return { created: true, feedbackId };
  }

  async getSystemStats(): Promise<SystemStatsSummary> {
    const counts = await this.database
      .prepare(
        `SELECT
           COUNT(*) as total_jobs,
           SUM(CASE WHEN ai_analysis_json IS NOT NULL THEN 1 ELSE 0 END) as analyzed_jobs,
           SUM(CASE WHEN status = 'queued_for_ai' THEN 1 ELSE 0 END) as queued_jobs,
           SUM(CASE WHEN status = 'saved' THEN 1 ELSE 0 END) as saved_jobs,
           SUM(CASE WHEN status = 'dismissed' THEN 1 ELSE 0 END) as dismissed_jobs,
           SUM(CASE WHEN category_priority = 'A' THEN 1 ELSE 0 END) as count_a,
           SUM(CASE WHEN category_priority = 'B' THEN 1 ELSE 0 END) as count_b,
           SUM(CASE WHEN category_priority = 'C' THEN 1 ELSE 0 END) as count_c
         FROM jobs`
      )
      .first<{
        total_jobs: number;
        analyzed_jobs: number | null;
        queued_jobs: number | null;
        saved_jobs: number | null;
        dismissed_jobs: number | null;
        count_a: number | null;
        count_b: number | null;
        count_c: number | null;
      }>();

    const notifCounts = await this.database
      .prepare(
        `SELECT
           SUM(CASE WHEN notification_type = 'instant' THEN 1 ELSE 0 END) as instant_count,
           SUM(CASE WHEN notification_type = 'digest' THEN 1 ELSE 0 END) as digest_count
         FROM notification_logs`
      )
      .first<{ instant_count: number | null; digest_count: number | null }>();

    return {
      totalJobs: counts?.total_jobs ?? 0,
      analyzedJobs: counts?.analyzed_jobs ?? 0,
      queuedForAiJobs: counts?.queued_jobs ?? 0,
      savedJobs: counts?.saved_jobs ?? 0,
      dismissedJobs: counts?.dismissed_jobs ?? 0,
      byPriority: {
        A: counts?.count_a ?? 0,
        B: counts?.count_b ?? 0,
        C: counts?.count_c ?? 0
      },
      instantNotificationsSent: notifCounts?.instant_count ?? 0,
      digestNotificationsSent: notifCounts?.digest_count ?? 0
    };
  }

  async getSystemStatus(): Promise<SystemStatusSummary> {
    const queueCounts = await this.database
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending_cnt,
           SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END) as processing_cnt,
           SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed_cnt
         FROM analysis_queue`
      )
      .first<{
        pending_cnt: number | null;
        processing_cnt: number | null;
        failed_cnt: number | null;
      }>();

    const sourceRows = await this.database
      .prepare(
        `SELECT id, name, is_enabled, last_run_at, last_success_at, consecutive_failures, last_error
         FROM sources
         ORDER BY name ASC`
      )
      .all<{
        id: string;
        name: string;
        is_enabled: number;
        last_run_at: string | null;
        last_success_at: string | null;
        consecutive_failures: number;
        last_error: string | null;
      }>();

    const lastRun = await this.database
      .prepare(
        `SELECT run_type, status, started_at, finished_at
         FROM task_runs
         ORDER BY started_at DESC
         LIMIT 1`
      )
      .first<{
        run_type: string;
        status: string;
        started_at: string;
        finished_at: string | null;
      }>();

    const sources: SourceHealthRow[] = sourceRows.results.map((row) => ({
      id: row.id,
      name: row.name,
      isEnabled: row.is_enabled === 1,
      lastRunAt: row.last_run_at,
      lastSuccessAt: row.last_success_at,
      consecutiveFailures: row.consecutive_failures,
      lastError: row.last_error
    }));

    return {
      pendingQueueCount: queueCounts?.pending_cnt ?? 0,
      processingQueueCount: queueCounts?.processing_cnt ?? 0,
      failedQueueCount: queueCounts?.failed_cnt ?? 0,
      sources,
      lastTaskRun: lastRun
        ? {
            runType: lastRun.run_type,
            status: lastRun.status,
            startedAt: lastRun.started_at,
            finishedAt: lastRun.finished_at
          }
        : null
    };
  }

  async claimTelegramUpdateId(updateId: number): Promise<boolean> {
    const key = `tg_update_${updateId}`;
    const result = await this.database
      .prepare(
        `INSERT OR IGNORE INTO app_settings (setting_key, setting_value, updated_at)
         VALUES (?, '1', datetime('now'))`
      )
      .bind(key)
      .run();

    return (result.meta?.changes ?? 0) > 0;
  }

  async acquireRunLock(lockKey: string, ttlSeconds = 900): Promise<string | null> {
    await this.expireStaleTaskRuns(Math.ceil(ttlSeconds / 60));
    const settingKey = `run_lock_${lockKey}`;
    const existing = await this.getSetting(settingKey);
    const nowMs = Date.now();

    if (existing) {
      try {
        const parsed = JSON.parse(existing) as { runId: string; expiresAtMs: number };
        if (parsed.expiresAtMs > nowMs) {
          return null;
        }
      } catch {
        return null;
      }
    }

    const runId = globalThis.crypto.randomUUID();
    const lockPayload = JSON.stringify({
      runId,
      expiresAtMs: nowMs + ttlSeconds * 1000
    });
    await this.setSetting(settingKey, lockPayload);

    await this.database
      .prepare(
        `INSERT INTO task_runs (id, run_type, status)
         VALUES (?, ?, 'running')`
      )
      .bind(runId, lockKey)
      .run();

    return runId;
  }

  async finishRunLock(
    lockKey: string,
    runId: string,
    params: {
      status: 'completed' | 'partial' | 'failed';
      jobsDiscovered: number;
      jobsQueued: number;
      jobsAnalyzed: number;
      notificationsSent: number;
      sourcesCount?: number;
      jobsFilteredIn?: number;
      jobsPruned?: number | null;
      errorsCount?: number;
      errorSummary: string | null;
    }
  ): Promise<TaskRunRecord | null> {
    await this.database
      .prepare(
        `UPDATE task_runs
         SET status = ?,
             jobs_discovered = ?,
             jobs_queued = ?,
             jobs_analyzed = ?,
             jobs_pruned = ?,
             notifications_sent = ?,
             sources_count = ?,
             jobs_filtered_in = ?,
             errors_count = ?,
             error_summary = ?,
             finished_at = datetime('now')
         WHERE id = ? AND status = 'running'`
      )
      .bind(
        params.status,
        params.jobsDiscovered,
        params.jobsQueued,
        params.jobsAnalyzed,
        params.jobsPruned ?? null,
        params.notificationsSent,
        metric(params.sourcesCount),
        metric(params.jobsFilteredIn),
        metric(params.errorsCount),
        params.errorSummary,
        runId
      )
      .run();

    const settingKey = `run_lock_${lockKey}`;
    const current = await this.getSetting(settingKey);
    if (current) {
      try {
        const parsed = JSON.parse(current) as { runId: string };
        if (parsed.runId === runId) {
          await this.database
            .prepare(`DELETE FROM app_settings WHERE setting_key = ?`)
            .bind(settingKey)
            .run();
        }
      } catch {
      }
    }

    return await this.getTaskRunById(runId);
  }

  async getTaskRunById(runId: string): Promise<TaskRunRecord | null> {
    const row = await this.database
      .prepare(
        `SELECT id, run_type, status, jobs_discovered, jobs_queued, jobs_analyzed,
                notifications_sent, sources_count, jobs_filtered_in, errors_count,
                error_summary, started_at, finished_at
         FROM task_runs
         WHERE id = ?`
      )
      .bind(runId)
      .first<{
        id: string;
        run_type: string;
        status: string;
        jobs_discovered: number;
        jobs_queued: number;
        jobs_analyzed: number;
        notifications_sent: number;
        sources_count: number;
        jobs_filtered_in: number;
        errors_count: number;
        error_summary: string | null;
        started_at: string;
        finished_at: string | null;
      }>();

    return row ? this.mapTaskRunRow(row) : null;
  }

  async getLastTaskRun(): Promise<TaskRunRecord | null> {
    await this.expireStaleTaskRuns(20);
    const row = await this.database
      .prepare(
        `SELECT id, run_type, status, jobs_discovered, jobs_queued, jobs_analyzed,
                notifications_sent, sources_count, jobs_filtered_in, errors_count,
                error_summary, started_at, finished_at
         FROM task_runs
         ORDER BY started_at DESC
         LIMIT 1`
      )
      .first<{
        id: string;
        run_type: string;
        status: string;
        jobs_discovered: number;
        jobs_queued: number;
        jobs_analyzed: number;
        notifications_sent: number;
        sources_count: number;
        jobs_filtered_in: number;
        errors_count: number;
        error_summary: string | null;
        started_at: string;
        finished_at: string | null;
      }>();

    return row ? this.mapTaskRunRow(row) : null;
  }

  async expireStaleTaskRuns(timeoutMinutes = 20): Promise<number> {
    const thresholdTimestamp = Math.floor(Date.now() / 1000) - timeoutMinutes * 60;
    const result = await this.database
      .prepare(
        `UPDATE task_runs
         SET status = 'failed',
             finished_at = datetime('now'),
             error_summary = 'Аварийное завершение (превышен таймаут выполнения)'
         WHERE status = 'running' AND unixepoch(started_at) < ?`
      )
      .bind(thresholdTimestamp)
      .run();

    const changedCount = result.meta?.changes ?? 0;
    if (changedCount > 0) {
      const lockKey = 'run_lock_collector_and_ai';
      const existing = await this.getSetting(lockKey);
      if (existing) {
        try {
          const parsed = JSON.parse(existing) as { runId: string };
          const activeRun = await this.getTaskRunById(parsed.runId);
          if (!activeRun || activeRun.status !== 'running') {
            await this.database
              .prepare(`DELETE FROM app_settings WHERE setting_key = ?`)
              .bind(lockKey)
              .run();
          }
        } catch {
          await this.database
            .prepare(`DELETE FROM app_settings WHERE setting_key = ?`)
            .bind(lockKey)
            .run();
        }
      }
    }

    return changedCount;
  }

  private mapTaskRunRow(row: {
    id: string;
    run_type: string;
    status: string;
    jobs_discovered: number;
    jobs_queued: number;
    jobs_analyzed: number;
    notifications_sent: number;
    sources_count?: number;
    jobs_filtered_in?: number;
    errors_count?: number;
    error_summary: string | null;
    started_at: string;
    finished_at: string | null;
  }): TaskRunRecord {
    return {
      id: row.id,
      runType: row.run_type,
      status: row.status as TaskRunRecord['status'],
      jobsDiscovered: metric(row.jobs_discovered),
      jobsQueued: metric(row.jobs_queued),
      jobsFilteredIn: metric(row.jobs_filtered_in),
      jobsAnalyzed: metric(row.jobs_analyzed),
      notificationsSent: metric(row.notifications_sent),
      sourcesCount: metric(row.sources_count),
      errorsCount: metric(row.errors_count),
      errorSummary: row.error_summary ?? null,
      startedAt: row.started_at,
      finishedAt: row.finished_at ?? null
    };
  }
}
