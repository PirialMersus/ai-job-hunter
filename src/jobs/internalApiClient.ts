import type { GreenhouseCooldown } from './greenhouseCooldown.js';
import { withRequestDeadline } from '../utils/request.js';
import type {
  AnalysisQueueItem,
  JobPriority,
  PublicContacts,
  RawDiscoveredJob,
  StoredJobRecord,
  StructuredJobAnalysis,
  SuppressedPattern
} from '../domain/types.js';
import type { FetchFunction } from '../providers/sources/httpFetchHelper.js';

const RETRY = Symbol('retry');

export interface GeoBlockedDiscovery {
  userId: string;
  dedupeHash: string;
  job: RawDiscoveredJob;
}

export interface WorkerInternalApiClientConfig {
  baseUrl: string;
  internalApiSecret: string;
  fetchFn?: FetchFunction;
  timeoutMs?: number;
  maxRetries?: number;
}

export class WorkerInternalApiClient {
  private readonly baseUrl: string;
  private readonly internalApiSecret: string;
  private readonly fetchFn: FetchFunction;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;

  constructor(config: WorkerInternalApiClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.internalApiSecret = config.internalApiSecret.trim();
    this.fetchFn = config.fetchFn ?? fetch;
    this.timeoutMs = config.timeoutMs ?? 20000;
    this.maxRetries = Math.max(0, config.maxRetries ?? 2);
  }

  private async requestJson<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const totalAttempts = 1 + this.maxRetries;

    for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
      const result = await withRequestDeadline<T | typeof RETRY>(this.timeoutMs, async signal => {
        try {
          const response = await this.fetchFn(url, {
            method,
            headers: {
              Authorization: `Bearer ${this.internalApiSecret}`,
              'Content-Type': 'application/json'
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
            signal: signal
          });

          if (response.ok) {
            return (await response.json()) as T;
          }

          if (response.status >= 500 && attempt < totalAttempts) {
            await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
            return RETRY;
          }

          const errText = await response.text().catch(() => '');
          throw new Error(`Internal API ${method} ${path} failed with HTTP ${response.status}: ${errText.slice(0, 160)}`);
        } catch (error) {
          if (attempt < totalAttempts && !(error instanceof Error && error.message.includes('HTTP 4'))) {
            await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
            return RETRY;
          }
          throw error;
        }
      });
      if (result !== RETRY) return result;
    }

    throw new Error(`Internal API ${method} ${path} exhausted retries`);
  }

  async acquireRunLock(lockKey: string, ttlSeconds = 900): Promise<string | null> {
    const response = await this.fetchFn(`${this.baseUrl}/internal/runs/acquire`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.internalApiSecret}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ lockKey, ttlSeconds })
    });

    if (response.status === 409) {
      return null;
    }
    if (!response.ok) {
      throw new Error(`Failed to acquire run lock: HTTP ${response.status}`);
    }
    const payload = (await response.json()) as { acquired: boolean; runId?: string };
    return payload.acquired && payload.runId ? payload.runId : null;
  }

  async finishRunLock(params: {
    lockKey: string;
    runId: string;
    status: 'completed' | 'partial' | 'failed';
    jobsDiscovered: number;
    jobsQueued: number;
    jobsAnalyzed: number;
    notificationsSent: number;
    sourcesCount?: number;
    jobsFilteredIn?: number;
    jobsPruned?: number;
    errorsCount?: number;
    errorSummary: string | null;
  }): Promise<void> {
    await this.requestJson('POST', '/internal/runs/finish', params);
  }

  async pruneSourceJobs(
    sourceId: string,
    activeExternalIds: string[]
  ): Promise<{ deleted: number }> {
    return this.requestJson<{ deleted: number }>('POST', '/internal/jobs/prune-source', {
      sourceId,
      activeExternalIds
    });
  }

  async getSuppressedPatterns(): Promise<SuppressedPattern[]> {
    const res = await this.requestJson<{ patterns: SuppressedPattern[] }>(
      'GET',
      '/internal/patterns/suppressed'
    );
    return res.patterns;
  }

  async getFeedbackSummary(): Promise<string | null> {
    const res = await this.requestJson<{ summary: string | null }>(
      'GET',
      '/internal/feedback/summary'
    );
    return res.summary;
  }

  async getGreenhouseCooldown(): Promise<GreenhouseCooldown> {
    return this.requestJson<GreenhouseCooldown>('GET', '/internal/sources/greenhouse-cooldown');
  }

  async setGreenhouseCooldown(state: GreenhouseCooldown): Promise<void> {
    await this.requestJson('POST', '/internal/sources/greenhouse-cooldown', state);
  }

  async reportSourceStatus(params: {
    id: string;
    name: string;
    sourceType: string;
    endpointOrToken: string;
    success: boolean;
    errorMessage?: string;
  }): Promise<void> {
    await this.requestJson('POST', '/internal/sources/status', params);
  }

  async ingestJobsBatch(
    items: Array<{
      dedupeHash: string;
      canonicalUrl: string;
      contentHash: string;
      job: RawDiscoveredJob;
      priority: JobPriority;
      matchedCategoryLabel: string;
      prefilterScore: number;
      contacts: PublicContacts;
    }>,
    geoBlocked: GeoBlockedDiscovery[] = []
  ): Promise<{ inserted: number; updated: number }> {
    return await this.requestJson('POST', '/internal/jobs/ingest', { items, geoBlocked });
  }

  async claimPendingQueueBatch(limit: number): Promise<{
    recovered: number;
    items: AnalysisQueueItem[];
  }> {
    return await this.requestJson('POST', '/internal/queue/claim', { limit, staleMinutes: 30 });
  }

  async getJobById(jobId: string): Promise<StoredJobRecord | null> {
    try {
      const res = await this.requestJson<{ job: StoredJobRecord }>(
        'GET',
        `/internal/jobs/${encodeURIComponent(jobId)}`
      );
      return res.job;
    } catch (error) {
      if (error instanceof Error && error.message.includes('HTTP 404')) {
        return null;
      }
      throw error;
    }
  }

  async completeQueueItem(params: {
    queueItemId: string;
    jobId: string;
    analysis: StructuredJobAnalysis;
    providerName?: string;
    modelName?: string | null;
    events?: Array<{
      providerName: string;
      modelName: string | null;
      eventType: 'success' | 'error' | 'fallback' | 'deferred';
      errorKind: string | null;
      httpStatus: number | null;
      message: string | null;
    }>;
  }): Promise<void> {
    await this.requestJson('POST', '/internal/queue/complete', params);
  }

  async retryOrFailQueueItem(params: {
    queueItemId: string;
    mode: 'retry' | 'fail' | 'release';
    errorMessage: string;
    delaySeconds?: number;
    preserveAttempts?: boolean;
  }): Promise<void> {
    await this.requestJson('POST', '/internal/queue/retry', params);
  }

  async triggerInstantNotifications(): Promise<{ sent: number; failed: number }> {
    const res = await this.requestJson<{
      ok: boolean;
      summary: { sent: number; failed: number };
    }>('POST', '/internal/notifications/instant', {});
    return res.summary;
  }
}
