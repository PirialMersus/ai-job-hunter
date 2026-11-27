import { decodeHtmlEntities } from '../utils/htmlCleaner.js';

export interface ParsedRssItem {
  guid: string | null;
  title: string;
  link: string;
  description: string;
  pubDate: string | null;
  categories: string[];
}

function unwrapCdata(value: string): string {
  const trimmed = value.trim();
  const cdataMatch = trimmed.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  return cdataMatch?.[1] !== undefined ? cdataMatch[1].trim() : trimmed;
}

function extractTagContent(block: string, tagName: string): string {
  const escapedTag = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`<${escapedTag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escapedTag}>`, 'i');
  const match = block.match(pattern);
  if (!match?.[1]) {
    return '';
  }
  return decodeHtmlEntities(unwrapCdata(match[1])).trim();
}

function extractAtomLink(block: string): string {
  const atomHrefMatch = block.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*>/i);
  if (atomHrefMatch?.[1]) {
    return decodeHtmlEntities(atomHrefMatch[1]).trim();
  }
  return extractTagContent(block, 'link');
}

function extractCategories(block: string): string[] {
  const matches = block.matchAll(/<category(?:\s[^>]*)?>([\s\S]*?)<\/category>/gi);
  const categories: string[] = [];
  for (const match of matches) {
    const rawValue = match[1];
    if (rawValue) {
      const cleaned = decodeHtmlEntities(unwrapCdata(rawValue)).trim();
      if (cleaned.length > 0) {
        categories.push(cleaned);
      }
    }
  }
  return categories;
}

export function parseRssFeedXml(xmlText: string): ParsedRssItem[] {
  if (!xmlText || !xmlText.includes('<')) {
    return [];
  }

  const itemBlocks = Array.from(xmlText.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)).map(
    (match) => match[1] ?? ''
  );

  const entryBlocks =
    itemBlocks.length > 0
      ? itemBlocks
      : Array.from(xmlText.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)).map(
          (match) => match[1] ?? ''
        );

  const parsedItems: ParsedRssItem[] = [];

  for (const block of entryBlocks) {
    const title = extractTagContent(block, 'title');
    const link = extractAtomLink(block);
    if (!title || !link) {
      continue;
    }

    const description =
      extractTagContent(block, 'content:encoded') ||
      extractTagContent(block, 'description') ||
      extractTagContent(block, 'summary') ||
      extractTagContent(block, 'content');

    const guid = extractTagContent(block, 'guid') || extractTagContent(block, 'id') || null;
    const pubDate =
      extractTagContent(block, 'pubDate') ||
      extractTagContent(block, 'published') ||
      extractTagContent(block, 'updated') ||
      null;

    parsedItems.push({
      guid,
      title,
      link,
      description,
      pubDate,
      categories: extractCategories(block)
    });
  }

  return parsedItems;
}
