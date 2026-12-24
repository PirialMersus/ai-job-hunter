// src/utils/request.ts
export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export async function withRequestDeadline<T>(
  timeoutMs: number,
  perform: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await perform(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}
