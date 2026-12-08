import { getDigestLlmConfig } from "../digest/config.js";
import type { RoutingLlmConfig } from "../routing/config.js";
import { normalizeLlmModelId } from "./llmProviderProfile.js";

/** Classification uses the digest PRIMARY as its optional cross-provider fallback.
 * Old secrets point both families at the same endpoint/model, so it stays off.
 */
export function getClassificationFallbackConfig(
  primary: RoutingLlmConfig,
): RoutingLlmConfig | undefined {
  if (!process.env.DIGEST_LLM_MODEL?.trim()) return undefined;
  let digest;
  try {
    digest = getDigestLlmConfig();
  } catch (error) {
    console.error(
      `Classification fallback is off: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
  if (
    digest.baseUrl === primary.baseUrl &&
    normalizeLlmModelId(digest.model, digest.baseUrl) ===
      normalizeLlmModelId(primary.model, primary.baseUrl)
  )
    return undefined;
  return {
    ...primary,
    model: digest.model,
    apiKey: digest.apiKey,
    baseUrl: digest.baseUrl,
    providerProfile: digest.providerProfile,
    preferJsonResponseFormat: digest.preferJsonResponseFormat,
    disableThinking: digest.disableThinking,
    modelState: {
      stage: primary.modelState?.stage ?? "routing",
      role: "fallback",
    },
  };
}
