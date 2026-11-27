import type { JobSourceAdapter } from '../../domain/interfaces.js';
import type { EmploymentType, RawDiscoveredJob } from '../../domain/types.js';
import { cleanHtmlToPlainText } from '../../utils/htmlCleaner.js';
import { fetchJsonWithTimeout, type FetchFunction } from './httpFetchHelper.js';

interface RemotiveApiItem {
  id?: number | string;
  url?: string;
  title?: string;
  company_name?: string;
  job_type?: string;
  publication_date?: string;
  candidate_required_location?: string;
  salary?: string;
  description?: string;
}

interface RemotiveApiResponse {
  jobs?: RemotiveApiItem[];
}

function mapRemotiveEmploymentType(jobType: string | undefined): EmploymentType {
  const lower = (jobType ?? '').toLowerCase();
  if (lower.includes('part')) {
    return 'part_time';
  }
  if (lower.includes('contract')) {
    return 'contract';
  }
  if (lower.includes('freelance')) {
    return 'freelance';
  }
  if (lower.includes('full')) {
    return 'full_time';
  }
  return 'unknown';
}

export class RemotiveSourceAdapter implements JobSourceAdapter {
  readonly sourceId = 'remotive-remote';
  readonly sourceName = 'Remotive API';
  readonly sourceType = 'api' as const;
  private readonly apiUrl: string;
  private readonly fetchFn: FetchFunction;

  constructor(options: { apiUrl?: string; fetchFn?: FetchFunction } = {}) {
    this.apiUrl = options.apiUrl ?? 'https://remotive.com/api/remote-jobs?limit=50';
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async fetchLatestJobs(): Promise<RawDiscoveredJob[]> {
    const payload = await fetchJsonWithTimeout<RemotiveApiResponse>(this.apiUrl, this.fetchFn);
    if (!Array.isArray(payload.jobs)) {
      throw new Error('Unexpected Remotive API response shape: missing jobs array');
    }

    const jobs: RawDiscoveredJob[] = [];
    for (const item of payload.jobs) {
      if (!item.title || !item.url) {
        continue;
      }

      jobs.push({
        sourceId: this.sourceId,
        sourceName: this.sourceName,
        externalId: item.id !== undefined ? String(item.id) : item.url,
        originalUrl: item.url,
        title: item.title.trim(),
        company: (item.company_name ?? 'Unknown').trim() || 'Unknown',
        rawDescription: cleanHtmlToPlainText(item.description ?? ''),
        location: (item.candidate_required_location ?? 'Remote').trim() || 'Remote',
        workFormatHint: 'remote',
        employmentTypeHint: mapRemotiveEmploymentType(item.job_type),
        salaryTextHint: item.salary && item.salary.trim().length > 0 ? item.salary.trim() : null,
        publishedAt: item.publication_date ?? null
      });
    }

    return jobs;
  }
}
