import type { JobSourceAdapter } from '../../domain/interfaces.js';
import type { EmploymentType, RawDiscoveredJob } from '../../domain/types.js';
import { cleanHtmlToPlainText } from '../../utils/htmlCleaner.js';
import { fetchJsonWithTimeout, type FetchFunction } from './httpFetchHelper.js';

interface ArbeitnowApiItem {
  slug?: string;
  company_name?: string;
  title?: string;
  description?: string;
  remote?: boolean;
  url?: string;
  job_types?: string[];
  location?: string;
  created_at?: number;
}

interface ArbeitnowApiResponse {
  data?: ArbeitnowApiItem[];
}

function mapArbeitnowEmploymentType(jobTypes: string[] | undefined): EmploymentType {
  const joined = (jobTypes ?? []).join(' ').toLowerCase();
  if (joined.includes('part')) {
    return 'part_time';
  }
  if (joined.includes('contract') || joined.includes('freelance')) {
    return 'contract';
  }
  if (joined.includes('full')) {
    return 'full_time';
  }
  return 'unknown';
}

export class ArbeitnowSourceAdapter implements JobSourceAdapter {
  readonly sourceId = 'arbeitnow-remote';
  readonly sourceName = 'Arbeitnow API';
  readonly sourceType = 'api' as const;
  private readonly apiUrl: string;
  private readonly fetchFn: FetchFunction;

  constructor(options: { apiUrl?: string; fetchFn?: FetchFunction } = {}) {
    this.apiUrl = options.apiUrl ?? 'https://www.arbeitnow.com/api/job-board-api?remote=true';
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async fetchLatestJobs(): Promise<RawDiscoveredJob[]> {
    const payload = await fetchJsonWithTimeout<ArbeitnowApiResponse>(this.apiUrl, this.fetchFn);
    if (!Array.isArray(payload.data)) {
      throw new Error('Unexpected Arbeitnow API response shape: missing data array');
    }

    const jobs: RawDiscoveredJob[] = [];
    for (const item of payload.data) {
      if (!item.title || !item.url) {
        continue;
      }

      jobs.push({
        sourceId: this.sourceId,
        sourceName: this.sourceName,
        externalId: item.slug ?? item.url,
        originalUrl: item.url,
        title: item.title.trim(),
        company: (item.company_name ?? 'Unknown').trim() || 'Unknown',
        rawDescription: cleanHtmlToPlainText(item.description ?? ''),
        location: (item.location ?? 'Remote').trim() || 'Remote',
        workFormatHint: item.remote === true ? 'remote' : 'unknown',
        employmentTypeHint: mapArbeitnowEmploymentType(item.job_types),
        salaryTextHint: null,
        publishedAt:
          typeof item.created_at === 'number'
            ? new Date(item.created_at * 1000).toISOString()
            : null
      });
    }

    return jobs;
  }
}
