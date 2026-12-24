/**
 * Summarize 單篇 structured-output：schema／欄位驗證與錯誤分類。
 *
 * - 逐篇呼叫，沒有 batch salvage；失敗只影響該篇
 * - JSON parse failure、schema validation failure、id mismatch 分開
 * - identity 必須 trim 後等於預期 paper id；不接受錯配內容
 * - coercion 最小：trim 字串；非預期型別直接 invalid
 */
import { z } from "zod";
import {
  classifyZodIssue,
  emptyStructuredParseSummary,
  formatStructuredParseSummary,
  formatZodPath,
  normalizeStructuredId,
  parseStructuredJson,
  requireJsonObject,
  type StructuredParseSummary,
} from "./parseStructuredOutput.js";

const summarizeResponseSchema = z.object({
  id: z.string(),
  title_zh: z.string().min(1),
  summary_zh: z.string().min(1),
  topic_tags: z.array(z.string()).min(1).max(8),
});

export type SummarizeParseFailureKind = "json_parse" | "schema_validation" | "id_mismatch";

export type SummarizeRowIssueKind =
  | "invalid_type"
  | "missing_field"
  | "empty_field"
  | "id_mismatch";

export type SummarizeParseIssue =
  | { kind: "json_parse"; message: string }
  | { kind: "schema_shape"; message: string; path: string }
  | {
      kind: SummarizeRowIssueKind;
      path: string;
      message: string;
    };

export type SummarizeParsedFields = {
  titleZh: string;
  summaryZh: string;
  topicTags: string[];
};

export type SummarizeParseSummary = StructuredParseSummary;

export type SummarizeParseResult =
  | {
      ok: true;
      fields: SummarizeParsedFields;
      summary: SummarizeParseSummary;
      issues: [];
    }
  | {
      ok: false;
      failureKind: SummarizeParseFailureKind;
      summary: SummarizeParseSummary;
      issues: SummarizeParseIssue[];
    };

export class SummarizeStructuredOutputError extends Error {
  readonly parseKind: SummarizeParseFailureKind;
  readonly issues: SummarizeParseIssue[];
  readonly summary: SummarizeParseSummary;

  constructor(result: Extract<SummarizeParseResult, { ok: false }>) {
    const first = result.issues[0];
    const path = first && "path" in first && first.path ? ` at ${first.path}` : "";
    super(`summarize ${result.failureKind}${path}: ${first?.message ?? "invalid structured output"}`);
    this.name = "SummarizeStructuredOutputError";
    this.parseKind = result.failureKind;
    this.issues = result.issues;
    this.summary = result.summary;
  }
}

function classifySummarizeZodIssue(error: z.ZodError): {
  kind: SummarizeRowIssueKind;
  path: string;
  message: string;
} {
  const classified = classifyZodIssue(error, []);

  if (classified.code === "invalid_type") {
    if (classified.received === "undefined") {
      return { kind: "missing_field", path: classified.path, message: classified.message };
    }
    return { kind: "invalid_type", path: classified.path, message: classified.message };
  }

  if (classified.code === "too_small") {
    return { kind: "empty_field", path: classified.path, message: classified.message };
  }

  return { kind: "invalid_type", path: classified.path, message: classified.message };
}

function failedResult(
  failureKind: SummarizeParseFailureKind,
  issues: SummarizeParseIssue[],
  counts: { invalid?: number; unknown?: number },
): Extract<SummarizeParseResult, { ok: false }> {
  return {
    ok: false,
    failureKind,
    issues,
    summary: {
      ...emptyStructuredParseSummary(1),
      invalid: counts.invalid ?? 0,
      unknown: counts.unknown ?? 0,
      missing: 1,
    },
  };
}

export function parseSummarizeResponse(content: string, expectedId: string): SummarizeParseResult {
  const parsedJson = parseStructuredJson(content);
  if (!parsedJson.ok) {
    return failedResult("json_parse", [parsedJson.failure], {});
  }

  const objectResult = requireJsonObject(parsedJson.raw, "expected summarize object");
  if (!objectResult.ok) {
    return failedResult("schema_validation", [objectResult.failure], { invalid: 1 });
  }

  const parsed = summarizeResponseSchema.safeParse(objectResult.value);
  if (!parsed.success) {
    const classified = classifySummarizeZodIssue(parsed.error);
    return failedResult("schema_validation", [classified], { invalid: 1 });
  }

  const id = normalizeStructuredId(parsed.data.id);
  const titleZh = parsed.data.title_zh.trim();
  const summaryZh = parsed.data.summary_zh.trim();
  const topicTags = parsed.data.topic_tags.map((tag) => tag.trim()).filter(Boolean);

  if (!id) {
    return failedResult(
      "schema_validation",
      [{ kind: "missing_field", path: "id", message: "id empty after trim" }],
      { invalid: 1 },
    );
  }
  if (!titleZh) {
    return failedResult(
      "schema_validation",
      [{ kind: "empty_field", path: "title_zh", message: "title_zh empty after trim" }],
      { invalid: 1 },
    );
  }
  if (!summaryZh) {
    return failedResult(
      "schema_validation",
      [{ kind: "empty_field", path: "summary_zh", message: "summary_zh empty after trim" }],
      { invalid: 1 },
    );
  }
  if (topicTags.length === 0) {
    return failedResult(
      "schema_validation",
      [{ kind: "empty_field", path: "topic_tags", message: "topic_tags empty after trim" }],
      { invalid: 1 },
    );
  }

  if (id !== expectedId) {
    return failedResult(
      "id_mismatch",
      [
        {
          kind: "id_mismatch",
          path: formatZodPath(["id"]),
          message: `id mismatch (expected ${expectedId}, got ${id})`,
        },
      ],
      { unknown: 1 },
    );
  }

  return {
    ok: true,
    fields: { titleZh, summaryZh, topicTags },
    summary: {
      requested: 1,
      valid: 1,
      salvaged: 1,
      invalid: 0,
      missing: 0,
      duplicate: 0,
      unknown: 0,
    },
    issues: [],
  };
}

export function formatSummarizeParseSummary(summary: SummarizeParseSummary): string {
  return formatStructuredParseSummary(summary);
}
