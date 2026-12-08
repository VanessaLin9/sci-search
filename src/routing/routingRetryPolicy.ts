import { readGoogleRateLimitDetails } from "../llm/llmRateLimitHint.js";
import { MIN_USEFUL_REQUEST_MS } from "./routingBudget.js";

/** 429 無 Retry-After／reset hint 時的預設等待（再加少量 jitter）（PR #28）。 */
export const DEFAULT_RATE_LIMIT_WAIT_MS = 30_000;
export const MAX_RATE_LIMIT_WAIT_MS = 60_000;
export const RATE_LIMIT_JITTER_MAX_MS = 1_000;
/** 5xx 最多一次短 backoff；禁止指數 retry chain（PR #28）。 */
export const SERVER_ERROR_BACKOFF_MS = 1_000;
/** parse/length 拆批深度上限；timeout/network 不走 split（PR #28）。 */
export const MAX_SPLIT_DEPTH = 3;

export type RateLimitWaitPlan = {
  waitMs: number;
  source: "retry-after" | "reset-hint" | "google-retry-info" | "default";
  /** Uncapped server hint; undefined means no usable hint. */
  hintedWaitMs?: number;
  perDay?: boolean;
};

function headerValue(headers: unknown, name: string): string | null {
  if (!headers || typeof headers !== "object") return null;
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name);
  }
  const record = headers as Record<string, unknown>;
  const direct = record[name] ?? record[name.toLowerCase()];
  if (typeof direct === "string") return direct;
  if (Array.isArray(direct) && typeof direct[0] === "string") return direct[0];
  return null;
}

/**
 * Parse Retry-After as delta-seconds or HTTP-date.
 * Returns null when absent or unusable.
 */
export function parseRetryAfterMs(headers: unknown, nowMs: number): number | null {
  const raw = headerValue(headers, "retry-after");
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.round(Number(trimmed) * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs)) return null;
  return Math.max(0, dateMs - nowMs);
}

/** Optional provider reset hints (seconds-until-reset style). */
export function parseResetHintMs(headers: unknown): number | null {
  for (const name of [
    "x-ratelimit-reset-requests",
    "x-ratelimit-reset-tokens",
    "x-ratelimit-reset",
  ]) {
    const raw = headerValue(headers, name);
    if (!raw) continue;
    const trimmed = raw.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const asSeconds = Number(trimmed);
      // Heuristic: values that look like unix timestamps are ignored; prefer deltas.
      if (asSeconds > 1_000_000_000) continue;
      return Math.max(0, Math.round(asSeconds * 1000));
    }
  }
  return null;
}

export function planRateLimitWait(options: {
  headers: unknown;
  error?: unknown;
  nowMs: number;
  jitterMs: () => number;
}): RateLimitWaitPlan {
  const google = readGoogleRateLimitDetails(options.error);
  const candidates = [
    { value: parseRetryAfterMs(options.headers, options.nowMs), source: "retry-after" as const },
    { value: google.retryDelayMs ?? null, source: "google-retry-info" as const },
    { value: parseResetHintMs(options.headers), source: "reset-hint" as const },
  ].filter((hint): hint is typeof hint & { value: number } => hint.value != null);
  const hint = candidates.sort((a, b) => b.value - a.value)[0];
  if (hint) return {
    waitMs: Math.min(MAX_RATE_LIMIT_WAIT_MS, hint.value),
    hintedWaitMs: hint.value,
    source: hint.source,
    ...(google.perDay ? { perDay: true } : {}),
  };

  const jitter = Math.max(0, Math.min(RATE_LIMIT_JITTER_MAX_MS, options.jitterMs()));
  return {
    waitMs: Math.min(MAX_RATE_LIMIT_WAIT_MS, DEFAULT_RATE_LIMIT_WAIT_MS + jitter),
    source: "default",
    ...(google.perDay ? { perDay: true } : {}),
  };
}

/** True when remaining budget can cover wait + one useful request. */
export function canAffordWaitAndRequest(remainingMs: number, waitMs: number): boolean {
  return remainingMs >= waitMs + MIN_USEFUL_REQUEST_MS;
}
