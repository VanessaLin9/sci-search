import { classifyRoutingFailure } from "../routing/classifyRoutingFailure.js";
import { planRateLimitWait } from "../routing/routingRetryPolicy.js";
import { MIN_USEFUL_REQUEST_MS } from "../routing/routingBudget.js";
import {
  dailyQuotaKey,
  isDailyQuotaLimited,
  noteDailyQuotaLimit,
  type ModelEndpointState,
} from "./llmModelAvailability.js";
import { LlmCooldownError } from "./llmRequestScheduler.js";
/**
 * Shared LLM transport rate-limit wiring（PR #35）。
 * 每次真正 HTTP attempt 經 scheduler；JSON fallback／domain retry 各自重新排隊。
 * Bucket id 與 spacing policy 分離——fingerprint Gemini id 仍掛 7.5s，不會掉回 NVIDIA 2s。
 *
 * Production create exits（caller audit；勿新增 bypass）:
 * - callRoutingCompletion / callBiorxivGateCompletion / callDigestTaggingCompletion / callDigestChatCompletion / callSpatialClassifyCompletion
 *   → createChatCompletionWithJsonResponseFormatFallback → scheduleLlmTransportAttempt
 * - runProbeDigestSmoke → scheduleLlmTransportAttempt
 * OpenAI clients：routingLlmClient / digestLlmClient only。
 */
import type { Clock } from "../routing/clock.js";
import {
  createLlmRequestScheduler,
  getSharedLlmRequestScheduler,
  resetSharedLlmRequestSchedulerForTests,
  type LlmCooldownUpdateEvent,
  type LlmQuotaBucketPolicy,
  type LlmRequestScheduler,
  type LlmSchedulePermitContext,
} from "./llmRequestScheduler.js";
import {
  resolveLlmQuotaTarget,
  type ResolvedLlmQuotaTarget,
} from "./llmQuotaBucket.js";
import type { LlmProviderProfile } from "./llmProviderProfile.js";

export type LlmTransportRateLimitOptions = {
  modelState?: ModelEndpointState;
  primaryRateLimitRetry?: { used: boolean };
  /** Model id of this endpoint; scopes the run-wide daily-quota (PerDay) suppression per model. */
  model?: string;
  baseUrl: string;
  apiKey: string;
  /**
   * Explicit profile from the caller config. Omit only when the caller has not
   * resolved one; the quota target then infers from baseUrl (unknown → generic).
   */
  profile?: LlmProviderProfile;
  /** Absolute queue deadline on the scheduler clock；逾時則不送出。 */
  resolveDeadlineAtMs?: () => number | undefined;
  signal?: AbortSignal;
  /** Optional logger for cooldown updates（通常接 routing/digest log）。 */
  log?: (message: string) => void;
};

type TestOverrides = {
  scheduler: LlmRequestScheduler;
  /** When set, replaces resolved provider policy（tests usually use 0 spacing）. */
  policy?: LlmQuotaBucketPolicy;
};

let testOverrides: TestOverrides | null = null;

/** Test harness clock：sleep 立刻前進，避免 429 cooldown 真的卡住 CI。 */
function createAutoAdvanceClock(startMs = 1_000_000): Clock {
  let now = startMs;
  return {
    now: () => now,
    async sleep(ms: number) {
      now += ms;
    },
  };
}

/** Offline tests：安裝可注入 clock 的 scheduler。預設 0-spacing；CP2 整合測試可改用 provider policies。 */
export function installLlmRateLimitTestHarness(options?: {
  minStartIntervalMs?: number;
  /** Keep resolved NVIDIA 2s / Gemini 7.5s / generic 5s from resolveLlmQuotaTarget（不覆蓋 policy）。 */
  useProviderPolicies?: boolean;
  scheduler?: LlmRequestScheduler;
  clock?: Clock;
}): void {
  testOverrides = {
    scheduler:
      options?.scheduler ??
      createLlmRequestScheduler({
        clock: options?.clock ?? createAutoAdvanceClock(),
        jitterMs: () => 0,
      }),
    policy: options?.useProviderPolicies
      ? undefined
      : { minStartIntervalMs: options?.minStartIntervalMs ?? 0 },
  };
}

export function resetLlmRateLimitTestHarness(): void {
  testOverrides = null;
  resetSharedLlmRequestSchedulerForTests();
}

function resolveScheduler(): LlmRequestScheduler {
  return testOverrides?.scheduler ?? getSharedLlmRequestScheduler();
}

export function resolveTransportQuotaTarget(
  options: LlmTransportRateLimitOptions,
): ResolvedLlmQuotaTarget {
  const target = resolveLlmQuotaTarget(
    options.baseUrl,
    options.apiKey,
    options.profile,
  );
  if (testOverrides?.policy) {
    return { ...target, policy: testOverrides.policy };
  }
  return target;
}

/**
 * Run one HTTP attempt under the shared quota scheduler.
 * `execute` 只在取得 permit 後呼叫；primary 的明確短 hint（≤15s）最多重試一次。
 * 長／無 hint 及冷卻中直接 throw 交備援；到期恢復，PerDay 只停用本次 run。
 * Queue deadline／abort 保留 `LlmRequestSchedulerError` kind，供 domain 開 budget_exhausted（PR #35）。
 */
export async function scheduleLlmTransportAttempt<T>(
  options: LlmTransportRateLimitOptions,
  execute: (
    context: LlmSchedulePermitContext,
    target: ResolvedLlmQuotaTarget,
  ) => Promise<T>,
): Promise<T> {
  const target = resolveTransportQuotaTarget(options);
  const scheduler = resolveScheduler();
  const deadlineAtMs = options.resolveDeadlineAtMs?.();

  const state = options.modelState;
  const dailyKey = dailyQuotaKey(target.bucket, options.model, options.baseUrl);
  const retryAllowance = options.primaryRateLimitRetry ?? { used: false };
  const schedule = (waitForCooldown = false) => {
    if (state && isDailyQuotaLimited(dailyKey, state))
      throw new LlmCooldownError(0, true);
    return scheduler.schedule({
      bucket: target.bucket,
      policy: target.policy,
      deadlineAtMs,
      signal: options.signal,
      rejectDuringCooldown: Boolean(state) && !waitForCooldown,
      execute: (context) => {
        if (state && isDailyQuotaLimited(dailyKey, state))
          throw new LlmCooldownError(0, true);
        return execute(context, target);
      },
      onCooldownUpdate: options.log
        ? (event) => options.log!(formatRateLimitCooldownLog({ target, event }))
        : undefined,
    });
  };
  function decision(error: unknown, retryAllowed: boolean): boolean {
    const failure = classifyRoutingFailure(error);
    if (state && !(error instanceof LlmCooldownError))
      state.rateLimitResponses = (state.rateLimitResponses ?? 0) + 1;
    const plan = planRateLimitWait({
      headers: failure.headers,
      error,
      nowMs: scheduler.nowMs(),
      jitterMs: () => 0,
    });
    if (plan.perDay) noteDailyQuotaLimit(dailyKey, state);
    const daily = plan.perDay || isDailyQuotaLimited(dailyKey, state);
    const waitMs = Math.max(
      plan.hintedWaitMs ?? plan.waitMs,
      scheduler.getCooldownRemainingMs(target.bucket),
    );
    const retry =
      retryAllowed &&
      !retryAllowance.used &&
      !daily &&
      !(error instanceof LlmCooldownError) &&
      plan.hintedWaitMs != null &&
      waitMs <= 15_000 &&
      (options.resolveDeadlineAtMs == null ||
        Math.max(waitMs, target.policy.minStartIntervalMs) +
          MIN_USEFUL_REQUEST_MS <=
          (options.resolveDeadlineAtMs() ?? Infinity) - Date.now());
    const action = retry
      ? "retry_primary_once"
      : daily
        ? state?.role === "fallback"
          ? "daily_quota_degrade"
          : "daily_quota_fallback"
        : state?.role === "fallback"
          ? "degrade_during_cooldown"
          : "fallback_during_cooldown";
    options.log?.(
      `429 stage=${state?.stage ?? "llm"} role=${state?.role ?? "primary"} waitMs=${waitMs} hint=${plan.source} decision=${action}`,
    );
    return retry;
  }
  try {
    return await schedule();
  } catch (error) {
    if (!state || classifyRoutingFailure(error).kind !== "rate_limit")
      throw error;
    // Scheduler already recorded the bucket cooldown. Only a short explicit hint
    // permits one same-primary retry; subsequent calls fail fast until expiry.
    if (!decision(error, state.role === "primary")) throw error;
    retryAllowance.used = true;
    try {
      return await schedule(true);
    } catch (retryError) {
      if (classifyRoutingFailure(retryError).kind === "rate_limit")
        decision(retryError, false);
      throw retryError;
    }
  }
}

export function formatRateLimitPermitLog(options: {
  target: ResolvedLlmQuotaTarget;
  context: LlmSchedulePermitContext;
}): string {
  const { target, context } = options;
  const permit = context.waitedForCooldown ? "429-cooldown" : "spacing";
  const gap =
    context.gapMs == null ? "first" : `${(context.gapMs / 1000).toFixed(1)}s`;
  return (
    `rateLimit bucket=${target.logLabel} permit=${permit} ` +
    `queuedMs=${context.queuedMs} gap=${gap} intervalMs=${target.policy.minStartIntervalMs}`
  );
}

export function formatRateLimitCooldownLog(options: {
  target: ResolvedLlmQuotaTarget;
  event: LlmCooldownUpdateEvent;
}): string {
  const { target, event } = options;
  return (
    `rateLimit cooldown bucket=${target.logLabel} source=${event.source} ` +
    `waitMs=${event.waitMs} previousBlockedUntil=${event.previousBlockedUntilMs} ` +
    `blockedUntil=${event.blockedUntilMs} changed=${event.changed ? "yes" : "no"}`
  );
}
