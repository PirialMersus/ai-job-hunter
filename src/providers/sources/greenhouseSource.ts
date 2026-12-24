import type { JobSourceAdapter } from '../../domain/interfaces.js';
import type { RawDiscoveredJob, WorkFormat } from '../../domain/types.js';
import { cleanHtmlToPlainText } from '../../utils/htmlCleaner.js';
import { fetchJsonWithTimeout, type FetchFunction } from './httpFetchHelper.js';

interface GreenhouseJobItem {
  id?: number | string;
  title?: string;
  absolute_url?: string;
  location?: { name?: string };
  content?: string;
  updated_at?: string;
}

interface GreenhouseBoardResponse {
  jobs?: GreenhouseJobItem[];
}

function detectGreenhouseWorkFormat(locationName: string, description: string): WorkFormat {
  const combined = `${locationName} ${description}`;
  if (/\bremote\b/i.test(combined)) {
    return 'remote';
  }
  if (/\bhybrid\b/i.test(combined)) {
    return 'hybrid';
  }
  if (locationName.trim().length > 0) {
    return 'office';
  }
  return 'unknown';
}

export class GreenhouseSourceAdapter implements JobSourceAdapter {
  readonly sourceId: string;
  readonly sourceName: string;
  readonly sourceType = 'greenhouse' as const;
  private readonly boardToken: string;
  private readonly companyDisplayName: string;
  private readonly fetchFn: FetchFunction;

  constructor(options: {
    boardToken: string;
    companyDisplayName: string;
    fetchFn?: FetchFunction;
  }) {
    this.boardToken = options.boardToken;
    this.companyDisplayName = options.companyDisplayName;
    this.sourceId = `greenhouse-${options.boardToken}`;
    this.sourceName = `Greenhouse (${options.companyDisplayName})`;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async fetchLatestJobs(): Promise<RawDiscoveredJob[]> {
    const url = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(this.boardToken)}/jobs?content=true`;
    const payload = await fetchJsonWithTimeout<GreenhouseBoardResponse>(url, this.fetchFn);
    if (!Array.isArray(payload.jobs)) {
      throw new Error(`Unexpected Greenhouse API response for ${this.boardToken}`);
    }

    const jobs: RawDiscoveredJob[] = [];
    for (const item of payload.jobs) {
      if (!item.title || !item.absolute_url) {
        continue;
      }

      const locationName = (item.location?.name ?? 'Unknown').trim() || 'Unknown';
      const plainDescription = cleanHtmlToPlainText(item.content ?? '');

      jobs.push({
        sourceId: this.sourceId,
        sourceName: this.sourceName,
        externalId: item.id !== undefined ? String(item.id) : item.absolute_url,
        originalUrl: item.absolute_url,
        title: item.title.trim(),
        company: this.companyDisplayName,
        rawDescription: plainDescription,
        location: locationName,
        workFormatHint: detectGreenhouseWorkFormat(item.location?.name ?? '', plainDescription),
        employmentTypeHint: 'full_time',
        salaryTextHint: null,
        publishedAt: item.updated_at ?? null
      });
    }

    return jobs;
  }
}
