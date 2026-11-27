import { parseRssFeedXml } from '../../core/rssParser.js';
import type { JobSourceAdapter } from '../../domain/interfaces.js';
import type { RawDiscoveredJob, WorkFormat } from '../../domain/types.js';
import { cleanHtmlToPlainText } from '../../utils/htmlCleaner.js';
import { fetchTextWithTimeout, type FetchFunction } from './httpFetchHelper.js';

function extractDjinniCompany(rawTitle: string): { title: string; company: string } {
  const atMatch = rawTitle.match(/^(.+?)\s+(?:at|в)\s+(.+)$/i);
  if (atMatch?.[1] && atMatch[2]) {
    return {
      title: atMatch[1].trim(),
      company: atMatch[2].trim()
    };
  }
  return {
    title: rawTitle.trim(),
    company: 'Unknown'
  };
}

function detectDjinniWorkFormat(text: string): WorkFormat {
  if (/(?<![\p{L}\p{N}])(remote|віддалено|удаленно|удалённо)(?![\p{L}\p{N}])/iu.test(text)) {
    return 'remote';
  }
  if (/(?<![\p{L}\p{N}])(hybrid|гібрид|гибрид)(?![\p{L}\p{N}])/iu.test(text)) {
    return 'hybrid';
  }
  if (/(?<![\p{L}\p{N}])(office|офіс|офис)(?![\p{L}\p{N}])/iu.test(text)) {
    return 'office';
  }
  return 'unknown';
}

export class DjinniRssSourceAdapter implements JobSourceAdapter {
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
    this.sourceId = options.sourceId ?? 'djinni-rss-js';
    this.sourceName = options.sourceName ?? 'Djinni RSS';
    this.feedUrl = options.feedUrl ?? 'https://djinni.co/jobs/rss/?primary_keyword=JavaScript';
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async fetchLatestJobs(): Promise<RawDiscoveredJob[]> {
    const xmlText = await fetchTextWithTimeout(this.feedUrl, this.fetchFn);
    const items = parseRssFeedXml(xmlText);

    return items.map((item) => {
      const { title, company } = extractDjinniCompany(item.title);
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
        workFormatHint: detectDjinniWorkFormat(combinedText),
        employmentTypeHint: 'full_time',
        salaryTextHint: null,
        publishedAt: item.pubDate
      };
    });
  }
}
