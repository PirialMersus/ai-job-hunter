import { errorMessage } from '../../utils/request.js';
export type FetchFunction = typeof fetch;

export async function fetchTextWithTimeout(
  url: string,
  fetchFn: FetchFunction = fetch,
  timeoutMs = 15000
): Promise<string> {
  const abortController = new AbortController();
  const timeoutHandle = setTimeout(() => abortController.abort(), timeoutMs);

  try {
    const response = await fetchFn(url, {
      method: 'GET',
      headers: {
        'User-Agent': 'ai-job-hunter/0.1',
        Accept: 'application/json, application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8'
      },
      signal: abortController.signal
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} from ${url}`);
    }

    return await response.text();
  } finally {
    clearTimeout(timeoutHandle);
  }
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
