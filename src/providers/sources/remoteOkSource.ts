import type { JobSourceAdapter } from '../../domain/interfaces.js';
import type { EmploymentType, RawDiscoveredJob } from '../../domain/types.js';
import { cleanHtmlToPlainText } from '../../utils/htmlCleaner.js';
import { fetchJsonWithTimeout, type FetchFunction } from './httpFetchHelper.js';

interface RemoteOkApiItem {
  id?: number | string;
  epoch?: number | string;
  date?: string;
  company?: string;
  position?: string;
  tags?: string[];
  description?: string;
  location?: string;
  salary_min?: number;
  salary_max?: number;
  url?: string;
  apply_url?: string;
}

export class RemoteOkSourceAdapter implements JobSourceAdapter {
  readonly sourceId = 'remoteok-api';
  readonly sourceName = 'Remote OK';
  readonly sourceType = 'api' as const;
  private readonly apiUrl: string;
  private readonly fetchFn: FetchFunction;

  constructor(options: { apiUrl?: string; fetchFn?: FetchFunction } = {}) {
    this.apiUrl = options.apiUrl ?? 'https://remoteok.com/api';
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async fetchLatestJobs(): Promise<RawDiscoveredJob[]> {
    const rawData = await fetchJsonWithTimeout<unknown>(this.apiUrl, this.fetchFn);
    if (!Array.isArray(rawData)) {
      throw new Error('Unexpected Remote OK API response shape: expected array');
    }

    const items = rawData.filter(
      (entry): entry is RemoteOkApiItem =>
        typeof entry === 'object' && entry !== null && 'position' in entry
    );

    const jobs: RawDiscoveredJob[] = [];
    for (const item of items) {
      const title = (item.position ?? '').trim();
      const jobUrl = (item.url ?? item.apply_url ?? '').trim();
      if (!title || !jobUrl) {
        continue;
      }

      let salaryTextHint: string | null = null;
      if (item.salary_min !== undefined && item.salary_max !== undefined && item.salary_min > 0 && item.salary_max > 0) {
        salaryTextHint = `$${item.salary_min} - $${item.salary_max}`;
      } else if (item.salary_min !== undefined && item.salary_min > 0) {
        salaryTextHint = `From $${item.salary_min}`;
      } else if (item.salary_max !== undefined && item.salary_max > 0) {
        salaryTextHint = `Up to $${item.salary_max}`;
      }

      const tagsList = Array.isArray(item.tags) ? item.tags.join(', ') : '';
      const cleanedBody = cleanHtmlToPlainText(item.description ?? '');
      const fullDescription = tagsList.length > 0 ? `${cleanedBody}\n\nTags: ${tagsList}` : cleanedBody;

      let publishedAt: string | null = null;
      if (item.date) {
        publishedAt = item.date;
      } else if (item.epoch) {
        const numericEpoch = Number(item.epoch);
        if (!Number.isNaN(numericEpoch) && numericEpoch > 0) {
          publishedAt = new Date(numericEpoch * 1000).toISOString();
        }
      }

      jobs.push({
        sourceId: this.sourceId,
        sourceName: this.sourceName,
        externalId: item.id !== undefined ? String(item.id) : jobUrl,
        originalUrl: jobUrl,
        title,
        company: (item.company ?? 'Unknown').trim() || 'Unknown',
        rawDescription: fullDescription,
        location: (item.location ?? 'Remote').trim() || 'Remote',
        workFormatHint: 'remote',
        employmentTypeHint: 'full_time' as EmploymentType,
        salaryTextHint,
        publishedAt
      });
    }

    return jobs;
  }
}
