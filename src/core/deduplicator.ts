const TRACKING_QUERY_PARAMETERS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'utm_id',
  'fbclid',
  'gclid',
  'ref',
  'source',
  'gh_src',
  'lever-source'
]);

const COMPANY_LEGAL_SUFFIXES_PATTERN = /\b(inc|llc|ltd|limited|corp|corporation|gmbh|ag|bv|oy|pte|co)\b/g;

export function normalizeJobUrl(rawUrl: string): string {
  const trimmedUrl = rawUrl.trim();
  try {
    const parsedUrl = new URL(trimmedUrl);
    parsedUrl.hash = '';
    parsedUrl.hostname = parsedUrl.hostname.toLowerCase();

    const filteredEntries = Array.from(parsedUrl.searchParams.entries())
      .filter(([key]) => !TRACKING_QUERY_PARAMETERS.has(key.toLowerCase()))
      .sort(([firstKey, firstValue], [secondKey, secondValue]) => {
        const keyComparison = firstKey.localeCompare(secondKey);
        return keyComparison !== 0 ? keyComparison : firstValue.localeCompare(secondValue);
      });

    parsedUrl.search = '';
    for (const [key, value] of filteredEntries) {
      parsedUrl.searchParams.append(key, value);
    }

    if (parsedUrl.pathname.length > 1 && parsedUrl.pathname.endsWith('/')) {
      parsedUrl.pathname = parsedUrl.pathname.slice(0, -1);
    }

    return parsedUrl.toString();
  } catch {
    return trimmedUrl.toLowerCase();
  }
}

export function normalizeCompanyName(companyName: string): string {
  return companyName
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(COMPANY_LEGAL_SUFFIXES_PATTERN, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeJobTitle(jobTitle: string): string {
  return jobTitle
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s+#]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function computeFnv1a64Hex(input: string, seedOffset: bigint): string {
  const fnvPrime = 0x100000001b3n;
  const mask64 = 0xffffffffffffffffn;
  let hash = (0xcbf29ce484222325n ^ seedOffset) & mask64;

  for (let index = 0; index < input.length; index += 1) {
    hash ^= BigInt(input.charCodeAt(index));
    hash = (hash * fnvPrime) & mask64;
  }

  return hash.toString(16).padStart(16, '0');
}

export function computeDeterministicHash128(input: string): string {
  const firstHalf = computeFnv1a64Hex(input, 0x0000000000000000n);
  const secondHalf = computeFnv1a64Hex(input, 0x9e3779b97f4a7c15n);
  return `${firstHalf}${secondHalf}`;
}

export function computeJobDedupeHash(
  company: string,
  title: string,
  canonicalUrl: string
): string {
  const normalizedCompany = normalizeCompanyName(company);
  const normalizedTitle = normalizeJobTitle(title);

  if (
    normalizedCompany.length > 0 &&
    normalizedCompany !== 'unknown' &&
    normalizedTitle.length > 0
  ) {
    return computeDeterministicHash128(`${normalizedCompany}::${normalizedTitle}`);
  }

  return computeDeterministicHash128(normalizeJobUrl(canonicalUrl));
}

export function computeJobContentHash(params: {
  title: string;
  company: string;
  rawDescription: string;
  location: string;
  salaryTextHint: string | null;
}): string {
  const normalizedPayload = [
    normalizeJobTitle(params.title),
    normalizeCompanyName(params.company),
    params.location.trim().toLowerCase(),
    (params.salaryTextHint ?? '').trim().toLowerCase(),
    params.rawDescription.replace(/\s+/g, ' ').trim().toLowerCase()
  ].join('||');

  return computeDeterministicHash128(normalizedPayload);
}
