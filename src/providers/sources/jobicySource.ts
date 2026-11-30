import type { JobSourceAdapter } from '../../domain/interfaces.js';
import type { EmploymentType, RawDiscoveredJob } from '../../domain/types.js';
import { cleanHtmlToPlainText } from '../../utils/htmlCleaner.js';
import { fetchJsonWithTimeout, type FetchFunction } from './httpFetchHelper.js';

interface JobicyApiItem {
  id?: number | string;
  url?: string;
  jobTitle?: string;
  companyName?: string;
  jobType?: string | string[];
  pubDate?: string;
  jobGeo?: string;
  jobLevel?: string;
  jobExcerpt?: string;
  jobDescription?: string;
  annualSalaryMin?: number | string;
  annualSalaryMax?: number | string;
  salaryCurrency?: string;
}

interface JobicyApiResponse {
  jobs?: JobicyApiItem[];
}

function mapJobicyEmploymentType(jobType: string | string[] | undefined): EmploymentType {
  const normalizedString = Array.isArray(jobType) ? jobType.join(' ') : String(jobType ?? '');
  const lower = normalizedString.toLowerCase();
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

export class JobicySourceAdapter implements JobSourceAdapter {
  readonly sourceId = 'jobicy-api';
  readonly sourceName = 'Jobicy API';
  readonly sourceType = 'api' as const;
  private readonly apiUrl: string;
  private readonly fetchFn: FetchFunction;

  constructor(options: { apiUrl?: string; fetchFn?: FetchFunction } = {}) {
    this.apiUrl = options.apiUrl ?? 'https://jobicy.com/api/v2/remote-jobs?count=50';
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async fetchLatestJobs(): Promise<RawDiscoveredJob[]> {
    const payload = await fetchJsonWithTimeout<JobicyApiResponse>(this.apiUrl, this.fetchFn);
    if (!Array.isArray(payload.jobs)) {
      throw new Error('Unexpected Jobicy API response shape: missing jobs array');
    }

    const jobs: RawDiscoveredJob[] = [];
    for (const item of payload.jobs) {
      const title = (item.jobTitle ?? '').trim();
      const jobUrl = (item.url ?? '').trim();
      if (!title || !jobUrl) {
        continue;
      }

      let salaryTextHint: string | null = null;
      const min = item.annualSalaryMin ? Number(item.annualSalaryMin) : null;
      const max = item.annualSalaryMax ? Number(item.annualSalaryMax) : null;
      const currency = item.salaryCurrency ? item.salaryCurrency.toUpperCase() : 'USD';

      if (min !== null && max !== null && min > 0 && max > 0) {
        salaryTextHint = `${currency} ${min} - ${max} per year`;
      } else if (min !== null && min > 0) {
        salaryTextHint = `From ${currency} ${min} per year`;
      } else if (max !== null && max > 0) {
        salaryTextHint = `Up to ${currency} ${max} per year`;
      }

      const descriptionText = item.jobDescription || item.jobExcerpt || '';
      const cleanedBody = cleanHtmlToPlainText(descriptionText);

      jobs.push({
        sourceId: this.sourceId,
        sourceName: this.sourceName,
        externalId: item.id !== undefined ? String(item.id) : jobUrl,
        originalUrl: jobUrl,
        title,
        company: (item.companyName ?? 'Unknown').trim() || 'Unknown',
        rawDescription: cleanedBody,
        location: (item.jobGeo ?? 'Remote').trim() || 'Remote',
        workFormatHint: 'remote',
        employmentTypeHint: mapJobicyEmploymentType(item.jobType),
        salaryTextHint,
        publishedAt: item.pubDate ?? null
      });
    }

    return jobs;
  }
}
