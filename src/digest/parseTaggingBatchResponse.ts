/**
 * Tagging batch structured-output：逐項驗證 + partial salvage。
 *
 * - 整體 JSON／頂層 shape 壞掉 → 整批失敗（呼叫端維持 keyword fallback）
 * - 部分 item 壞掉 → 只丟棄不安全項，合法且 identity 可確認的保留
 * - identity：`id` 優先；只有 `id` 缺漏且 normalized title 在同批唯一對應一篇預期 paper 才 title-match
 * - title-only 且能唯一對應時，先登記 identity claim 再驗證 payload；malformed duplicate 仍 fail closed
 * - `id` 存在但 unknown／duplicate，或 title 不明確／重複 → fail closed，不套用
 * - 不靠 index／順序猜測
 */
import { z } from "zod";
import { digestLineSchema } from "../domain/life-science/index.js";
import type { DigestLine } from "../types.js";
import type { DigestTaggingInput } from "./types.js";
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

const taggingResultRowSchema = z.object({
  id: z.string().optional(),
  title: z.string().optional(),
  digest_line: digestLineSchema,
});

export type TaggingRowIssueKind =
  | "invalid_type"
  | "missing_field"
  | "unknown_id"
  | "duplicate_id"
  | "ambiguous_title";

export type TaggingBatchIssue =
  | { kind: "json_parse"; message: string }
  | { kind: "schema_shape"; message: string; path?: string }
  | {
      kind: TaggingRowIssueKind;
      path: string;
      message: string;
      id?: string;
    };

export type TaggingBatchParseSummary = StructuredParseSummary;

export type TaggingBatchParseResult = {
  batchFailed: boolean;
  lineById: Map<string, DigestLine>;
  llmTaggedIds: Set<string>;
  keywordFallbackIds: string[];
  titleMatched: number;
  summary: TaggingBatchParseSummary;
  issues: TaggingBatchIssue[];
};

type ExpectedTaggingItem = Pick<DigestTaggingInput, "id" | "title">;

function classifyRowZodIssue(
  error: z.ZodError,
  rowIndex: number,
): { kind: TaggingRowIssueKind; path: string; message: string } {
  const classified = classifyZodIssue(error, ["results", rowIndex]);

  if (classified.code === "invalid_type") {
    if (classified.received === "undefined") {
      return { kind: "missing_field", path: classified.path, message: classified.message };
    }
    return { kind: "invalid_type", path: classified.path, message: classified.message };
  }

  return { kind: "invalid_type", path: classified.path, message: classified.message };
}

function batchFailure(
  items: readonly ExpectedTaggingItem[],
  issue: TaggingBatchIssue,
): TaggingBatchParseResult {
  return {
    batchFailed: true,
    lineById: new Map(),
    llmTaggedIds: new Set(),
    keywordFallbackIds: items.map((item) => item.id),
    titleMatched: 0,
    summary: emptyStructuredParseSummary(items.length),
    issues: [issue],
  };
}

export function normalizeTaggingTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, " ");
}

function optionalTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

/** 沒有字串 id 時，才允許用唯一 title 當作 identity claim。 */
function resolveTitleOnlyExpectedId(
  row: unknown,
  titleToItemIds: ReadonlyMap<string, string[]>,
): string | undefined {
  if (!row || typeof row !== "object" || Array.isArray(row)) return undefined;
  const rawRecord = row as { id?: unknown; title?: unknown };
  const idMissing =
    rawRecord.id === undefined || (typeof rawRecord.id === "string" && rawRecord.id.trim() === "");
  if (!idMissing) return undefined;
  if (typeof rawRecord.title !== "string") return undefined;
  const titleKey = normalizeTaggingTitle(rawRecord.title);
  if (!titleKey) return undefined;
  const matches = titleToItemIds.get(titleKey) ?? [];
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * 解析 tagging LLM content。
 * `items` 順序只用於 missing／keyword fallback 回報，對應 key 一律用 identity。
 */
export function parseTaggingBatchResponse(
  content: string,
  items: readonly ExpectedTaggingItem[],
): TaggingBatchParseResult {
  const expectedIds = items.map((item) => item.id);
  const expectedSet = new Set(expectedIds);
  const parsedJson = parseStructuredJson(content);
  if (!parsedJson.ok) {
    return batchFailure(items, parsedJson.failure);
  }

  const resultsResult = requireResultsArray(parsedJson.raw);
  if (!resultsResult.ok) {
    return batchFailure(items, resultsResult.failure);
  }

  const lineById = new Map<string, DigestLine>();
  const blockedIds = new Set<string>();
  const seenExpectedIds = new Set<string>();
  const issues: TaggingBatchIssue[] = [];
  let invalid = 0;
  let duplicate = 0;
  let unknown = 0;

  const titleToItemIds = new Map<string, string[]>();
  for (const item of items) {
    const key = normalizeTaggingTitle(item.title);
    const list = titleToItemIds.get(key) ?? [];
    list.push(item.id);
    titleToItemIds.set(key, list);
  }

  type TitleMatchCandidate = {
    rowIndex: number;
    titleKey: string;
  };
  const unresolvedTitleRows: TitleMatchCandidate[] = [];
  const titleMatchedIds = new Set<string>();

  resultsResult.results.forEach((row, rowIndex) => {
    const rawId = extractRawStringId(row);
    // payload 驗證前先登記可唯一對應的 title-only identity，讓 malformed duplicate 也能 fail closed。
    const titleOnlyExpectedId = rawId ? undefined : resolveTitleOnlyExpectedId(row, titleToItemIds);
    const identityId = rawId ?? titleOnlyExpectedId;
    const duplicateOccurrence = noteDuplicateExpectedId({
      rawId: identityId,
      expectedSet,
      seenExpectedIds,
      blockedIds,
      appliedById: lineById,
    });
    if (duplicateOccurrence && identityId) {
      duplicate += 1;
      issues.push({
        kind: "duplicate_id",
        path: formatZodPath(["results", rowIndex, rawId ? "id" : "title"]),
        message: rawId
          ? `duplicate id ${identityId}; all rows for this id discarded`
          : `duplicate title-match for ${identityId}; discarded`,
        id: identityId,
      });
    }

    if (!row || typeof row !== "object" || Array.isArray(row)) {
      invalid += 1;
      issues.push({
        kind: "invalid_type",
        path: formatZodPath(["results", rowIndex]),
        message: "expected object",
        id: identityId,
      });
      return;
    }

    const rawRecord = row as { id?: unknown; title?: unknown };
    if (rawRecord.id !== undefined && typeof rawRecord.id !== "string") {
      invalid += 1;
      issues.push({
        kind: "invalid_type",
        path: formatZodPath(["results", rowIndex, "id"]),
        message: "id must be a string",
        id: identityId,
      });
      return;
    }
    if (rawRecord.title !== undefined && typeof rawRecord.title !== "string") {
      invalid += 1;
      issues.push({
        kind: "invalid_type",
        path: formatZodPath(["results", rowIndex, "title"]),
        message: "title must be a string",
        id: identityId,
      });
      return;
    }

    const parsed = taggingResultRowSchema.safeParse(row);
    if (!parsed.success) {
      invalid += 1;
      const classified = classifyRowZodIssue(parsed.error, rowIndex);
      issues.push({
        ...classified,
        id: identityId,
      });
      return;
    }

    const id = normalizeStructuredId(parsed.data.id);
    const title = optionalTrimmedString(parsed.data.title);
    const digestLine = parsed.data.digest_line;

    if (id) {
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
      lineById.set(id, digestLine);
      return;
    }

    // id 缺漏才允許 title-match；有 id 的列即使 title 對得上也不改走 title。
    if (!title) {
      invalid += 1;
      issues.push({
        kind: "missing_field",
        path: formatZodPath(["results", rowIndex, "id"]),
        message: "each result needs id or title",
      });
      return;
    }

    if (titleOnlyExpectedId) {
      if (duplicateOccurrence || blockedIds.has(titleOnlyExpectedId)) {
        return;
      }
      lineById.set(titleOnlyExpectedId, digestLine);
      titleMatchedIds.add(titleOnlyExpectedId);
      return;
    }

    unresolvedTitleRows.push({
      rowIndex,
      titleKey: normalizeTaggingTitle(title),
    });
  });

  for (const candidate of unresolvedTitleRows) {
    const matches = titleToItemIds.get(candidate.titleKey) ?? [];
    unknown += matches.length === 0 ? 1 : 0;
    issues.push({
      kind: "ambiguous_title",
      path: formatZodPath(["results", candidate.rowIndex, "title"]),
      message:
        matches.length === 0
          ? "title did not uniquely match an expected paper"
          : "normalized title matches multiple expected papers",
    });
  }

  const llmTaggedIds = new Set(lineById.keys());
  const keywordFallbackIds = expectedIds.filter((id) => !lineById.has(id));
  const salvaged = lineById.size;
  const titleMatched = [...titleMatchedIds].filter((id) => lineById.has(id)).length;

  return {
    batchFailed: false,
    lineById,
    llmTaggedIds,
    keywordFallbackIds,
    titleMatched,
    summary: {
      requested: expectedIds.length,
      valid: salvaged,
      salvaged,
      invalid,
      missing: keywordFallbackIds.length,
      duplicate,
      unknown,
    },
    issues,
  };
}

export function formatTaggingBatchSummary(summary: TaggingBatchParseSummary): string {
  return formatStructuredParseSummary(summary);
}
