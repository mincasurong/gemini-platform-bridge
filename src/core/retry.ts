export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  retryableStatuses?: readonly number[];
  signal?: AbortSignal;
  random?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onRetry?: (info: { attempt: number; delayMs: number; status?: number; reason: string }) => void;
}

export const DEFAULT_RETRYABLE_STATUSES = [429, 503] as const;

export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs = Date.now()): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }
  return undefined;
}

export function computeFullJitterDelayMs(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number = Math.random
): number {
  const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
  const factor = Math.min(1, Math.max(0, random()));
  return Math.floor(factor * ceiling);
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function fetchWithRetry(
  fetcher: () => Promise<Response>,
  options: RetryOptions = {}
): Promise<Response> {
  const maxRetries = options.maxRetries ?? 4;
  const baseDelayMs = options.baseDelayMs ?? 500;
  const maxDelayMs = options.maxDelayMs ?? 16_000;
  const retryable = new Set(options.retryableStatuses ?? DEFAULT_RETRYABLE_STATUSES);
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? defaultSleep;

  let attempt = 0;
  while (true) {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error("Request aborted");
    }

    const response = await fetcher();
    if (!retryable.has(response.status) || attempt >= maxRetries) {
      return response;
    }

    // Drain/cancel body to release underlying socket before retrying.
    try {
      await response.body?.cancel();
    } catch {
      // Ignore cancellation errors.
    }

    const retryAfter = parseRetryAfterMs(response.headers.get("retry-after"));
    const jitterDelay = computeFullJitterDelayMs(attempt, baseDelayMs, maxDelayMs, random);
    const delayMs =
      retryAfter !== undefined ? Math.min(maxDelayMs, Math.max(retryAfter, jitterDelay)) : jitterDelay;

    options.onRetry?.({
      attempt: attempt + 1,
      delayMs,
      status: response.status,
      reason: `HTTP ${response.status}`,
    });

    await sleep(delayMs, options.signal);
    attempt += 1;
  }
}
