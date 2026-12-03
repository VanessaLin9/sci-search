import type { Clock } from "../routing/clock.js";
import type { ClassifiedRoutingFailure } from "../routing/classifyRoutingFailure.js";
import type { RoutingBudget } from "../routing/routingBudget.js";
import {
  canAffordWaitAndRequest,
  MAX_RATE_LIMIT_WAIT_MS,
  parseRetryAfterMs,
  planRateLimitWait,
  RATE_LIMIT_JITTER_MAX_MS,
  SERVER_ERROR_BACKOFF_MS,
} from "../routing/routingRetryPolicy.js";
import { logDigest } from "./digestLog.js";

export type DigestRetryContext = {
  budget: RoutingBudget;
  clock: Clock;
  jitterMs: () => number;
};

/** Permanent HTTP failures and malformed model output must not trigger another request. */
export function isTransientDigestFailure(
  failure: ClassifiedRoutingFailure,
): boolean {
  return (
    failure.kind === "rate_limit" ||
    failure.kind === "timeout" ||
    failure.kind === "network" ||
    (failure.kind === "server_error" &&
      [500, 502, 503, 504, 529].includes(failure.status ?? 0))
  );
}

/** Called at most once per failed fallback item/batch; shares the stage deadline. */
export async function waitForDigestFallbackRetry(
  context: DigestRetryContext,
  failure: ClassifiedRoutingFailure,
  label: string,
  ids: string[],
): Promise<boolean> {
  if (!isTransientDigestFailure(failure)) return false;

  const { budget, clock, jitterMs } = context;
  const jitter = Math.max(0, Math.min(RATE_LIMIT_JITTER_MAX_MS, jitterMs()));
  const waitMs =
    failure.kind === "rate_limit"
      ? planRateLimitWait({
          headers: failure.headers,
          nowMs: clock.now(),
          jitterMs: () => jitter,
        }).waitMs
      : Math.min(
          MAX_RATE_LIMIT_WAIT_MS,
          Math.max(
            SERVER_ERROR_BACKOFF_MS + jitter,
            parseRetryAfterMs(failure.headers, clock.now()) ?? 0,
          ),
        );
  logDigest(
    `${label}: transient failure kind=${failure.kind}` +
      (failure.status != null ? ` status=${failure.status}` : "") +
      ` ids=${JSON.stringify(ids)}; retry=1/1 waitMs=${waitMs} remainingMs=${budget.remainingMs()}`,
  );
  if (!canAffordWaitAndRequest(budget.remainingMs(), waitMs)) {
    logDigest(`${label}: transient retry skipped · reason=budget_exhausted`);
    return false;
  }
  await clock.sleep(waitMs);
  // Another concurrent request or a late timer may have consumed the remaining budget.
  if (!budget.canStartRequest()) {
    logDigest(
      `${label}: transient retry skipped after wait · reason=budget_exhausted`,
    );
    return false;
  }
  return true;
}
