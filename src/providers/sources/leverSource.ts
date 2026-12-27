// src/providers/sources/leverSource.ts
import type { JobSourceAdapter } from '../../domain/interfaces.js';
import type { EmploymentType, RawDiscoveredJob, WorkFormat } from '../../domain/types.js';
import { cleanHtmlToPlainText } from '../../utils/htmlCleaner.js';
import { fetchJsonWithTimeout, SourceReadTimeout, type FetchFunction } from './httpFetchHelper.js';

interface LeverPostingItem {
  id?: string;
  text?: string;
  hostedUrl?: string;
  description?: string;
  descriptionPlain?: string;
  createdAt?: number;
  workplaceType?: string;
  categories?: {
    location?: string;
    commitment?: string;
  };
}

function mapLeverWorkFormat(workplaceType: string | undefined, location: string): WorkFormat {
  const combined = `${workplaceType ?? ''} ${location}`.toLowerCase();
  if (combined.includes('remote')) {
    return 'remote';
  }
  if (combined.includes('hybrid')) {
    return 'hybrid';
  }
  if (combined.includes('on-site') || combined.includes('onsite') || location.trim().length > 0) {
    return 'office';
  }
  return 'unknown';
}

function mapLeverCommitment(commitment: string | undefined): EmploymentType {
  const lower = (commitment ?? '').toLowerCase();
  if (lower.includes('part')) {
    return 'part_time';
  }
  if (lower.includes('contract')) {
    return 'contract';
  }
  if (lower.includes('full')) {
    return 'full_time';
  }
  return 'unknown';
}

export class LeverSourceAdapter implements JobSourceAdapter {
  readonly sourceId: string;
  readonly sourceName: string;
  readonly sourceType = 'lever' as const;
  private readonly companySlug: string;
  private readonly companyDisplayName: string;
  private readonly fetchFn: FetchFunction;

  constructor(options: {
    companySlug: string;
    companyDisplayName: string;
    fetchFn?: FetchFunction;
  }) {
    this.companySlug = options.companySlug;
    this.companyDisplayName = options.companyDisplayName;
    this.sourceId = `lever-${options.companySlug}`;
    this.sourceName = `Lever (${options.companyDisplayName})`;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async fetchLatestJobs(): Promise<RawDiscoveredJob[]> {
    const url = `https://api.lever.co/v0/postings/${encodeURIComponent(this.companySlug)}?mode=json`;
    let payload: LeverPostingItem[];
    for (let attempt = 1; ; attempt++) {
      try {
        payload = await fetchJsonWithTimeout<LeverPostingItem[]>(url, this.fetchFn);
        break;
      } catch (error) {
        if (!(error instanceof SourceReadTimeout)) throw error;
        if (attempt === 2) {
          throw new Error(`Тайм-аут чтения Lever: 2 попытки по ${error.timeoutMs / 1000} с`, { cause: error });
        }
        await new Promise<void>(resolve => setTimeout(resolve, 750));
      }
    }
    if (!Array.isArray(payload)) {
      throw new Error(`Unexpected Lever API response for ${this.companySlug}`);
    }

    const jobs: RawDiscoveredJob[] = [];
    for (const item of payload) {
      if (!item.text || !item.hostedUrl) {
        continue;
      }

      const location = (item.categories?.location ?? 'Unknown').trim() || 'Unknown';
      const rawDescription =
        item.descriptionPlain && item.descriptionPlain.trim().length > 0
          ? item.descriptionPlain.trim()
          : cleanHtmlToPlainText(item.description ?? '');

      jobs.push({
        sourceId: this.sourceId,
        sourceName: this.sourceName,
        externalId: item.id ?? item.hostedUrl,
        originalUrl: item.hostedUrl,
        title: item.text.trim(),
        company: this.companyDisplayName,
        rawDescription,
        location,
        workFormatHint: mapLeverWorkFormat(item.workplaceType, item.categories?.location ?? ''),
        employmentTypeHint: mapLeverCommitment(item.categories?.commitment),
        salaryTextHint: null,
        publishedAt:
          typeof item.createdAt === 'number' ? new Date(item.createdAt).toISOString() : null
      });
    }

    return jobs;
  }
}
