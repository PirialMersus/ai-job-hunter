const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
  '&ndash;': '-',
  '&mdash;': '-',
  '&bull;': '*'
};

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (fullMatch, entityBody: string) => {
      const lowerMatch = fullMatch.toLowerCase();
      const named = NAMED_HTML_ENTITIES[lowerMatch];
      if (named !== undefined) {
        return named;
      }

      if (entityBody.startsWith('#x') || entityBody.startsWith('#X')) {
        const codePoint = Number.parseInt(entityBody.slice(2), 16);
        return Number.isNaN(codePoint) ? fullMatch : String.fromCodePoint(codePoint);
      }

      if (entityBody.startsWith('#')) {
        const codePoint = Number.parseInt(entityBody.slice(1), 10);
        return Number.isNaN(codePoint) ? fullMatch : String.fromCodePoint(codePoint);
      }

      return fullMatch;
    });
}

export function cleanHtmlToPlainText(rawHtml: string, maxLength = 12000): string {
  if (!rawHtml || rawHtml.trim().length === 0) {
    return '';
  }

  const withoutScriptsAndStyles = rawHtml
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, ' ')
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, ' ');

  const withLineBreaks = withoutScriptsAndStyles
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '- ');

  const withoutTags = withLineBreaks.replace(/<[^>]+>/g, ' ');
  const decoded = decodeHtmlEntities(withoutTags);

  const normalizedWhitespace = decoded
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (normalizedWhitespace.length <= maxLength) {
    return normalizedWhitespace;
  }

  return normalizedWhitespace.slice(0, maxLength).trimEnd();
}
