/**
 * @deprecated Phase 2b A/B 已改由 `classifySpatialWithLlm`（ROUTING_LLM_MODEL）派生；
 * 本模組僅供舊 testDigestLlm / response_format 回歸，pipeline 不再呼叫。
 *
 * 舊 Phase 2b：批次 LLM 打 digestLine（line-a / line-b / preprint / skip）。
 *
 * 失敗契約與 routing 類似但備援是 keyword digestLine（非「排除」）：
 * 單 batch 掛掉 → 該批全部 keyword；缺漏 id 結尾再補 keyword（INV-030）。
 * HTTP / response_format 重試見 `callDigestTaggingCompletion`（PR #21）。
 */
import { planDigestTaggingBatches } from "./batchSizing.js";
import { callDigestTaggingCompletion } from "./callDigestCompletion.js";
import { extractDigestMessageContent } from "./extractDigestContent.js";
import { getDigestLlmConfig, maskApiKey } from "./config.js";
import { digestLineFromKeywords } from "./keywordDigestLine.js";
import { logDigest } from "./digestLog.js";
import {
  formatTaggingBatchSummary,
  parseTaggingBatchResponse,
} from "./parseTaggingBatchResponse.js";
import { toDigestTaggingInput } from "./toTaggingInput.js";
import type { DigestTaggingInput, DigestTaggingStats } from "./types.js";
import type { ClassifiedPaper, DigestLine, SourceScope } from "../types.js";

export type TagTitlesWithLlmResult = {
  lineById: Map<string, DigestLine>;
  llmTaggedIds: Set<string>;
  stats: DigestTaggingStats;
};

type BatchTaggingOutcome = {
  lineById: Map<string, DigestLine>;
  llmTaggedIds: Set<string>;
  titleMatched: number;
  keywordFallbackIds: string[];
};

/** 回傳 lineById + llmTaggedIds；呼叫端再 `resolveDigestLines` 合併（INV-030）。 */
export async function tagTitlesWithLlm(options: {
  papers: ClassifiedPaper[];
  scopeBySourceId: ReadonlyMap<string, SourceScope>;
}): Promise<TagTitlesWithLlmResult> {
  const { papers, scopeBySourceId } = options;
  const config = getDigestLlmConfig();
  const paperById = new Map(papers.map((paper) => [paper.id, paper]));

  logDigest(`tagging endpoint ${config.baseUrl} · model ${config.model} · key ${maskApiKey(config.apiKey)}`);

  const inputs = papers.map((paper) => toDigestTaggingInput(paper, scopeBySourceId));
  const batches = planDigestTaggingBatches(inputs, {
    maxInputTokens: config.maxInputTokens,
    maxCompletionTokens: config.maxTokens,
    maxPapersPerBatch: config.maxPapersPerBatch,
  });

  const lineById = new Map<string, DigestLine>();
  const llmTaggedIds = new Set<string>();
  let llmTagged = 0;
  let fallback = 0;
  const batchTotal = batches.length;

  logDigest(`tagging ${papers.length} paper(s) in ${batchTotal} batch(es)`);

  for (let index = 0; index < batches.length; index += 1) {
    const batch = batches[index];
    const batchLabel = batchTotal > 1 ? `batch ${index + 1}/${batchTotal}` : "batch 1/1";

    try {
      const outcome = await classifyTaggingBatch(batch, config, batchLabel);
      for (const [id, line] of outcome.lineById) {
        lineById.set(id, line);
      }
      for (const id of outcome.llmTaggedIds) {
        llmTaggedIds.add(id);
        llmTagged += 1;
      }
      for (const id of outcome.keywordFallbackIds) {
        const paper = paperById.get(id);
        if (!paper) continue;
        lineById.set(id, digestLineFromKeywords(paper));
        fallback += 1;
      }
    } catch (error) {
      // 單 batch 失敗：不中斷後續 batch；該批改 keyword 以保住分區。
      const message = error instanceof Error ? error.message : String(error);
      logDigest(`${batchLabel}: failed (${message}); keyword fallback for ${batch.length} paper(s)`);
      for (const item of batch) {
        const paper = paperById.get(item.id);
        if (!paper) continue;
        lineById.set(item.id, digestLineFromKeywords(paper));
        fallback += 1;
      }
    }
  }

  for (const paper of papers) {
    if (!lineById.has(paper.id)) {
      lineById.set(paper.id, digestLineFromKeywords(paper));
      fallback += 1;
    }
  }

  logDigest(`tagging done: ${llmTagged} LLM, ${fallback} keyword fallback`);

  return {
    lineById,
    llmTaggedIds,
    stats: {
      threshold: 0,
      llmClassified: papers.length,
      llmTagged,
      llmLineA: 0,
      llmLineB: 0,
      fallback,
      fallbackLineA: 0,
      fallbackLineB: 0,
      failures: fallback,
    },
  };
}

function logTaggingParseOutcome(
  batchLabel: string,
  parsed: ReturnType<typeof parseTaggingBatchResponse>,
): void {
  logDigest(`${batchLabel}: ${formatTaggingBatchSummary(parsed.summary)}`);

  for (const issue of parsed.issues) {
    if (issue.kind === "json_parse" || issue.kind === "schema_shape") {
      logDigest(`${batchLabel}: ${issue.kind}: ${issue.message}`);
      continue;
    }
    const idHint = issue.id ? ` id=${issue.id}` : "";
    logDigest(`${batchLabel}: ${issue.kind} at ${issue.path}${idHint}`);
  }

  if (parsed.titleMatched > 0) {
    logDigest(`${batchLabel}: matched ${parsed.titleMatched} paper(s) by title`);
  }
  if (parsed.keywordFallbackIds.length > 0) {
    logDigest(
      `${batchLabel}: keyword fallback for ${parsed.keywordFallbackIds.length} missing: ${parsed.keywordFallbackIds.join(", ")}`,
    );
  }

  const counts = { a: 0, b: 0, pre: 0, skip: 0 };
  for (const line of parsed.lineById.values()) {
    if (line === "line-a") counts.a += 1;
    else if (line === "line-b") counts.b += 1;
    else if (line === "preprint") counts.pre += 1;
    else counts.skip += 1;
  }
  logDigest(
    `${batchLabel}: parsed · line-a ${counts.a}, line-b ${counts.b}, preprint ${counts.pre}, skip ${counts.skip}`,
  );
}

function mergeBatchOutcomes(a: BatchTaggingOutcome, b: BatchTaggingOutcome): BatchTaggingOutcome {
  const lineById = new Map(a.lineById);
  for (const [id, line] of b.lineById) {
    lineById.set(id, line);
  }
  const llmTaggedIds = new Set(a.llmTaggedIds);
  for (const id of b.llmTaggedIds) {
    llmTaggedIds.add(id);
  }
  return {
    lineById,
    llmTaggedIds,
    titleMatched: a.titleMatched + b.titleMatched,
    keywordFallbackIds: [...a.keywordFallbackIds, ...b.keywordFallbackIds],
  };
}

function shouldRetrySplitBatch(error: unknown, finishReason: string): boolean {
  if (finishReason === "length") return true;
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("no JSON object") || message.includes("reasoning only");
}

async function classifyTaggingBatch(
  items: DigestTaggingInput[],
  config: ReturnType<typeof getDigestLlmConfig>,
  batchLabel: string,
): Promise<BatchTaggingOutcome> {
  try {
    return await classifyTaggingBatchOnce(items, config, batchLabel);
  } catch (error) {
    if (items.length <= 1 || !shouldRetrySplitBatch(error, "unknown")) {
      throw error;
    }
    const mid = Math.ceil(items.length / 2);
    logDigest(`${batchLabel}: split retry ${items.length} → ${mid} + ${items.length - mid}`);
    const first = await classifyTaggingBatch(items.slice(0, mid), config, `${batchLabel}a`);
    const second = await classifyTaggingBatch(items.slice(mid), config, `${batchLabel}b`);
    return mergeBatchOutcomes(first, second);
  }
}

async function classifyTaggingBatchOnce(
  items: DigestTaggingInput[],
  config: ReturnType<typeof getDigestLlmConfig>,
  batchLabel: string,
): Promise<BatchTaggingOutcome> {
  const completion = await callDigestTaggingCompletion(items, config, { label: batchLabel });
  const finishReason = completion.choices[0]?.finish_reason ?? "unknown";

  let content: string;
  let usedReasoningFallback: boolean;
  try {
    ({ content, usedReasoningFallback } = extractDigestMessageContent(completion.choices[0]?.message));
  } catch (extractError) {
    if (items.length > 1 && shouldRetrySplitBatch(extractError, finishReason)) {
      throw extractError;
    }
    throw extractError;
  }

  if (usedReasoningFallback) {
    logDigest(`${batchLabel}: warning: JSON taken from reasoning_content`);
  }

  const parsed = parseTaggingBatchResponse(content, items);
  logTaggingParseOutcome(batchLabel, parsed);

  // 整體 JSON／頂層 shape 失敗才整批丟出；部分 item 壞掉則 salvage 合法列。
  if (parsed.batchFailed) {
    const kind = parsed.issues[0]?.kind ?? "unknown";
    const preview = content.trim().slice(0, 400);
    const wrapped = new Error(
      `${batchLabel}: invalid JSON (finish_reason=${finishReason}, ${content.length} chars, ${kind}): ${preview}${content.length > 400 ? "…" : ""}`,
    );
    if (items.length > 1 && shouldRetrySplitBatch(wrapped, finishReason)) {
      throw wrapped;
    }
    throw wrapped;
  }

  return {
    lineById: parsed.lineById,
    llmTaggedIds: parsed.llmTaggedIds,
    titleMatched: parsed.titleMatched,
    keywordFallbackIds: parsed.keywordFallbackIds,
  };
}
