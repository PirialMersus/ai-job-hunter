export type AiProviderErrorKind =
  | 'rate_limit'
  | 'quota_exhausted'
  | 'auth'
  | 'timeout'
  | 'http_error'
  | 'invalid_response'
  | 'not_configured';

export class AiProviderError extends Error {
  readonly providerName: string;
  readonly kind: AiProviderErrorKind;
  readonly retryableOnSameProvider: boolean;
  readonly fallbackToNextProvider: boolean;
  readonly httpStatus: number | null;

  constructor(params: {
    providerName: string;
    kind: AiProviderErrorKind;
    message: string;
    retryableOnSameProvider: boolean;
    fallbackToNextProvider: boolean;
    httpStatus?: number | null;
  }) {
    super(params.message);
    this.name = 'AiProviderError';
    this.providerName = params.providerName;
    this.kind = params.kind;
    this.retryableOnSameProvider = params.retryableOnSameProvider;
    this.fallbackToNextProvider = params.fallbackToNextProvider;
    this.httpStatus = params.httpStatus ?? null;
  }
}

export function classifyHttpStatusToAiError(
  providerName: string,
  status: number,
  detail: string
): AiProviderError {
  if (status === 401 || status === 403) {
    return new AiProviderError({
      providerName,
      kind: 'auth',
      message: `${providerName} authentication or permission error (HTTP ${status})`,
      retryableOnSameProvider: false,
      fallbackToNextProvider: true,
      httpStatus: status
    });
  }

  if (status === 402) {
    return new AiProviderError({
      providerName,
      kind: 'quota_exhausted',
      message: `${providerName} billing or credit limit reached (HTTP 402)`,
      retryableOnSameProvider: false,
      fallbackToNextProvider: true,
      httpStatus: status
    });
  }

  if (status === 429) {
    return new AiProviderError({
      providerName,
      kind: 'rate_limit',
      message: `${providerName} rate limit or quota exceeded (HTTP 429)`,
      retryableOnSameProvider: false,
      fallbackToNextProvider: true,
      httpStatus: status
    });
  }

  if (status >= 500) {
    return new AiProviderError({
      providerName,
      kind: 'http_error',
      message: `${providerName} server error (HTTP ${status}): ${detail.slice(0, 120)}`,
      retryableOnSameProvider: true,
      fallbackToNextProvider: true,
      httpStatus: status
    });
  }

  return new AiProviderError({
    providerName,
    kind: 'http_error',
    message: `${providerName} HTTP error ${status}: ${detail.slice(0, 120)}`,
    retryableOnSameProvider: false,
    fallbackToNextProvider: true,
    httpStatus: status
  });
}
