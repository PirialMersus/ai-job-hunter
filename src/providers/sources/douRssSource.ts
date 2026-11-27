import { parseRssFeedXml } from '../../core/rssParser.js';
import type { JobSourceAdapter } from '../../domain/interfaces.js';
import type { RawDiscoveredJob, WorkFormat } from '../../domain/types.js';
import { cleanHtmlToPlainText } from '../../utils/htmlCleaner.js';
import { fetchTextWithTimeout, type FetchFunction } from './httpFetchHelper.js';

function extractDouTitleAndCompany(rawTitle: string): { title: string; company: string } {
  const separatorMatch = rawTitle.match(/^(.+?)\s+(?:в|at)\s+(.+)$/i);
  if (separatorMatch?.[1] && separatorMatch[2]) {
    return {
      title: separatorMatch[1].trim(),
      company: separatorMatch[2].trim()
    };
  }
  return {
    title: rawTitle.trim(),
    company: 'Unknown'
  };
}

function detectDouWorkFormat(text: string): WorkFormat {
  if (/(?<![\p{L}\p{N}])(віддалено|удаленно|удалённо|remote)(?![\p{L}\p{N}])/iu.test(text)) {
    return 'remote';
  }
  if (/(?<![\p{L}\p{N}])(гібрид|гибрид|hybrid)(?![\p{L}\p{N}])/iu.test(text)) {
    return 'hybrid';
  }
  if (/(?<![\p{L}\p{N}])(офіс|офис|office)(?![\p{L}\p{N}])/iu.test(text)) {
    return 'office';
  }
  return 'unknown';
}

export class DouRssSourceAdapter implements JobSourceAdapter {
  readonly sourceId: string;
  readonly sourceName: string;
  readonly sourceType = 'rss' as const;
  private readonly feedUrl: string;
  private readonly fetchFn: FetchFunction;

  constructor(options: {
    sourceId?: string;
    sourceName?: string;
    feedUrl?: string;
    fetchFn?: FetchFunction;
  } = {}) {
    this.sourceId = options.sourceId ?? 'dou-rss-frontend';
    this.sourceName = options.sourceName ?? 'DOU.ua RSS';
    this.feedUrl = options.feedUrl ?? 'https://jobs.dou.ua/vacancies/feeds/?category=Front%20End';
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async fetchLatestJobs(): Promise<RawDiscoveredJob[]> {
    const xmlText = await fetchTextWithTimeout(this.feedUrl, this.fetchFn);
    const items = parseRssFeedXml(xmlText);

    return items.map((item) => {
      const { title, company } = extractDouTitleAndCompany(item.title);
      const plainDescription = cleanHtmlToPlainText(item.description);
      const combinedText = `${item.title} ${plainDescription}`;

      return {
        sourceId: this.sourceId,
        sourceName: this.sourceName,
        externalId: item.guid ?? item.link,
        originalUrl: item.link,
        title,
        company,
        rawDescription: plainDescription,
        location: /(?<![\p{L}\p{N}])(odesa|odessa|одеса|одесса|одесі|одессе)(?![\p{L}\p{N}])/iu.test(combinedText)
          ? 'Odesa, Ukraine'
          : 'Ukraine / Remote',
        workFormatHint: detectDouWorkFormat(combinedText),
        employmentTypeHint: 'full_time',
        salaryTextHint: null,
        publishedAt: item.pubDate
      };
    });
  }
}
