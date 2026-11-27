import type { JobSourceAdapter } from '../../domain/interfaces.js';
import type { EmploymentType, RawDiscoveredJob } from '../../domain/types.js';
import { cleanHtmlToPlainText } from '../../utils/htmlCleaner.js';
import { fetchJsonWithTimeout, type FetchFunction } from './httpFetchHelper.js';

interface HimalayasApiItem {
  guid?: string;
  title?: string;
  companyName?: string;
  employmentType?: string;
  minSalary?: number | null;
  maxSalary?: number | null;
  salaryPeriod?: string | null;
  currency?: string | null;
  locationRestrictions?: string[];
  description?: string;
  excerpt?: string;
  pubDate?: number;
  applicationLink?: string;
}

interface HimalayasApiResponse {
  jobs?: HimalayasApiItem[];
}

function mapHimalayasEmploymentType(value: string | undefined): EmploymentType {
  const lower = (value ?? '').toLowerCase();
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

function formatHimalayasSalaryHint(item: HimalayasApiItem): string | null {
  if (typeof item.minSalary !== 'number' && typeof item.maxSalary !== 'number') {
    return null;
  }
  const currency = item.currency ?? 'USD';
  const period = item.salaryPeriod ?? 'year';
  const minPart = typeof item.minSalary === 'number' ? String(item.minSalary) : '';
  const maxPart = typeof item.maxSalary === 'number' ? String(item.maxSalary) : '';
  const range = minPart && maxPart ? `${minPart}-${maxPart}` : minPart || maxPart;
  return `${range} ${currency}/${period}`.trim();
}

export class HimalayasSourceAdapter implements JobSourceAdapter {
  readonly sourceId = 'himalayas-remote';
  readonly sourceName = 'Himalayas API';
  readonly sourceType = 'api' as const;
  private readonly apiUrl: string;
  private readonly fetchFn: FetchFunction;

  constructor(options: { apiUrl?: string; fetchFn?: FetchFunction } = {}) {
    this.apiUrl = options.apiUrl ?? 'https://himalayas.app/jobs/api?limit=50';
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async fetchLatestJobs(): Promise<RawDiscoveredJob[]> {
    const payload = await fetchJsonWithTimeout<HimalayasApiResponse>(this.apiUrl, this.fetchFn);
    if (!Array.isArray(payload.jobs)) {
      throw new Error('Unexpected Himalayas API response shape: missing jobs array');
    }

    const jobs: RawDiscoveredJob[] = [];
    for (const item of payload.jobs) {
      const vacancyUrl = item.applicationLink ?? item.guid;
      if (!item.title || !vacancyUrl) {
        continue;
      }

      const location =
        Array.isArray(item.locationRestrictions) && item.locationRestrictions.length > 0
          ? item.locationRestrictions.join(', ')
          : 'Worldwide Remote';

      jobs.push({
        sourceId: this.sourceId,
        sourceName: this.sourceName,
        externalId: item.guid ?? vacancyUrl,
        originalUrl: vacancyUrl,
        title: item.title.trim(),
        company: (item.companyName ?? 'Unknown').trim() || 'Unknown',
        rawDescription: cleanHtmlToPlainText(item.description ?? item.excerpt ?? ''),
        location,
        workFormatHint: 'remote',
        employmentTypeHint: mapHimalayasEmploymentType(item.employmentType),
        salaryTextHint: formatHimalayasSalaryHint(item),
        publishedAt:
          typeof item.pubDate === 'number' ? new Date(item.pubDate * 1000).toISOString() : null
      });
    }

    return jobs;
  }
}
