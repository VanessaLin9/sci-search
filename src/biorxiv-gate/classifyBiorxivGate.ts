import { z } from "zod";
import { shouldRetrySplitLlmBatch } from "../llm/extractLlmJsonContent.js";
import { buildMissingVerdictRetryBatch } from "./buildMissingVerdictRetryBatch.js";
import {
  getRoutingLlmConfig,
  maskApiKey,
  type RoutingLlmConfig,
} from "../routing/config.js";
import { parseJsonFromLlmContent } from "../routing/parseLlmJson.js";
import { planBiorxivGateBatches } from "./batchSizing.js";
import {
  callBiorxivGateCompletion,
  extractBiorxivGateMessageContent,
} from "./callGateCompletion.js";
import { logBiorxivGate } from "./gateLog.js";
import {
  BIORXIV_GATE_VERDICTS,
  type BiorxivGateInput,
  type BiorxivGateVerdict,
} from "./types.js";

const verdictSchema = z.enum(BIORXIV_GATE_VERDICTS);

const llmResponseSchema = z.object({
  results: z.array(
    z.object({
      id: z.string(),
      verdict: verdictSchema,
    }),
  ),
});

type ClassifyBatchOptions = {
  allowMissingVerdictRetry?: boolean;
  /** Missing-retry context must not lose its already recovered verdicts. */
  degradeOnlyIds?: Set<string>;
};

export type BiorxivGateClassificationResult = {
  verdictById: Map<string, BiorxivGateVerdict>;
  /** No reliable verdict: keep these keyword-matched papers. */
  degradedPaperIds: string[];
};

type ParsedBatchResult = {
  verdictById: Map<string, BiorxivGateVerdict>;
  missingIds: string[];
  finishReason: string;
  usageLine: string;
  parsedResultCount: number;
};

function summarizeVerdicts(
  verdictById: Map<string, BiorxivGateVerdict>,
): string {
  let yes = 0;
  let notSure = 0;
  let no = 0;
  for (const verdict of verdictById.values()) {
    if (verdict === "yes") yes += 1;
    else if (verdict === "not_sure") notSure += 1;
    else no += 1;
  }
  return `yes ${yes}, not_sure ${notSure}, no ${no}`;
}

function logMissingVerdictDiagnostic(
  batchLabel: string,
  options: {
    missingIds: string[];
    totalCount: number;
    finishReason: string;
    usageLine: string;
    parsedResultCount: number;
  },
): void {
  logBiorxivGate(
    `${batchLabel}: missing ${options.missingIds.length}/${options.totalCount} verdict(s) ` +
      `(finish_reason=${options.finishReason}, ${options.usageLine}, parsed=${options.parsedResultCount}): ` +
      `${options.missingIds.join(", ")}`,
  );
}

function markPapersDegraded(
  ids: string[],
  degradedPaperIds: Set<string>,
  batchLabel: string,
  reason: string,
  degradeOnlyIds?: Set<string>,
): void {
  const targetIds = ids.filter(
    (id) =>
      (!degradeOnlyIds || degradeOnlyIds.has(id)) && !degradedPaperIds.has(id),
  );
  if (targetIds.length === 0) return;
  // bioRxiv fail-open: every candidate already passed the keyword coarse filter.
  logBiorxivGate(
    `${batchLabel}: degraded ${targetIds.length} paper(s); keeping keyword results (${reason}): ${targetIds.join(", ")}`,
  );
  for (const id of targetIds) degradedPaperIds.add(id);
}

async function classifyBatch(
  items: BiorxivGateInput[],
  config: RoutingLlmConfig,
  batchLabel: string,
  degradedPaperIds: Set<string>,
  options: ClassifyBatchOptions = {},
): Promise<Map<string, BiorxivGateVerdict>> {
  const { allowMissingVerdictRetry = true, degradeOnlyIds } = options;

  try {
    const parsed = await classifyBatchOnce(items, config, batchLabel);

    if (parsed.missingIds.length === 0) {
      logBiorxivGate(
        `${batchLabel}: parsed (${parsed.usageLine}) · ${summarizeVerdicts(parsed.verdictById)}`,
      );
      return parsed.verdictById;
    }

    logMissingVerdictDiagnostic(batchLabel, {
      missingIds: parsed.missingIds,
      totalCount: items.length,
      finishReason: parsed.finishReason,
      usageLine: parsed.usageLine,
      parsedResultCount: parsed.parsedResultCount,
    });

    if (!allowMissingVerdictRetry) {
      markPapersDegraded(
        parsed.missingIds,
        degradedPaperIds,
        batchLabel,
        "missing verdict after retry",
        degradeOnlyIds,
      );
      return parsed.verdictById;
    }

    const retryItems = buildMissingVerdictRetryBatch(items, parsed.missingIds);
    logBiorxivGate(
      `${batchLabel}: missing-retry ${retryItems.length} paper(s) (from ${parsed.missingIds.length} missing)`,
    );

    const originallyMissing = new Set(parsed.missingIds);
    const retryVerdicts = await classifyBatch(
      retryItems,
      config,
      `${batchLabel} missing-retry`,
      degradedPaperIds,
      { allowMissingVerdictRetry: false, degradeOnlyIds: originallyMissing },
    );

    const verdictById = new Map(parsed.verdictById);
    for (const [id, verdict] of retryVerdicts) {
      if (originallyMissing.has(id)) {
        verdictById.set(id, verdict);
      }
    }

    markPapersDegraded(
      parsed.missingIds.filter((id) => !verdictById.has(id)),
      degradedPaperIds,
      batchLabel,
      "missing verdict after retry",
      degradeOnlyIds,
    );
    logBiorxivGate(
      `${batchLabel}: parsed (${parsed.usageLine}) · ${summarizeVerdicts(verdictById)}`,
    );
    return verdictById;
  } catch (error) {
    const finishReason =
      error instanceof Error && "finishReason" in error
        ? String((error as Error & { finishReason: string }).finishReason)
        : "unknown";
    const message = error instanceof Error ? error.message : String(error);
    logBiorxivGate(`${batchLabel}: failed (${message})`);
    if (items.length <= 1 || !shouldRetrySplitLlmBatch(error, finishReason)) {
      markPapersDegraded(
        items.map((item) => item.id),
        degradedPaperIds,
        batchLabel,
        message,
        degradeOnlyIds,
      );
      return new Map();
    }

    const mid = Math.ceil(items.length / 2);
    logBiorxivGate(
      `${batchLabel}: split retry ${items.length} → ${mid} + ${items.length - mid}`,
    );
    // Preserve the retry bound and context protection when splitting a missing-retry.
    const first = await classifyBatch(
      items.slice(0, mid),
      config,
      `${batchLabel}a`,
      degradedPaperIds,
      options,
    );
    const second = await classifyBatch(
      items.slice(mid),
      config,
      `${batchLabel}b`,
      degradedPaperIds,
      options,
    );
    return new Map([...first, ...second]);
  }
}

async function classifyBatchOnce(
  items: BiorxivGateInput[],
  config: RoutingLlmConfig,
  batchLabel: string,
): Promise<ParsedBatchResult> {
  const { completion } = await callBiorxivGateCompletion(items, config, {
    label: batchLabel,
  });

  const usage = completion.usage;
  const usageLine = usage
    ? `prompt=${usage.prompt_tokens ?? "?"} completion=${usage.completion_tokens ?? "?"} total=${usage.total_tokens ?? "?"}`
    : "usage n/a";

  const finishReason = completion.choices[0]?.finish_reason ?? "unknown";

  let content: string;
  let usedReasoningFallback: boolean;
  try {
    ({ content, usedReasoningFallback } = extractBiorxivGateMessageContent(
      completion.choices[0]?.message,
    ));
  } catch (extractError) {
    if (
      items.length > 1 &&
      shouldRetrySplitLlmBatch(extractError, finishReason)
    ) {
      throw attachFinishReason(extractError, finishReason);
    }
    throw extractError;
  }

  if (usedReasoningFallback) {
    logBiorxivGate(`${batchLabel}: warning: JSON taken from reasoning_content`);
  }

  let parsed;
  try {
    parsed = llmResponseSchema.parse(parseJsonFromLlmContent(content));
  } catch (parseError) {
    const preview = content.slice(0, 400);
    const wrapped = new Error(
      `${batchLabel}: invalid JSON (finish_reason=${finishReason}, ${content.length} chars): ${preview}${content.length > 400 ? "…" : ""}`,
      { cause: parseError },
    );
    if (items.length > 1 && shouldRetrySplitLlmBatch(wrapped, finishReason)) {
      throw attachFinishReason(wrapped, finishReason);
    }
    throw wrapped;
  }

  const verdictById = new Map<string, BiorxivGateVerdict>();
  for (const row of parsed.results) {
    verdictById.set(row.id, row.verdict);
  }

  const missingIds = items
    .filter((item) => !verdictById.has(item.id))
    .map((item) => item.id);

  return {
    verdictById,
    missingIds,
    finishReason,
    usageLine,
    parsedResultCount: parsed.results.length,
  };
}

function attachFinishReason(error: unknown, finishReason: string): Error {
  if (error instanceof Error) {
    return Object.assign(error, { finishReason });
  }
  return Object.assign(new Error(String(error)), { finishReason });
}

export async function classifyBiorxivGatePapers(
  items: BiorxivGateInput[],
): Promise<BiorxivGateClassificationResult> {
  if (items.length === 0)
    return { verdictById: new Map(), degradedPaperIds: [] };

  const config = getRoutingLlmConfig();
  const { batches, estimatedInputTokens, estimatedCompletionTokens } =
    planBiorxivGateBatches(items, {
      maxInputTokens: config.maxInputTokens,
      maxCompletionTokens: config.maxTokens,
      maxPapersPerBatch: config.maxPapersPerBatch,
    });
  const verdictById = new Map<string, BiorxivGateVerdict>();
  const degradedPaperIds = new Set<string>();

  const batchSummary = batches
    .map(
      (batch, index) =>
        `${batch.length} papers (~${estimatedInputTokens[index]} tok in, ~${estimatedCompletionTokens[index]} tok out)`,
    )
    .join(", ");

  logBiorxivGate(
    `LLM config: model=${config.model} base=${config.baseUrl} key=${maskApiKey(config.apiKey)} ` +
      `maxInput=${config.maxInputTokens} maxCompletion=${config.maxTokens} maxPapers=${config.maxPapersPerBatch} thinking=${config.disableThinking ? "off" : "on"}`,
  );
  logBiorxivGate(
    `classifying ${items.length} candidate(s) in ${batches.length} batch(es): ${batchSummary}`,
  );

  for (let index = 0; index < batches.length; index += 1) {
    const batch = batches[index]!;
    const batchLabel = `batch ${index + 1}/${batches.length}`;
    const batchVerdicts = await classifyBatch(
      batch,
      config,
      batchLabel,
      degradedPaperIds,
    );
    for (const [id, verdict] of batchVerdicts) {
      verdictById.set(id, verdict);
    }
  }

  logBiorxivGate(
    `finished all batches · ${summarizeVerdicts(verdictById)}, degraded ${degradedPaperIds.size}`,
  );
  return { verdictById, degradedPaperIds: [...degradedPaperIds] };
}
