import { normalizeLlmModelId } from "./llmProviderProfile.js";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  classifyRoutingFailure,
  type RoutingFailureKind,
} from "../routing/classifyRoutingFailure.js";

export type ModelUnavailable = {
  kind: "model_unavailable";
  status: 404 | 410;
  host: string;
};
export type ModelEndpointState = {
  stage: string;
  role: "primary" | "fallback";
  unavailable?: ModelUnavailable;
  dailyLimited?: boolean;
  lastFailure?: RoutingFailureKind;
  rateLimitResponses?: number;
  fallbackReasons?: LlmFallbackReasons;
};
type Endpoint = {
  model: string;
  baseUrl: string;
  apiKey: string;
  modelState?: ModelEndpointState;
};
// Shared only inside one pipeline invocation; independent tests/probes get stage-local state.
const runs = new AsyncLocalStorage<{
  unavailable: Map<string, ModelUnavailable>;
  dailyLimited: Set<string>;
}>();
export function withLlmModelRun<T>(run: () => Promise<T>): Promise<T> {
  return runs.run({ unavailable: new Map(), dailyLimited: new Set() }, run);
}
function endpointId(config: Endpoint): string {
  return JSON.stringify([
    config.baseUrl,
    normalizeLlmModelId(config.model, config.baseUrl),
    config.apiKey,
  ]);
}
function unavailableError(info: ModelUnavailable): Error & { status: number } {
  return Object.assign(new Error(`model unavailable (HTTP ${info.status})`), {
    status: info.status,
  });
}
export function assertModelAvailable(config: Endpoint): void {
  const info =
    config.modelState?.unavailable ??
    runs.getStore()?.unavailable.get(endpointId(config));
  if (info) {
    if (config.modelState && !config.modelState.unavailable) {
      config.modelState.unavailable = info;
      logUnavailable(config, info);
    }
    throw unavailableError(info);
  }
}
function logUnavailable(config: Endpoint, info: ModelUnavailable): void {
  console.error(
    `!!! MODEL_UNAVAILABLE stage=${config.modelState?.stage ?? "llm"} role=${config.modelState?.role ?? "primary"} model=${config.model} host=${info.host} HTTP ${info.status}`,
  );
}
/** Guard again after queue admission so queued concurrent work skips a dead endpoint. */
export async function withModelAvailability<T>(
  config: Endpoint,
  call: () => PromiseLike<T>,
): Promise<T> {
  assertModelAvailable(config);
  try {
    return await call();
  } catch (error) {
    const failure = classifyRoutingFailure(error);
    if (
      failure.kind === "model_unavailable" &&
      (failure.status === 404 || failure.status === 410)
    ) {
      const info: ModelUnavailable = {
        kind: "model_unavailable",
        status: failure.status,
        host: new URL(config.baseUrl).host,
      };
      if (config.modelState) config.modelState.unavailable = info;
      runs.getStore()?.unavailable.set(endpointId(config), info);
      logUnavailable(config, info);
    }
    throw error;
  }
}

export type LlmFallbackReason =
  | "rate_limit"
  | "model_unavailable"
  | "provider_error"
  | "parse_or_other";
export type LlmFallbackReasons = Partial<Record<LlmFallbackReason, number>>;

/** Count logical transfers to fallback, not papers or raw HTTP errors. */
export function noteEndpointFallback(
  state: ModelEndpointState | undefined,
  kind = state?.lastFailure,
): void {
  if (!state) return;
  const reason: LlmFallbackReason =
    kind === "rate_limit" || kind === "model_unavailable"
      ? kind
      : kind === "server_error" || kind === "timeout" || kind === "network"
        ? "provider_error"
        : "parse_or_other";
  state.fallbackReasons ??= {};
  state.fallbackReasons[reason] = (state.fallbackReasons[reason] ?? 0) + 1;
}
/**
 * Run-wide daily-quota (PerDay) suppression is keyed by quota bucket + normalized model,
 * because provider daily quotas are per project AND per model. Request spacing/cooldown
 * stays on the shared bucket.
 */
export function dailyQuotaKey(
  bucket: string,
  model: string | undefined,
  baseUrl: string,
): string {
  return model?.trim()
    ? `${bucket}|model=${normalizeLlmModelId(model.trim(), baseUrl)}`
    : bucket;
}

export function isDailyQuotaLimited(
  bucket: string,
  state?: ModelEndpointState,
): boolean {
  return Boolean(
    state?.dailyLimited || runs.getStore()?.dailyLimited.has(bucket),
  );
}
export function noteDailyQuotaLimit(
  bucket: string,
  state?: ModelEndpointState,
): void {
  if (state) state.dailyLimited = true;
  runs.getStore()?.dailyLimited.add(bucket);
}
