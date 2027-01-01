// src/providers/sources/httpFetchHelper.ts
import { errorMessage, withRequestDeadline } from '../../utils/request.js';
export type FetchFunction = typeof fetch;

export class SourceRateLimitError extends Error {
  constructor(readonly url: string, readonly retryAfter: string | null) {
    super(`HTTP 429 from ${url}`);
  }
}

export class SourceReadTimeout extends Error {
  constructor(readonly timeoutMs: number, cause: unknown) {
    super(`Source GET deadline exceeded (${timeoutMs} ms)`, { cause });
  }
}

export async function fetchTextWithTimeout(
  url: string,
  fetchFn: FetchFunction = fetch,
  timeoutMs = 15000
): Promise<string> {
  return withRequestDeadline(timeoutMs, async signal => {
    try {
      const response = await fetchFn(url, {
        method: 'GET',
        headers: {
          'User-Agent': 'ai-job-hunter/0.1',
          Accept: 'application/json, application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8'
        },
        signal
      });

      if (response.status === 429) {
        throw new SourceRateLimitError(url, response.headers.get('Retry-After'));
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} from ${url}`);
      }

      return await response.text();
    } catch (error) {
      if (signal.aborted) throw new SourceReadTimeout(timeoutMs, error);
      throw error;
    }
  });
}

export async function fetchJsonWithTimeout<T>(
  url: string,
  fetchFn: FetchFunction = fetch,
  timeoutMs = 15000
): Promise<T> {
  const rawText = await fetchTextWithTimeout(url, fetchFn, timeoutMs);
  if (!rawText || rawText.trim().length === 0) {
    throw new Error(`Empty response body from ${url}`);
  }

  try {
    return JSON.parse(rawText) as T;
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(`Invalid JSON from ${url}: ${message}`);
  }
}
