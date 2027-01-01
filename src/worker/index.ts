import { assessHiringLocation } from '../core/hiringLocation.js';
import { getUserProfileConfig, USER_PROFILES } from '../domain/candidateProfile.js';
import type { GeoBlockedDiscovery } from '../jobs/internalApiClient.js';
import type {
  JobPriority,
  PublicContacts,
  RawDiscoveredJob,
  StructuredJobAnalysis
} from '../domain/types.js';
import {
  DEFAULT_BOT_COMMANDS,
  TelegramBotHandler,
  type TelegramUpdate
} from '../providers/telegram/telegramBotHandler.js';
import { TelegramClient } from '../providers/telegram/telegramClient.js';
import { sendDailySearchReport } from './dailySearchReport.js';
import { isGreenhouseCooldown, noCooldown } from '../jobs/greenhouseCooldown.js';
import {
  sendDailyDigestIfDue,
  sendPendingInstantAlerts
} from '../providers/telegram/telegramNotifier.js';
import type { FetchFunction } from '../providers/sources/httpFetchHelper.js';
import { D1JobRepository, type D1DatabaseLike } from './d1Repository.js';

export interface WorkerEnv {
  DB: D1DatabaseLike;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_ALLOWED_USER_ID: string;
  OLEG_TELEGRAM_USER_ID?: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  INTERNAL_API_SECRET: string;
  GITHUB_TOKEN?: string;
  GITHUB_OWNER?: string;
  GITHUB_REPO?: string;
  GITHUB_WORKFLOW_ID?: string;
}

export interface WorkerScheduledEvent {
  cron: string;
  scheduledTime: number;
}

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;
const MAX_INTERNAL_BODY_BYTES = 1024 * 1024;
const MAX_INGEST_BATCH_SIZE = 15;

function constantTimeEqual(first: string, second: string): boolean {
  if (first.length === 0 || first.length !== second.length) {
    return false;
  }
  let diff = 0;
  for (let index = 0; index < first.length; index += 1) {
    diff |= first.charCodeAt(index) ^ second.charCodeAt(index);
  }
  return diff === 0;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

async function readLimitedJsonBody<T>(
  request: Request,
  maxBytes: number
): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader) {
    const declaredLength = Number.parseInt(contentLengthHeader, 10);
    if (!Number.isNaN(declaredLength) && declaredLength > maxBytes) {
      return { ok: false, response: jsonResponse({ error: 'Payload too large' }, 413) };
    }
  }

  const rawText = await request.text();
  if (new TextEncoder().encode(rawText).byteLength > maxBytes) {
    return { ok: false, response: jsonResponse({ error: 'Payload too large' }, 413) };
  }

  try {
    return { ok: true, data: JSON.parse(rawText) as T };
  } catch {
    return { ok: false, response: jsonResponse({ error: 'Invalid JSON body' }, 400) };
  }
}

function isAuthorizedInternalRequest(request: Request, env: WorkerEnv): boolean {
  const authHeader = request.headers.get('authorization') ?? '';
  if (!authHeader.startsWith('Bearer ')) {
    return false;
  }
  const token = authHeader.slice('Bearer '.length).trim();
  return constantTimeEqual(token, (env.INTERNAL_API_SECRET ?? '').trim());
}

export async function triggerGitHubCollectorWorkflow(
  env: WorkerEnv,
  fetchFn: FetchFunction = fetch,
  repository?: D1JobRepository,
  options?: { workflowId?: string; inputs?: Record<string, string> }
): Promise<{ triggered: boolean; httpStatus?: number; reason?: string }> {
  const token = (env.GITHUB_TOKEN ?? '').trim();
  const owner = (env.GITHUB_OWNER ?? '').trim();
  const repo = (env.GITHUB_REPO ?? '').trim();
  const workflowId = (options?.workflowId ?? env.GITHUB_WORKFLOW_ID ?? 'job-hunter.yml').trim();

  if (!token || !owner || !repo) {
    const result = {
      triggered: false,
      reason: 'GitHub dispatch env variables not configured'
    };
    if (repository) {
      await repository.setSetting(
        'last_github_dispatch_result',
        JSON.stringify({ ...result, workflowId, at: new Date().toISOString() })
      );
    }
    return result;
  }

  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(workflowId)}/dispatches`;
  const payload = options?.inputs ? { ref: 'main', inputs: options.inputs } : { ref: 'main' };
  const response = await fetchFn(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'ai-job-hunter-worker',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const errorBody = await response.text().catch(() => '');
    const shortError = errorBody.replace(/\s+/g, ' ').trim().slice(0, 300);
    const reason = `GitHub API HTTP ${response.status}${shortError ? `: ${shortError}` : ''}`;
    console.error('GitHub dispatch failed:', reason);
    const result = { triggered: false, httpStatus: response.status, reason };
    if (repository) {
      await repository.setSetting(
        'last_github_dispatch_result',
        JSON.stringify({ ...result, workflowId, at: new Date().toISOString() })
      );
    }
    return result;
  }

  const successResult = { triggered: true, httpStatus: response.status };
  console.log('GitHub dispatch succeeded:', JSON.stringify({ ...successResult, workflowId }));
  if (repository) {
    await repository.setSetting(
      'last_github_dispatch_result',
      JSON.stringify({ ...successResult, workflowId, at: new Date().toISOString() })
    );
  }
  return successResult;
}

export async function triggerGitHubQueueProcessorWorkflow(
  env: WorkerEnv,
  fetchFn: FetchFunction = fetch,
  repository?: D1JobRepository
): Promise<{ triggered: boolean; httpStatus?: number; reason?: string }> {
  if (repository) {
    const activeLockRaw = await repository.getSetting('run_lock_collector_and_ai');
    if (activeLockRaw) {
      try {
        const parsed = JSON.parse(activeLockRaw) as { expiresAtMs?: number };
        if (typeof parsed.expiresAtMs === 'number' && parsed.expiresAtMs > Date.now()) {
          const skippedResult = {
            triggered: false,
            reason: 'Skipped queue-processor dispatch: collector_and_ai run is already in progress'
          };
          await repository.setSetting(
            'last_github_dispatch_result',
            JSON.stringify({
              ...skippedResult,
              workflowId: 'queue-processor.yml',
              at: new Date().toISOString()
            })
          );
          return skippedResult;
        }
      } catch {
      }
    }
  }

  return await triggerGitHubCollectorWorkflow(env, fetchFn, repository, {
    workflowId: 'queue-processor.yml',
    inputs: { batch_size: '10' }
  });
}

export function createWorkerApp(options: { fetchFn?: FetchFunction } = {}) {
  const fetchFn: FetchFunction =
    options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));

  return {
    async fetch(request: Request, env: WorkerEnv): Promise<Response> {
      const url = new URL(request.url);
      const path = url.pathname;
      const method = request.method.toUpperCase();

      if (method === 'GET' && path === '/health') {
        return jsonResponse({ ok: true, service: 'ai-job-hunter-worker' }, 200);
      }

      const repository = new D1JobRepository(env.DB);

      if (method === 'POST' && path === '/telegram/webhook') {
        const secretHeader = (request.headers.get('x-telegram-bot-api-secret-token') ?? '').trim();
        if (!constantTimeEqual(secretHeader, (env.TELEGRAM_WEBHOOK_SECRET ?? '').trim())) {
          return jsonResponse({ error: 'Unauthorized webhook secret' }, 401);
        }

        const parsed = await readLimitedJsonBody<TelegramUpdate>(request, MAX_WEBHOOK_BODY_BYTES);
        if (!parsed.ok) {
          return parsed.response;
        }

        const update = parsed.data;
        if (typeof update.update_id === 'number') {
          const claimed = await repository.claimTelegramUpdateId(update.update_id);
          if (!claimed) {
            return jsonResponse({ ok: true, deduplicated: true }, 200);
          }
        }

        const telegramClient = new TelegramClient({
          botToken: env.TELEGRAM_BOT_TOKEN,
          fetchFn
        });
        const botHandler = new TelegramBotHandler({
          allowedUserId: env.TELEGRAM_ALLOWED_USER_ID,
          notifyAdminOnVisitor: true,
          userChatIds: {
            primary: env.TELEGRAM_ALLOWED_USER_ID,
            oleg: env.OLEG_TELEGRAM_USER_ID ?? 'REPLACE_WITH_OLEG_TELEGRAM_ID'
          },
          repository,
          telegramClient,
          onManualDispatchRequest: () =>
            triggerGitHubCollectorWorkflow(env, fetchFn, repository)
        });

        const result = await botHandler.handleUpdate(update);
        return jsonResponse({ ok: true, result }, 200);
      }

      if (path.startsWith('/internal/')) {
        if (!isAuthorizedInternalRequest(request, env)) {
          return jsonResponse({ error: 'Unauthorized internal request' }, 401);
        }

        if (method === 'POST' && path === '/internal/runs/acquire') {
          const parsed = await readLimitedJsonBody<{ lockKey?: string; ttlSeconds?: number }>(
            request,
            MAX_INTERNAL_BODY_BYTES
          );
          if (!parsed.ok) {
            return parsed.response;
          }
          const lockKey = parsed.data.lockKey ?? 'collector_and_ai';
          const runId = await repository.acquireRunLock(lockKey, parsed.data.ttlSeconds ?? 900);
          if (!runId) {
            return jsonResponse({ acquired: false }, 409);
          }
          return jsonResponse({ acquired: true, runId }, 200);
        }

        if (method === 'POST' && path === '/internal/runs/finish') {
          const parsed = await readLimitedJsonBody<{
            lockKey?: string;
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
          }>(request, MAX_INTERNAL_BODY_BYTES);
          if (!parsed.ok) {
            return parsed.response;
          }
          if (!parsed.data.runId) {
            return jsonResponse({ error: 'Missing runId' }, 400);
          }
          const finishedRun = await repository.finishRunLock(
            parsed.data.lockKey ?? 'collector_and_ai',
            parsed.data.runId,
            {
              status: parsed.data.status,
              jobsDiscovered: parsed.data.jobsDiscovered ?? 0,
              jobsQueued: parsed.data.jobsQueued ?? 0,
              jobsAnalyzed: parsed.data.jobsAnalyzed ?? 0,
              notificationsSent: parsed.data.notificationsSent ?? 0,
              sourcesCount: parsed.data.sourcesCount ?? 0,
              jobsFilteredIn: parsed.data.jobsFilteredIn ?? 0,
              jobsPruned: parsed.data.jobsPruned ?? null,
              errorsCount: parsed.data.errorsCount ?? 0,
              errorSummary: parsed.data.errorSummary ?? null
            }
          );

          return jsonResponse({ ok: true, run: finishedRun }, 200);
        }

        if (method === 'GET' && path === '/internal/patterns/suppressed') {
          const patterns = await repository.getActiveSuppressedPatterns();
          return jsonResponse({ patterns }, 200);
        }

        if (method === 'GET' && path === '/internal/feedback/summary') {
          const summary = await repository.getRecentFeedbackSummary(15);
          return jsonResponse({ summary }, 200);
        }

        if (path === '/internal/sources/greenhouse-cooldown') {
          const key = 'greenhouse_source_cooldown';
          if (method === 'GET') {
            const stored = await repository.getSetting(key);
            const state: unknown = stored ? JSON.parse(stored) : noCooldown;
            if (!isGreenhouseCooldown(state)) return jsonResponse({ error: 'Invalid stored cooldown' }, 500);
            return jsonResponse(state);
          }
          if (method === 'POST') {
            const parsed = await readLimitedJsonBody<unknown>(request, MAX_INTERNAL_BODY_BYTES);
            if (!parsed.ok) return parsed.response;
            if (!isGreenhouseCooldown(parsed.data)) {
              return jsonResponse({ error: 'Invalid Greenhouse cooldown' }, 400);
            }
            const { untilMs, failures } = parsed.data;
            await repository.setSetting(key, JSON.stringify({ untilMs, failures }));
            return jsonResponse({ ok: true });
          }
        }

        if (method === 'POST' && path === '/internal/sources/status') {
          const parsed = await readLimitedJsonBody<{
            id: string;
            name: string;
            sourceType: string;
            endpointOrToken: string;
            success: boolean;
            errorMessage?: string;
          }>(request, MAX_INTERNAL_BODY_BYTES);
          if (!parsed.ok) {
            return parsed.response;
          }
          if (!parsed.data.id || !parsed.data.name) {
            return jsonResponse({ error: 'Missing source id or name' }, 400);
          }
          await repository.ensureSourceRegistered({
            id: parsed.data.id,
            name: parsed.data.name,
            sourceType: parsed.data.sourceType ?? 'api',
            endpointOrToken: parsed.data.endpointOrToken ?? parsed.data.id
          });
          if (parsed.data.success) {
            await repository.recordSourceRunSuccess(parsed.data.id);
          } else {
            await repository.recordSourceRunFailure(
              parsed.data.id,
              parsed.data.errorMessage ?? 'Unknown source error'
            );
          }
          return jsonResponse({ ok: true }, 200);
        }

        if (method === 'POST' && path === '/internal/jobs/ingest') {
          const parsed = await readLimitedJsonBody<{
            items: Array<{
              userId?: string;
              dedupeHash: string;
              canonicalUrl: string;
              contentHash: string;
              job: RawDiscoveredJob;
              priority: JobPriority;
              matchedCategoryLabel: string;
              prefilterScore: number;
              contacts: PublicContacts;
            }>;
            geoBlocked?: GeoBlockedDiscovery[];
          }>(request, MAX_INTERNAL_BODY_BYTES);
          if (!parsed.ok) {
            return parsed.response;
          }
          if (!Array.isArray(parsed.data.items) || parsed.data.items.length > MAX_INGEST_BATCH_SIZE) {
            return jsonResponse(
              { error: `items must be an array of at most ${MAX_INGEST_BATCH_SIZE} items` },
              400
            );
          }

          const blocked = parsed.data.geoBlocked ?? [];
          if (!Array.isArray(blocked) || blocked.length > MAX_INGEST_BATCH_SIZE ||
              blocked.some(item => {
                const profile = item && typeof item.userId === 'string' && Object.hasOwn(USER_PROFILES, item.userId) ? USER_PROFILES[item.userId] : undefined;
                const job = item?.job;
                return !profile || !job || typeof item.dedupeHash !== 'string' ||
                  typeof job.sourceId !== 'string' || typeof job.title !== 'string' ||
                  typeof job.rawDescription !== 'string' || typeof job.location !== 'string' ||
                  !['remote', 'hybrid', 'office', 'unknown'].includes(job.workFormatHint) ||
                  assessHiringLocation(job, profile.candidateProfile.locationCountry).status !== 'not_eligible';
              })) {
            return jsonResponse({ error: 'Invalid geographic restriction updates' }, 400);
          }
          for (const item of blocked) {
            await repository.updateBlockedHiringLocation(item);
          }

          let inserted = 0;
          let updated = 0;
          const registeredSources = new Set<string>();
          for (const item of parsed.data.items) {
            const userId = item.userId ?? 'primary';
            const profile = getUserProfileConfig(userId);
            if (assessHiringLocation(item.job, profile.candidateProfile.locationCountry).status === 'not_eligible') {
              await repository.updateBlockedHiringLocation({ userId, dedupeHash: item.dedupeHash, job: item.job });
              continue;
            }
            if (!registeredSources.has(item.job.sourceId)) {
              await repository.ensureSourceRegistered({
                id: item.job.sourceId,
                name: item.job.sourceName,
                sourceType: 'api',
                endpointOrToken: item.job.sourceId
              });
              registeredSources.add(item.job.sourceId);
            }
            const res = await repository.upsertJobFromDiscovery(item);
            if (res.isNew) {
              inserted += 1;
            } else {
              updated += 1;
            }
          }
          return jsonResponse({ ok: true, inserted, updated }, 200);
        }

        if (method === 'POST' && path === '/internal/jobs/prune-source') {
          const parsed = await readLimitedJsonBody<{
            sourceId: string;
            activeExternalIds: string[];
          }>(request, MAX_INTERNAL_BODY_BYTES);
          if (!parsed.ok) {
            return parsed.response;
          }
          if (
            typeof parsed.data.sourceId !== 'string' ||
            parsed.data.sourceId.trim().length === 0 ||
            !Array.isArray(parsed.data.activeExternalIds)
          ) {
            return jsonResponse({ error: 'sourceId and activeExternalIds are required' }, 400);
          }
          const deleted = await repository.pruneMissingJobsForSource(
            parsed.data.sourceId.trim(),
            parsed.data.activeExternalIds
          );
          return jsonResponse({ ok: true, deleted }, 200);
        }

        if (method === 'POST' && path === '/internal/queue/claim') {
          const parsed = await readLimitedJsonBody<{ limit?: number; staleMinutes?: number }>(
            request,
            MAX_INTERNAL_BODY_BYTES
          );
          if (!parsed.ok) {
            return parsed.response;
          }
          const recovered = await repository.recoverStaleProcessingItems(parsed.data.staleMinutes ?? 30);
          const items = await repository.claimNextPendingBatch(
            Math.min(50, Math.max(1, parsed.data.limit ?? 10))
          );
          return jsonResponse({ recovered, items }, 200);
        }

        if (method === 'GET' && path.startsWith('/internal/jobs/')) {
          const jobId = decodeURIComponent(path.slice('/internal/jobs/'.length));
          if (!jobId) {
            return jsonResponse({ error: 'Missing jobId' }, 400);
          }
          const job = await repository.getJobById(jobId);
          if (!job) {
            return jsonResponse({ error: 'Job not found' }, 404);
          }
          return jsonResponse({ job }, 200);
        }

        if (method === 'POST' && path === '/internal/queue/complete') {
          const parsed = await readLimitedJsonBody<{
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
          }>(request, MAX_INTERNAL_BODY_BYTES);
          if (!parsed.ok) {
            return parsed.response;
          }
          if (!parsed.data.queueItemId || !parsed.data.jobId || !parsed.data.analysis) {
            return jsonResponse({ error: 'Missing required completion fields' }, 400);
          }
          const telemetry = parsed.data.providerName
            ? { providerName: parsed.data.providerName, modelName: parsed.data.modelName ?? null }
            : undefined;
          await repository.saveAnalysisResult(parsed.data.jobId, parsed.data.analysis, telemetry);
          if (Array.isArray(parsed.data.events) && parsed.data.events.length > 0) {
            await repository.recordAiProviderEvents(parsed.data.jobId, parsed.data.events);
          }
          await repository.markCompleted(parsed.data.queueItemId);
          return jsonResponse({ ok: true }, 200);
        }

        if (method === 'POST' && path === '/internal/queue/retry') {
          const parsed = await readLimitedJsonBody<{
            queueItemId: string;
            mode: 'retry' | 'fail' | 'release';
            errorMessage: string;
            delaySeconds?: number;
            preserveAttempts?: boolean;
          }>(request, MAX_INTERNAL_BODY_BYTES);
          if (!parsed.ok) {
            return parsed.response;
          }
          if (!parsed.data.queueItemId) {
            return jsonResponse({ error: 'Missing queueItemId' }, 400);
          }
          if (parsed.data.mode === 'fail') {
            await repository.markFailedPermanently(parsed.data.queueItemId, parsed.data.errorMessage);
          } else if (parsed.data.mode === 'release') {
            await repository.releaseClaimWithoutAttemptPenalty(
              parsed.data.queueItemId,
              parsed.data.errorMessage
            );
          } else {
            await repository.scheduleRetry(
              parsed.data.queueItemId,
              parsed.data.errorMessage,
              parsed.data.delaySeconds ?? 300,
              parsed.data.preserveAttempts ?? false
            );
          }
          return jsonResponse({ ok: true }, 200);
        }

        if (method === 'POST' && path === '/internal/notifications/instant') {
          const telegramClient = new TelegramClient({
            botToken: env.TELEGRAM_BOT_TOKEN,
            fetchFn
          });
          const summary = await sendPendingInstantAlerts(
            repository,
            telegramClient,
            env.TELEGRAM_ALLOWED_USER_ID
          );
          return jsonResponse({ ok: true, summary }, 200);
        }

        if (method === 'POST' && path === '/internal/telegram/set_commands') {
          const telegramClient = new TelegramClient({
            botToken: env.TELEGRAM_BOT_TOKEN,
            fetchFn
          });
          const success = await telegramClient.setMyCommands(DEFAULT_BOT_COMMANDS);
          return jsonResponse({ ok: success }, 200);
        }

        return jsonResponse({ error: 'Internal endpoint not found' }, 404);
      }

      return jsonResponse({ error: 'Not found' }, 404);
    },

    async scheduled(
      event: WorkerScheduledEvent,
      env: WorkerEnv,
      ctx: WorkerExecutionContext
    ): Promise<void> {
      const repository = new D1JobRepository(env.DB);
      const telegramClient = new TelegramClient({
        botToken: env.TELEGRAM_BOT_TOKEN,
        fetchFn
      });

      const task = (async () => {
        if (event.cron === '0 6,7 * * *') {
          try {
            await sendDailyDigestIfDue(repository, telegramClient, env.TELEGRAM_ALLOWED_USER_ID);
          } catch (error) {
            console.error('Daily digest cron failed:', error instanceof Error ? error.message : String(error));
          }
          try {
            await sendPendingInstantAlerts(repository, telegramClient, env.TELEGRAM_ALLOWED_USER_ID);
          } catch (error) {
            console.error('Instant alerts cron failed:', error instanceof Error ? error.message : String(error));
          }
          return;
        }

        if (event.cron === '*/30 * * * *') {
          ctx.waitUntil(sendDailySearchReport(env.DB, new TelegramClient({
            botToken: env.TELEGRAM_BOT_TOKEN, fetchFn, maxRetries: 0
          }), env.TELEGRAM_ALLOWED_USER_ID, event.scheduledTime).catch(err => {
            console.error('Daily search report failed:', err instanceof Error ? err.message : String(err));
          }));
          try {
            await triggerGitHubQueueProcessorWorkflow(env, fetchFn, repository);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.error('GitHub queue-processor dispatch failed:', message);
            await repository
              .setSetting(
                'last_github_dispatch_result',
                JSON.stringify({
                  triggered: false,
                  workflowId: 'queue-processor.yml',
                  reason: message,
                  at: new Date().toISOString()
                })
              )
              .catch(() => undefined);
          }
          return;
        }

        try {
          await triggerGitHubCollectorWorkflow(env, fetchFn, repository);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.error('GitHub workflow dispatch failed:', message);
          await repository
            .setSetting(
              'last_github_dispatch_result',
              JSON.stringify({ triggered: false, reason: message, at: new Date().toISOString() })
            )
            .catch(() => undefined);
        }
        try {
          await sendDailyDigestIfDue(repository, telegramClient, env.TELEGRAM_ALLOWED_USER_ID);
        } catch (error) {
          console.error('Fallback daily digest failed:', error instanceof Error ? error.message : String(error));
        }
        try {
          await sendPendingInstantAlerts(repository, telegramClient, env.TELEGRAM_ALLOWED_USER_ID);
        } catch (error) {
          console.error('Instant alerts failed:', error instanceof Error ? error.message : String(error));
        }
      })();

      ctx.waitUntil(task);
    }
  };
}

export default createWorkerApp();
