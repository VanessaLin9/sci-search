/**
 * Tagging batch structured-output：逐項驗證 + partial salvage。
 *
 * - 整體 JSON／頂層 shape 壞掉 → 整批失敗（呼叫端維持 keyword fallback）
 * - 部分 item 壞掉 → 只丟棄不安全項，合法且 identity 可確認的保留
 * - identity：`id` 優先；只有 `id` 缺漏且 normalized title 在同批唯一對應一篇預期 paper 才 title-match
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
    digestLine: DigestLine;
  };
  const titleMatchCandidates: TitleMatchCandidate[] = [];

  resultsResult.results.forEach((row, rowIndex) => {
    const rawId = extractRawStringId(row);
    const duplicateOccurrence = noteDuplicateExpectedId({
      rawId,
      expectedSet,
      seenExpectedIds,
      blockedIds,
      appliedById: lineById,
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

    if (!row || typeof row !== "object" || Array.isArray(row)) {
      invalid += 1;
      issues.push({
        kind: "invalid_type",
        path: formatZodPath(["results", rowIndex]),
        message: "expected object",
        id: rawId,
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
        id: rawId,
      });
      return;
    }
    if (rawRecord.title !== undefined && typeof rawRecord.title !== "string") {
      invalid += 1;
      issues.push({
        kind: "invalid_type",
        path: formatZodPath(["results", rowIndex, "title"]),
        message: "title must be a string",
        id: rawId,
      });
      return;
    }

    const parsed = taggingResultRowSchema.safeParse(row);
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

    titleMatchCandidates.push({
      rowIndex,
      titleKey: normalizeTaggingTitle(title),
      digestLine,
    });
  });

  const titleClaims = new Map<string, TitleMatchCandidate[]>();
  for (const candidate of titleMatchCandidates) {
    const matches = titleToItemIds.get(candidate.titleKey) ?? [];
    if (matches.length !== 1) {
      unknown += matches.length === 0 ? 1 : 0;
      issues.push({
        kind: "ambiguous_title",
        path: formatZodPath(["results", candidate.rowIndex, "title"]),
        message:
          matches.length === 0
            ? "title did not uniquely match an expected paper"
            : "normalized title matches multiple expected papers",
      });
      continue;
    }

    const matchedId = matches[0]!;
    const claims = titleClaims.get(matchedId) ?? [];
    claims.push(candidate);
    titleClaims.set(matchedId, claims);
  }

  let titleMatched = 0;
  for (const [matchedId, claims] of titleClaims) {
    if (claims.length !== 1) {
      duplicate += claims.length - 1;
      blockedIds.add(matchedId);
      lineById.delete(matchedId);
      issues.push({
        kind: "duplicate_id",
        path: formatZodPath(["results", claims[1]!.rowIndex, "title"]),
        message: `duplicate title-match for ${matchedId}; discarded`,
        id: matchedId,
      });
      continue;
    }

    if (blockedIds.has(matchedId) || lineById.has(matchedId)) {
      continue;
    }

    lineById.set(matchedId, claims[0]!.digestLine);
    titleMatched += 1;
  }

  const llmTaggedIds = new Set(lineById.keys());
  const keywordFallbackIds = expectedIds.filter((id) => !lineById.has(id));
  const salvaged = lineById.size;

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
