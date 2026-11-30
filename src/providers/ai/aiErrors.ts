export type AiProviderErrorKind =
  | 'rate_limit'
  | 'quota_exhausted'
  | 'auth'
  | 'timeout'
  | 'http_error'
  | 'invalid_response'
  | 'not_configured';

export type QuotaScope = 'rpm_or_tpm' | 'daily_quota' | 'unknown';

export class AiProviderError extends Error {
  readonly providerName: string;
  readonly kind: AiProviderErrorKind;
  readonly retryableOnSameProvider: boolean;
  readonly fallbackToNextProvider: boolean;
  readonly httpStatus: number | null;
  readonly retryAfterSeconds: number | null;
  readonly quotaScope: QuotaScope;

  constructor(params: {
    providerName: string;
    kind: AiProviderErrorKind;
    message: string;
    retryableOnSameProvider: boolean;
    fallbackToNextProvider: boolean;
    httpStatus?: number | null;
    retryAfterSeconds?: number | null;
    quotaScope?: QuotaScope;
  }) {
    super(params.message);
    this.name = 'AiProviderError';
    this.providerName = params.providerName;
    this.kind = params.kind;
    this.retryableOnSameProvider = params.retryableOnSameProvider;
    this.fallbackToNextProvider = params.fallbackToNextProvider;
    this.httpStatus = params.httpStatus ?? null;
    this.retryAfterSeconds = params.retryAfterSeconds ?? null;
    this.quotaScope = params.quotaScope ?? 'unknown';
  }
}

function parseRetryAfterSeconds(headers?: Headers, detailText = ''): number | null {
  if (headers) {
    const retryAfterRaw = headers.get('retry-after');
    if (retryAfterRaw) {
      const parsed = Number.parseFloat(retryAfterRaw);
      if (!Number.isNaN(parsed) && parsed >= 0) {
        return Math.ceil(parsed);
      }
    }
  }
  const match = detailText.match(/try again in (\d+(?:\.\d+)?)\s*s/i);
  if (match?.[1]) {
    const parsedFromText = Number.parseFloat(match[1]);
    if (!Number.isNaN(parsedFromText) && parsedFromText >= 0) {
      return Math.ceil(parsedFromText);
    }
  }
  return null;
}

function extractShortProviderErrorMessage(rawDetail: string): string {
  const trimmed = rawDetail.trim();
  if (!trimmed) {
    return '';
  }
  try {
    const parsed = JSON.parse(trimmed) as { error?: { message?: string }; message?: string };
    const extracted = parsed.error?.message ?? parsed.message;
    if (typeof extracted === 'string' && extracted.trim().length > 0) {
      return extracted.replace(/\s+/g, ' ').trim().slice(0, 180);
    }
  } catch {
    return trimmed.replace(/\s+/g, ' ').slice(0, 180);
  }
  return trimmed.replace(/\s+/g, ' ').slice(0, 180);
}

function detectQuotaScope(detail: string, retryAfterSeconds: number | null): QuotaScope {
  const lower = detail.toLowerCase();
  if (
    lower.includes('per day') ||
    lower.includes('daily') ||
    lower.includes('rpd') ||
    lower.includes('tpd') ||
    (retryAfterSeconds !== null && retryAfterSeconds > 90)
  ) {
    return 'daily_quota';
  }

  if (
    lower.includes('per minute') ||
    lower.includes('rpm') ||
    lower.includes('tpm') ||
    lower.includes('tokens per min') ||
    lower.includes('requests per min') ||
    (retryAfterSeconds !== null && retryAfterSeconds <= 90)
  ) {
    return 'rpm_or_tpm';
  }

  return 'unknown';
}

export function classifyHttpStatusToAiError(
  providerName: string,
  status: number,
  detail: string,
  headers?: Headers
): AiProviderError {
  const shortDetail = extractShortProviderErrorMessage(detail);

  if (status === 401 || status === 403) {
    return new AiProviderError({
      providerName,
      kind: 'auth',
      message: `${providerName} auth error (HTTP ${status})`,
      retryableOnSameProvider: false,
      fallbackToNextProvider: true,
      httpStatus: status,
      quotaScope: 'daily_quota'
    });
  }

  if (status === 402) {
    return new AiProviderError({
      providerName,
      kind: 'quota_exhausted',
      message: `${providerName} billing/credit limit (HTTP 402)`,
      retryableOnSameProvider: false,
      fallbackToNextProvider: true,
      httpStatus: status,
      quotaScope: 'daily_quota'
    });
  }

  if (status === 429) {
    const retryAfterSeconds = parseRetryAfterSeconds(headers, detail);
    const quotaScope = detectQuotaScope(shortDetail, retryAfterSeconds);
    const retryTag = retryAfterSeconds !== null ? `, retryAfter=${retryAfterSeconds}s` : '';
    const detailSuffix = shortDetail ? `: ${shortDetail}` : '';

    return new AiProviderError({
      providerName,
      kind: 'rate_limit',
      message: `${providerName} HTTP 429 (${quotaScope}${retryTag})${detailSuffix}`,
      retryableOnSameProvider: quotaScope === 'rpm_or_tpm',
      fallbackToNextProvider: true,
      httpStatus: status,
      retryAfterSeconds,
      quotaScope
    });
  }

  if (status >= 500) {
    return new AiProviderError({
      providerName,
      kind: 'http_error',
      message: `${providerName} server error (HTTP ${status}): ${shortDetail}`,
      retryableOnSameProvider: true,
      fallbackToNextProvider: true,
      httpStatus: status
    });
  }

  return new AiProviderError({
    providerName,
    kind: 'http_error',
    message: `${providerName} HTTP error ${status}: ${shortDetail}`,
    retryableOnSameProvider: false,
    fallbackToNextProvider: true,
    httpStatus: status
  });
}
