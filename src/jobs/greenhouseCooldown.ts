// src/jobs/greenhouseCooldown.ts
import type { JobSourceAdapter } from '../domain/interfaces.js';
import { SourceRateLimitError } from '../providers/sources/httpFetchHelper.js';

export interface GreenhouseCooldown {
  untilMs: number;
  failures: number;
}

export interface SourceTiming {
  now(): number;
  random(): number;
  sleep(ms: number): Promise<void>;
}

export const defaultSourceTiming: SourceTiming = {
  now: Date.now,
  random: Math.random,
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms))
};

export const noCooldown: GreenhouseCooldown = { untilMs: 0, failures: 0 };
const MAX_DATE_MS = 8_640_000_000_000_000;
const MAX_WAIT_MS = 25_000;
const REQUEST_GAP_MS = 1000;

export function isGreenhouseCooldown(value: unknown): value is GreenhouseCooldown {
  const state = value as Partial<GreenhouseCooldown> | null;
  return !!state &&
    Number.isSafeInteger(state.untilMs) && state.untilMs! >= 0 && state.untilMs! <= MAX_DATE_MS &&
    Number.isSafeInteger(state.failures) && state.failures! >= 0 && state.failures! <= 5 &&
    (state.untilMs === 0) === (state.failures === 0);
}

export function retryAfterDelayMs(value: string | null, now: number): number | null {
  const text = value?.trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const ms = Number(text) * 1000;
    return Math.min(ms, MAX_DATE_MS - now);
  }
  if (!/[a-z]{3}/i.test(text)) return null;
  const date = Date.parse(text);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

export function nextCooldown(
  previous: GreenhouseCooldown,
  retryAfter: string | null,
  timing: SourceTiming
): GreenhouseCooldown {
  const now = timing.now();
  const failures = Math.min(5, previous.failures + 1);
  const fallback = Math.min(300_000, 20_000 * 2 ** (failures - 1));
  const requested = retryAfterDelayMs(retryAfter, now);
  const delay = requested === null
    ? Math.min(300_000, fallback + Math.floor(timing.random() * 5_000))
    : Math.max(1000, requested);
  return { untilMs: now + delay, failures };
}

interface SourcePass {
  sources: JobSourceAdapter[];
  consider(source: JobSourceAdapter): void;
  collect(source: JobSourceAdapter): Promise<void>;
  fail(source: JobSourceAdapter, error: unknown): Promise<void>;
  load(): Promise<GreenhouseCooldown>;
  save(state: GreenhouseCooldown): Promise<void>;
  timing: SourceTiming;
}

export async function collectWithGreenhouseCooldown(pass: SourcePass): Promise<void> {
  let cooldown = noCooldown;
  let storageFailed = false;
  let lastGreenhouseAttempt = -Infinity;
  const deferred: Array<{ source: JobSourceAdapter; error?: SourceRateLimitError }> = [];
  const greenhouse = (source: JobSourceAdapter) => source.sourceType === 'greenhouse';

  if (pass.sources.some(greenhouse)) {
    try {
      const stored = await pass.load();
      if (!isGreenhouseCooldown(stored)) throw new Error('Invalid stored cooldown');
      cooldown = stored;
    } catch {
      storageFailed = true;
    }
  }

  const attempt = async (source: JobSourceAdapter): Promise<SourceRateLimitError | null> => {
    if (greenhouse(source)) {
      const gap = lastGreenhouseAttempt + REQUEST_GAP_MS - pass.timing.now();
      if (gap > 0) await pass.timing.sleep(gap);
      lastGreenhouseAttempt = pass.timing.now();
    }
    try {
      await pass.collect(source);
    } catch (error) {
      if (greenhouse(source) && error instanceof SourceRateLimitError) {
        cooldown = nextCooldown(cooldown, error.retryAfter, pass.timing);
        try {
          await pass.save(cooldown);
        } catch {
          storageFailed = true;
        }
        return error;
      }
      await pass.fail(source, error);
      return null;
    }

    if (greenhouse(source) && cooldown.failures > 0) {
      cooldown = noCooldown;
      try {
        await pass.save(cooldown);
      } catch {
        storageFailed = true;
      }
    }
    return null;
  };

  for (const source of pass.sources) {
    pass.consider(source);
    if (greenhouse(source) &&
        (storageFailed || deferred.length > 0 || pass.timing.now() < cooldown.untilMs)) {
      deferred.push({ source });
      continue;
    }
    const error = await attempt(source);
    if (error) deferred.push({ source, error });
  }

  if (deferred.length === 0) return;
  const remaining = Math.max(0, cooldown.untilMs - pass.timing.now());
  if (!storageFailed && remaining <= MAX_WAIT_MS) {
    if (remaining > 0) await pass.timing.sleep(remaining);
    while (deferred.length > 0 && !storageFailed && pass.timing.now() >= cooldown.untilMs) {
      const entry = deferred[0]!;
      const error = await attempt(entry.source);
      if (error) {
        deferred[0] = { source: entry.source, error };
        break;
      }
      deferred.shift();
    }
  }

  for (const entry of deferred) {
    const reason = storageFailed
      ? 'Greenhouse: отложен, хранилище паузы недоступно'
      : (entry.error ? 'HTTP 429: повтор отложен до ' : 'Отложен из-за HTTP 429 до ') +
        new Date(cooldown.untilMs).toISOString();
    await pass.fail(entry.source, new Error(reason, { cause: entry.error }));
  }
}
