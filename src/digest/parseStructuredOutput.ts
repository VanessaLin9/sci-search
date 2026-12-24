/**
 * Digest structured-output 共用 helper（PR #31 抽出，供 translate／tagging／summarize 重用）。
 *
 * - JSON／頂層 shape 失敗與逐項 schema 失敗分開
 * - identity 只認 trim 後的字串 `id`；不靠 index／順序猜測
 * - coercion 最小：只 trim；非預期型別直接 invalid
 */
import type { z } from "zod";
import { parseJsonFromLlmContent } from "../routing/parseLlmJson.js";

export type StructuredParseSummary = {
  requested: number;
  valid: number;
  salvaged: number;
  invalid: number;
  missing: number;
  duplicate: number;
  unknown: number;
};

export type StructuredJsonFailure =
  | { kind: "json_parse"; message: string }
  | { kind: "schema_shape"; message: string; path: string };

export function emptyStructuredParseSummary(requested: number): StructuredParseSummary {
  return {
    requested,
    valid: 0,
    salvaged: 0,
    invalid: 0,
    missing: requested,
    duplicate: 0,
    unknown: 0,
  };
}

export function formatStructuredParseSummary(summary: StructuredParseSummary): string {
  return (
    `requested=${summary.requested} valid=${summary.valid} salvaged=${summary.salvaged} ` +
    `invalid=${summary.invalid} missing=${summary.missing} ` +
    `duplicate=${summary.duplicate} unknown=${summary.unknown}`
  );
}

export function formatZodPath(path: (string | number)[]): string {
  if (path.length === 0) return "(root)";
  return path
    .map((segment, index) =>
      typeof segment === "number" ? `[${segment}]` : index === 0 ? String(segment) : `.${segment}`,
    )
    .join("");
}

/** 正規化 raw／parsed id；空白-only 視為無 identity。 */
export function normalizeStructuredId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

export function extractRawStringId(row: unknown): string | undefined {
  if (!row || typeof row !== "object" || Array.isArray(row)) return undefined;
  return normalizeStructuredId((row as { id?: unknown }).id);
}

export function parseStructuredJson(
  content: string,
): { ok: true; raw: unknown } | { ok: false; failure: StructuredJsonFailure } {
  try {
    return { ok: true, raw: parseJsonFromLlmContent(content) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, failure: { kind: "json_parse", message } };
  }
}

export function requireJsonObject(
  raw: unknown,
  message = "expected object",
): { ok: true; value: Record<string, unknown> } | { ok: false; failure: StructuredJsonFailure } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      failure: { kind: "schema_shape", path: "(root)", message },
    };
  }
  return { ok: true, value: raw as Record<string, unknown> };
}

export function requireResultsArray(
  raw: unknown,
): { ok: true; results: unknown[] } | { ok: false; failure: StructuredJsonFailure } {
  const objectResult = requireJsonObject(raw, "expected object with results array");
  if (!objectResult.ok) return objectResult;

  const results = objectResult.value.results;
  if (!Array.isArray(results)) {
    return {
      ok: false,
      failure: { kind: "schema_shape", path: "results", message: "results must be an array" },
    };
  }
  return { ok: true, results };
}

export function classifyZodIssue(
  error: z.ZodError,
  pathPrefix: (string | number)[],
): { code: z.ZodIssue["code"]; path: string; message: string; field?: string | number; received?: string } {
  const issue = error.issues[0];
  const path = formatZodPath([...pathPrefix, ...issue.path]);
  const field = issue.path[issue.path.length - 1];
  return {
    code: issue.code,
    path,
    message: issue.message,
    field,
    received: issue.code === "invalid_type" ? String(issue.received) : undefined,
  };
}

export function discardAppliedId<T>(
  id: string,
  appliedById: Map<string, T>,
  blockedIds: Set<string>,
): void {
  appliedById.delete(id);
  blockedIds.add(id);
}

/**
 * 同批 expected id 第二次出現即 fail closed。
 * 回傳 true 表示這列是 duplicate occurrence（呼叫端仍應繼續做 schema 檢查）。
 */
export function noteDuplicateExpectedId<T>(options: {
  rawId: string | undefined;
  expectedSet: ReadonlySet<string>;
  seenExpectedIds: Set<string>;
  blockedIds: Set<string>;
  appliedById: Map<string, T>;
}): boolean {
  const { rawId, expectedSet, seenExpectedIds, blockedIds, appliedById } = options;
  if (!rawId || !expectedSet.has(rawId)) return false;
  if (blockedIds.has(rawId) || seenExpectedIds.has(rawId)) {
    discardAppliedId(rawId, appliedById, blockedIds);
    return true;
  }
  seenExpectedIds.add(rawId);
  return false;
}
