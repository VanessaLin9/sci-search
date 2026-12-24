import { noteEndpointFallback } from "../llm/llmModelAvailability.js";
import { waitForDigestFallbackRetry } from "./digestFallbackRetry.js";
/**
 * Phase 2b：featured 逐篇 summarize（titleZh / summaryZh / topicTags）。
 *
 * 雙模型備援（featured only；PR #30；跨 provider：PR #34）：
 * - Primary：`DIGEST_LLM_MODEL` + primary key／baseUrl（timeout=`summarizeTimeoutMs`）
 * - Fallback：獨立 endpoint（`DIGEST_LLM_FALLBACK_MODEL` + `FALLBACK_API_KEY` + baseUrl，例如 Gemini）；
 *   只打 primary 最終失敗篇（timeout=`summarizeFallbackTimeoutMs`）
 *   新分工：Gemini 主模型 → NVIDIA Lightning 備援；端點仍完全由 env 決定。
 * - Shared stage budget：`summarizeStageBudgetMs`（primary + fallback 共用）
 * - 主端點 429：明確 hint ≤15s 時由 transport 等待並重試一次；長／無 hint 直接 fallback。
 *   bucket 冷卻期間跳過主端點，到期恢復；PerDay 額度耗盡則停用到本次執行結束。
 * - 529／其他 5xx／timeout／network／empty／malformed／id mismatch：不做同模型無差別 retry，直接 fallback
 * - Fallback 前檢查剩餘 budget；不足則 budget skip，該篇保留英文卡
 * - NVIDIA fallback 每篇一次；舊 Gemini fallback 保留一次 transient retry；共用 stage budget
 *
 * SDK `summarizeMaxRetries` 應為 0；retry／wait／fallback 由本層決定（避免 SDK 再撞同一個 overloaded worker）。
 * LLM HTTP 走 `callDigestChatCompletion`（gate=`digest-summarize`）。
 * 單篇 structured-output 契約 owner：`parseSummarizeResponse`。
 */
import type { Clock } from "../routing/clock.js";
import { systemClock } from "../routing/clock.js";
import {
  classifyRoutingFailure,
  type ClassifiedRoutingFailure,
} from "../routing/classifyRoutingFailure.js";
import { createRoutingBudget, MIN_USEFUL_REQUEST_MS, type RoutingBudget } from "../routing/routingBudget.js";
import { callDigestChatCompletion } from "./callDigestChat.js";
import {
  getDigestLlmConfig,
  maskApiKey,
  withDigestFallbackEndpoint,
  type DigestLlmConfig,
} from "./config.js";
import { extractDigestMessageContent } from "./extractDigestContent.js";
import { logDigest } from "./digestLog.js";
import {
  formatSummarizeParseSummary,
  parseSummarizeResponse,
  SummarizeStructuredOutputError,
  type SummarizeParseFailureKind,
} from "./parseSummarizeResponse.js";
import { emptyStructuredParseSummary, type StructuredParseSummary } from "./parseStructuredOutput.js";
import { runWithConcurrency } from "./runWithConcurrency.js";
import { llmModelUsage, observedLlmModel, type DigestSummarizeModels } from "../llm/llmModelUsage.js";
import {
  buildDigestSummarizeCompletionParams,
  estimateSummarizeCompletionTokens,
} from "./summarizePrompt.js";
import { toDigestSummarizeInput } from "./toSummarizeInput.js";
import type { DigestSummarizeStats } from "./types.js";
import type { ClassifiedPaper, SourceScope } from "../types.js";

export type PaperSummarizeFields = {
  titleZh: string;
  summaryZh: string;
  topicTags: string[];
};

export type SummarizeModelRole = "primary" | "fallback";

type SummarizeOneSuccess = {
  ok: true;
  id: string;
  fields: PaperSummarizeFields;
  role: SummarizeModelRole;
  model: string;
  observed?: string;
  durationMs: number;
};

type SummarizeOneFailure = {
  ok: false;
  id: string;
  role: SummarizeModelRole;
  model: string;
  observed?: string;
  durationMs: number;
  failure: ClassifiedRoutingFailure;
  parseKind?: SummarizeParseFailureKind | "provider_failure";
  budgetSkipped?: boolean;
};

type SummarizeOneResult = SummarizeOneSuccess | SummarizeOneFailure;

function summarizeLabel(options: {
  index: number;
  total: number;
  paper: ClassifiedPaper;
  role: SummarizeModelRole;
  attempt?: "transient-retry";
}): string {
  const idHint = options.paper.doi ?? options.paper.id;
  const attempt = options.attempt ? ` ${options.attempt}` : "";
  return `summarize ${options.index + 1}/${options.total} ${options.role}${attempt} (${idHint})`;
}

function emptyStats(): DigestSummarizeStats {
  return {
    requested: 0,
    llmSummarized: 0,
    primarySucceeded: 0,
    fallbackSucceeded: 0,
    failed: 0,
  };
}

async function attemptSummarize(options: {
  paper: ClassifiedPaper;
  index: number;
  total: number;
  scopeBySourceId: ReadonlyMap<string, SourceScope>;
  /** Already role-specific endpoint（primary 或 withDigestFallbackEndpoint）。 */
  config: DigestLlmConfig;
  role: SummarizeModelRole;
  /** Role cap before stage-budget clip（primary vs fallback timeout）. */
  configuredTimeoutMs: number;
  budget: RoutingBudget;
  attempt?: "transient-retry";
  clock: Clock;
}): Promise<SummarizeOneResult> {
  const {
    paper,
    index,
    total,
    scopeBySourceId,
    config,
    role,
    configuredTimeoutMs,
    budget,
    attempt,
    clock,
  } = options;
  const model = config.model;
  const label = summarizeLabel({ index, total, paper, role, attempt });
  const input = toDigestSummarizeInput(paper, scopeBySourceId);
  const startedAt = clock.now();
  const initialTimeoutMs = budget.requestTimeoutMs(configuredTimeoutMs);
  let observed: string | undefined;

  try {
    const completion = await callDigestChatCompletion(
      config,
      (maxTokens, useJsonResponseFormat) =>
        buildDigestSummarizeCompletionParams(input, config, useJsonResponseFormat, maxTokens),
      {
        label,
        gate: "digest-summarize",
        estimatedCompletionTokens: estimateSummarizeCompletionTokens(),
        completionFloor: 2048,
        timeoutMs: initialTimeoutMs,
        // json bare-retry 前重算 remaining budget，避免第二發沿用過期 timeout（PR #34）。
        resolveRequestTimeoutMs: () => budget.requestTimeoutMs(configuredTimeoutMs),
        // Queue wait 對齊 shared scheduler wall clock；budget 只提供 remaining 時長（PR #35）。
        resolveDeadlineAtMs: () => Date.now() + Math.max(0, budget.remainingMs()),
        maxRetries: config.summarizeMaxRetries,
      },
    );
    // HTTP 一回來就記 observed；parse／id mismatch 失敗仍要留下實際打到的 model（PR #40）
    observed = observedLlmModel(completion);

    const finishReason = completion.choices[0]?.finish_reason ?? "unknown";
    const usage = completion.usage;
    const usageHint = usage
      ? `, tokens ${usage.completion_tokens ?? "?"} completion`
      : "";
    let content: string;
    let usedReasoningFallback: boolean;
    try {
      ({ content, usedReasoningFallback } = extractDigestMessageContent(
        completion.choices[0]?.message,
      ));
    } catch (extractError) {
      const message = extractError instanceof Error ? extractError.message : String(extractError);
      throw new SummarizeStructuredOutputError({
        ok: false,
        failureKind: "json_parse",
        issues: [{ kind: "json_parse", message }],
        summary: emptyStructuredParseSummary(1),
      });
    }
    if (usedReasoningFallback) {
      logDigest(`${label}: warning: JSON taken from reasoning_content`);
    }
    if (!content?.trim()) {
      throw new SummarizeStructuredOutputError({
        ok: false,
        failureKind: "json_parse",
        issues: [{ kind: "json_parse", message: "empty output" }],
        summary: emptyStructuredParseSummary(1),
      });
    }

    const parsed = parseSummarizeResponse(content, paper.id);
    logDigest(`${label}: ${formatSummarizeParseSummary(parsed.summary)}`);
    if (!parsed.ok) {
      for (const issue of parsed.issues) {
        if (issue.kind === "json_parse" || issue.kind === "schema_shape") {
          logDigest(`${label}: ${parsed.failureKind} ${issue.kind}: ${issue.message}`);
        } else {
          logDigest(`${label}: ${parsed.failureKind} ${issue.kind} at ${issue.path}`);
        }
      }
      throw new SummarizeStructuredOutputError(parsed);
    }

    const durationMs = clock.now() - startedAt;
    logDigest(
      `${label}: ok · model=${model}` +
        (observed && observed !== model ? ` observed=${observed}` : "") +
        ` role=${role} durationMs=${durationMs} ` +
        `(${parsed.fields.topicTags.length} tags, finish_reason=${finishReason}${usageHint})`,
    );
    return {
      ok: true,
      id: paper.id,
      fields: parsed.fields,
      role,
      model,
      observed,
      durationMs,
    };
  } catch (error) {
    const durationMs = clock.now() - startedAt;
    const parseKind =
      error instanceof SummarizeStructuredOutputError ? error.parseKind : "provider_failure";
    const failure = classifyRoutingFailure(error);
    logDigest(
      `${label}: failed · model=${model}` +
        (observed && observed !== model ? ` observed=${observed}` : "") +
        ` role=${role} durationMs=${durationMs} ` +
        `kind=${failure.kind} parse=${parseKind}` +
        (failure.status != null ? ` status=${failure.status}` : "") +
        ` (${failure.message})`,
    );
    return {
      ok: false,
      id: paper.id,
      role,
      model,
      observed,
      durationMs,
      failure,
      parseKind,
    };
  }
}

async function summarizePrimaryPaper(options: {
  paper: ClassifiedPaper;
  index: number;
  total: number;
  scopeBySourceId: ReadonlyMap<string, SourceScope>;
  config: DigestLlmConfig;
  budget: RoutingBudget;
  clock: Clock;
  jitterMs: () => number;
}): Promise<SummarizeOneResult> {
  const { paper, index, total, scopeBySourceId, config, budget, clock, jitterMs } = options;
  const model = config.model;

  const timeoutMs = budget.requestTimeoutMs(config.summarizeTimeoutMs);
  if (timeoutMs < MIN_USEFUL_REQUEST_MS) {
    const label = summarizeLabel({ index, total, paper, role: "primary" });
    logDigest(
      `${label}: skipped · model=${model} role=primary reason=budget_exhausted ` +
        `remainingMs=${budget.remainingMs()}`,
    );
    return {
      ok: false,
      id: paper.id,
      role: "primary",
      model,
      durationMs: 0,
      failure: { kind: "unknown", message: "summarize budget exhausted before primary request" },
      budgetSkipped: true,
    };
  }

  const first = await attemptSummarize({
    paper,
    index,
    total,
    scopeBySourceId,
    config,
    role: "primary",
    configuredTimeoutMs: config.summarizeTimeoutMs,
    budget,
    clock,
  });
  return first;
}

async function summarizeFallbackPaper(options: {
  paper: ClassifiedPaper;
  index: number;
  total: number;
  scopeBySourceId: ReadonlyMap<string, SourceScope>;
  /** Full fallback endpoint config from withDigestFallbackEndpoint. */
  config: DigestLlmConfig;
  budget: RoutingBudget;
  clock: Clock;
  jitterMs: () => number;
}): Promise<SummarizeOneResult> {
  const { paper, index, total, scopeBySourceId, config, budget, clock } = options;
  const model = config.model;
  const label = summarizeLabel({ index, total, paper, role: "fallback" });

  // Shared budget 含 primary 等待；剩餘不足時寧可英文卡，也不拖垮 daily cron（PR #30）。
  if (!budget.canStartRequest()) {
    logDigest(
      `${label}: skipped · model=${model} role=fallback reason=budget_exhausted ` +
        `remainingMs=${budget.remainingMs()}`,
    );
    return {
      ok: false,
      id: paper.id,
      role: "fallback",
      model,
      durationMs: 0,
      failure: { kind: "unknown", message: "summarize budget exhausted before fallback request" },
      budgetSkipped: true,
    };
  }

  const timeoutMs = budget.requestTimeoutMs(config.summarizeFallbackTimeoutMs);
  if (timeoutMs < MIN_USEFUL_REQUEST_MS) {
    logDigest(
      `${label}: skipped · model=${model} role=fallback reason=budget_exhausted ` +
        `remainingMs=${budget.remainingMs()}`,
    );
    return {
      ok: false,
      id: paper.id,
      role: "fallback",
      model,
      durationMs: 0,
      failure: { kind: "unknown", message: "summarize budget exhausted before fallback request" },
      budgetSkipped: true,
    };
  }

  const attemptOptions = {
    paper,
    index,
    total,
    scopeBySourceId,
    config,
    role: "fallback" as const,
    configuredTimeoutMs: config.summarizeFallbackTimeoutMs,
    budget,
    clock,
  };
  const first = await attemptSummarize(attemptOptions);
  if (config.providerProfile?.id === "nvidia") return first;
  if (first.ok || !(await waitForDigestFallbackRetry(options, first.failure, label, [paper.id]))) {
    return first;
  }
  return attemptSummarize({ ...attemptOptions, attempt: "transient-retry" });
}

/** 對 `featured` 論文並行 summarize；primary 失敗篇再走 fallback（若有設定）。 */
export async function summarizeFeaturedPapers(options: {
  papers: ClassifiedPaper[];
  scopeBySourceId: ReadonlyMap<string, SourceScope>;
  config?: DigestLlmConfig;
  clock?: Clock;
  jitterMs?: () => number;
}): Promise<{
  fieldsById: Map<string, PaperSummarizeFields>;
  stats: DigestSummarizeStats;
  models: DigestSummarizeModels;
}> {
  const featured = options.papers.filter((paper) => paper.featured);
  const config: DigestLlmConfig = { ...(options.config ?? getDigestLlmConfig()), modelState: { stage: "summarize", role: "primary" } };
  const clock = options.clock ?? systemClock;
  const jitterMs = options.jitterMs ?? (() => Math.floor(Math.random() * 1_001));
  const fieldsById = new Map<string, PaperSummarizeFields>();
  const fallbackConfig = withDigestFallbackEndpoint(config);

  if (featured.length === 0) {
    return {
      fieldsById,
      stats: emptyStats(),
      models: {
        requested: 0,
        failed: 0,
        primary: { ...llmModelUsage(config.model), succeeded: 0 },
        ...(fallbackConfig
          ? { fallback: { ...llmModelUsage(fallbackConfig.model), succeeded: 0 } }
          : {}),
      },
    };
  }

  const budget = createRoutingBudget(clock, config.summarizeStageBudgetMs);

  logDigest(
    `summarize ${featured.length} featured paper(s) · primary=${config.model}` +
      (fallbackConfig
        ? ` fallback=${fallbackConfig.model} fallbackBase=${fallbackConfig.baseUrl}`
        : " fallback=off") +
      ` concurrency=${config.summarizeConcurrency}` +
      ` primaryTimeoutMs=${config.summarizeTimeoutMs}` +
      ` fallbackTimeoutMs=${config.summarizeFallbackTimeoutMs}` +
      ` stageBudgetMs=${config.summarizeStageBudgetMs}` +
      ` sdkRetries=${config.summarizeMaxRetries}`,
  );

  const primaryResults = await runWithConcurrency(
    featured,
    config.summarizeConcurrency,
    (paper, index) =>
      summarizePrimaryPaper({
        paper,
        index,
        total: featured.length,
        scopeBySourceId: options.scopeBySourceId,
        config,
        budget,
        clock,
        jitterMs,
      }),
  );

  let primarySucceeded = 0;
  let fallbackSucceeded = 0;
  let failed = 0;
  const primaryObserved: string[] = [];
  const fallbackObserved: string[] = [];
  const failedPapers: Array<{ paper: ClassifiedPaper; index: number }> = [];
  const parseCounts = {
    json_parse: 0,
    schema_validation: 0,
    id_mismatch: 0,
    provider_failure: 0,
  };

  const noteParseFailure = (result: SummarizeOneResult) => {
    if (result.ok) return;
    const kind = result.parseKind ?? "provider_failure";
    parseCounts[kind] += 1;
  };

  for (let index = 0; index < primaryResults.length; index += 1) {
    const result = primaryResults[index];
    if (result.ok) {
      fieldsById.set(result.id, result.fields);
      primarySucceeded += 1;
    } else {
      failedPapers.push({ paper: featured[index], index });
      noteParseFailure(result);
    }
    if (result.observed) primaryObserved.push(result.observed);
  }

  if (failedPapers.length > 0 && fallbackConfig) {
    for (const result of primaryResults) {
      if (!result.ok) noteEndpointFallback(config.modelState, result.failure.kind);
    }
    logDigest(
      `summarize fallback for ${failedPapers.length} failed paper(s) · model=${fallbackConfig.model} ` +
        `base=${fallbackConfig.baseUrl} key=${maskApiKey(fallbackConfig.apiKey)} ` +
        `concurrency=${config.summarizeFallbackConcurrency} remainingMs=${budget.remainingMs()}`,
    );

    const fallbackResults = await runWithConcurrency(
      failedPapers,
      config.summarizeFallbackConcurrency,
      ({ paper, index }) =>
        summarizeFallbackPaper({
          paper,
          index,
          total: featured.length,
          scopeBySourceId: options.scopeBySourceId,
          config: fallbackConfig,
          budget,
          clock,
          jitterMs,
        }),
    );

    for (const result of fallbackResults) {
      if (result.ok) {
        fieldsById.set(result.id, result.fields);
        fallbackSucceeded += 1;
      } else {
        failed += 1;
        noteParseFailure(result);
      }
      if (result.observed) fallbackObserved.push(result.observed);
    }
  } else if (failedPapers.length > 0) {
    failed = failedPapers.length;
    logDigest(
      `summarize fallback off · ${failed} paper(s) keep English cards (set DIGEST_LLM_FALLBACK_MODEL)`,
    );
  }

  const llmSummarized = primarySucceeded + fallbackSucceeded;
  const failedIds = featured.filter((paper) => !fieldsById.has(paper.id)).map((paper) => paper.id);
  const phaseSummary: StructuredParseSummary = {
    requested: featured.length,
    valid: llmSummarized,
    salvaged: llmSummarized,
    invalid: parseCounts.schema_validation,
    missing: failed,
    duplicate: 0,
    unknown: parseCounts.id_mismatch,
  };
  if (failedIds.length > 0) {
    logDigest(
      `WARNING chinese_incomplete stage=summarize failed=${failed} ids=${JSON.stringify(failedIds)}`,
    );
  }
  logDigest(
    `summarize done: ${llmSummarized} LLM ` +
      `(primary=${primarySucceeded}, fallback=${fallbackSucceeded}), ${failed} failed`,
  );
  logDigest(
    `summarize parse: ${formatSummarizeParseSummary(phaseSummary)} ` +
      `json_parse=${parseCounts.json_parse} schema_validation=${parseCounts.schema_validation} ` +
      `id_mismatch=${parseCounts.id_mismatch} provider_failure=${parseCounts.provider_failure}`,
  );

  return {
    fieldsById,
    stats: {
      requested: featured.length,
      llmSummarized,
      primarySucceeded,
      fallbackSucceeded,
      failed,
    },
    models: {
      requested: featured.length,
      failed,
      primary: { ...llmModelUsage(config.model, primaryObserved, config.modelState), succeeded: primarySucceeded },
      ...(fallbackConfig
        ? {
            fallback: {
              ...llmModelUsage(fallbackConfig.model, fallbackObserved, fallbackConfig.modelState),
              succeeded: fallbackSucceeded,
            },
          }
        : {}),
    },
  };
}
