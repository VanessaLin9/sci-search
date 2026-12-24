/**
 * Translate batch structured-output：逐項驗證 + partial salvage（PR #31）。
 *
 * - 整體 JSON／頂層 shape 壞掉 → 整批失敗（呼叫端維持英文 fallback）
 * - results 內部分 item 壞掉 → 只丟棄不安全項，合法且 id 可確認的保留
 * - identity 只認 `id`；不靠 index／順序／title（避免 A→B 錯配）
 * - 同批 duplicate `id`：fail closed，該 id 全部不寫入；malformed／空標題 duplicate 仍計入 invalid（PR #31 review）
 * - 觸發：2026-07-31 單列 `invalid_type` 曾讓整批 titleZh 消失
 */
import { z } from "zod";
import {
  classifyZodIssue,
  emptyStructuredParseSummary,
  extractRawStringId,
  formatStructuredParseSummary,
  formatZodPath,
  normalizeStructuredId,
  noteDuplicateExpectedId,
  parseStructuredJson,
  requireResultsArray,
  type StructuredParseSummary,
} from "./parseStructuredOutput.js";

const translateRowSchema = z.object({
  id: z.string().min(1),
  title_zh: z.string().min(1),
});

export type TranslateRowIssueKind =
  | "invalid_type"
  | "missing_field"
  | "empty_title"
  | "unknown_id"
  | "duplicate_id";

export type TranslateBatchIssue =
  | { kind: "json_parse"; message: string }
  | { kind: "schema_shape"; message: string; path?: string }
  | {
      kind: TranslateRowIssueKind;
      path: string;
      message: string;
      id?: string;
    };

export type TranslateBatchParseSummary = StructuredParseSummary;

export type TranslateBatchParseResult = {
  /** 整批 JSON／頂層 shape 失敗時為 true；呼叫端應整批 fallback。 */
  batchFailed: boolean;
  titleZhById: Map<string, string>;
  failedIds: string[];
  summary: TranslateBatchParseSummary;
  issues: TranslateBatchIssue[];
};

function classifyRowZodIssue(
  error: z.ZodError,
  rowIndex: number,
): { kind: TranslateRowIssueKind; path: string; message: string } {
  const classified = classifyZodIssue(error, ["results", rowIndex]);

  if (classified.code === "invalid_type") {
    if (classified.received === "undefined") {
      return { kind: "missing_field", path: classified.path, message: classified.message };
    }
    return { kind: "invalid_type", path: classified.path, message: classified.message };
  }

  if (classified.code === "too_small") {
    if (classified.field === "title_zh") {
      return { kind: "empty_title", path: classified.path, message: classified.message };
    }
    if (classified.field === "id") {
      return { kind: "missing_field", path: classified.path, message: classified.message };
    }
  }

  return { kind: "invalid_type", path: classified.path, message: classified.message };
}

function batchFailure(
  expectedIds: readonly string[],
  issue: TranslateBatchIssue,
): TranslateBatchParseResult {
  return {
    batchFailed: true,
    titleZhById: new Map(),
    failedIds: [...expectedIds],
    summary: emptyStructuredParseSummary(expectedIds.length),
    issues: [issue],
  };
}

/**
 * 解析 translate LLM content（PR #31）。
 * `expectedIds` 順序只用於 missing 回報，對應 key 一律用 `id`。
 */
export function parseTranslateBatchResponse(
  content: string,
  expectedIds: readonly string[],
): TranslateBatchParseResult {
  const expectedSet = new Set(expectedIds);
  const parsedJson = parseStructuredJson(content);
  if (!parsedJson.ok) {
    return batchFailure(expectedIds, parsedJson.failure);
  }

  const resultsResult = requireResultsArray(parsedJson.raw);
  if (!resultsResult.ok) {
    return batchFailure(expectedIds, resultsResult.failure);
  }

  const titleZhById = new Map<string, string>();
  const blockedIds = new Set<string>();
  const seenExpectedIds = new Set<string>();
  const issues: TranslateBatchIssue[] = [];
  let invalid = 0;
  let duplicate = 0;
  let unknown = 0;

  resultsResult.results.forEach((row, rowIndex) => {
    // 先從 raw row 擷取 id：malformed 列仍要參與 duplicate fail-closed（PR #31 review）。
    const rawId = extractRawStringId(row);
    const duplicateOccurrence = noteDuplicateExpectedId({
      rawId,
      expectedSet,
      seenExpectedIds,
      blockedIds,
      appliedById: titleZhById,
    });
    if (duplicateOccurrence && rawId) {
      duplicate += 1;
      issues.push({
        kind: "duplicate_id",
        path: formatZodPath(["results", rowIndex, "id"]),
        message: `duplicate id ${rawId}; all rows for this id discarded`,
        id: rawId,
      });
    }

    // duplicate 仍繼續做 schema／trim 檢查，避免 ordering 改變 invalid 計數（PR #31 review）。
    const parsed = translateRowSchema.safeParse(row);
    if (!parsed.success) {
      invalid += 1;
      const classified = classifyRowZodIssue(parsed.error, rowIndex);
      issues.push({
        ...classified,
        id: rawId,
      });
      return;
    }

    const id = normalizeStructuredId(parsed.data.id);
    const titleZh = parsed.data.title_zh.trim();
    if (!id || !titleZh) {
      invalid += 1;
      issues.push({
        kind: !id ? "missing_field" : "empty_title",
        path: formatZodPath(["results", rowIndex, !id ? "id" : "title_zh"]),
        message: !id ? "id empty after trim" : "title_zh empty after trim",
        id,
      });
      return;
    }

    if (!expectedSet.has(id)) {
      unknown += 1;
      issues.push({
        kind: "unknown_id",
        path: formatZodPath(["results", rowIndex, "id"]),
        message: `unknown id ${id}`,
        id,
      });
      return;
    }

    if (duplicateOccurrence || blockedIds.has(id)) {
      return;
    }

    titleZhById.set(id, titleZh);
  });

  const failedIds = expectedIds.filter((id) => !titleZhById.has(id));
  const salvaged = titleZhById.size;

  return {
    batchFailed: false,
    titleZhById,
    failedIds,
    summary: {
      requested: expectedIds.length,
      // valid 與 salvaged 皆為最終寫入數，避免手動 counter 與 map 不同步。
      valid: salvaged,
      salvaged,
      invalid,
      missing: failedIds.length,
      duplicate,
      unknown,
    },
    issues,
  };
}

export function formatTranslateBatchSummary(summary: TranslateBatchParseSummary): string {
  return formatStructuredParseSummary(summary);
}
