import { isJsonResponseFormatCompatibilityFailure } from "../routing/isJsonResponseFormatCompatibilityFailure.js";
import { assertModelAvailable, withModelAvailability } from "../llm/llmModelAvailability.js";
import type { ChatCompletion } from "openai/resources/chat/completions";
import { createChatCompletionWithJsonResponseFormatFallback } from "../llm/createChatCompletionWithJsonResponseFormatFallback.js";
import {
  estimateSpatialClassifyCompletionTokens,
} from "./spatialBatchSizing.js";
import { buildSpatialClassifyCompletionParams } from "./spatialPrompt.js";
import type { SpatialClassifyInput } from "./spatialTypes.js";
import { getRoutingLlmConfig, type RoutingLlmConfig } from "../routing/config.js";
import { createRoutingLlmClient } from "../routing/routingLlmClient.js";
import { resolveCompletionMaxTokens } from "../routing/batchSizing.js";
import { formatElapsedMs, logRouting } from "../routing/routingLog.js";

/**
 * Spatial confidence LLM call — 故意走 routing client / ROUTING_LLM_MODEL，
 * 與 DIGEST_LLM_MODEL（summarize/translate）分離（PR #38）。
 * Timing：gate=`spatial-classify` callSite=`callSpatialClassifyCompletion`。
 */
export async function callSpatialClassifyCompletion(
  items: SpatialClassifyInput[],
  config: RoutingLlmConfig = getRoutingLlmConfig(),
  options?: { label?: string; signal?: AbortSignal },
): Promise<ChatCompletion> {
  assertModelAvailable(config);
  const client = createRoutingLlmClient(config);
  const label = options?.label ?? "spatial-classify";
  const timingMeta = {
    gate: "spatial-classify",
    callSite: "callSpatialClassifyCompletion",
  } as const;

  const estimated = estimateSpatialClassifyCompletionTokens(items.length);
  const maxTokens = resolveCompletionMaxTokens(estimated, config.maxTokens, config.maxTokens);

  logRouting(
    `${label}: POST chat/completions · gate=${timingMeta.gate} callSite=${timingMeta.callSite} ` +
      `(${items.length} paper(s), max_tokens=${maxTokens}, need~${estimated}, cap=${config.maxTokens}, timeout=${config.timeoutMs}ms)`,
  );

  const { completion } = await createChatCompletionWithJsonResponseFormatFallback({
    preferJsonResponseFormat: config.preferJsonResponseFormat,
    create: (useJsonResponseFormat) =>
      withModelAvailability(config, () => client.chat.completions.create(
        buildSpatialClassifyCompletionParams(items, config, useJsonResponseFormat, maxTokens),
        {
          timeout: config.timeoutMs,
          maxRetries: 0,
        },
      )),
    log: logRouting,
    label,
    formatElapsed: formatElapsedMs,
    timingMeta,
    jsonModeFailedRetryMessage: `${label}: json_object failed, retrying without response_format…`,
    shouldRetryWithoutJsonResponseFormat: isJsonResponseFormatCompatibilityFailure,
    rateLimit: {
      modelState: config.modelState,
      model: config.model,
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      profile: config.providerProfile,
      signal: options?.signal,
    },
  });
  return completion;
}
