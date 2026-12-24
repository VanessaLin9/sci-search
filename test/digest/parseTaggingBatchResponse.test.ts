import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  formatTaggingBatchSummary,
  parseTaggingBatchResponse,
} from "../../src/digest/parseTaggingBatchResponse.js";

const ITEMS = [
  { id: "p1", title: "Alpha Study" },
  { id: "p2", title: "Beta Study" },
  { id: "p3", title: "Gamma Study" },
  { id: "p4", title: "Delta Study" },
  { id: "p5", title: "Epsilon Study" },
] as const;

function row(id: string, digestLine: string, title?: string) {
  return title ? { id, title, digest_line: digestLine } : { id, digest_line: digestLine };
}

function body(results: unknown[]) {
  return JSON.stringify({ results });
}

describe("parseTaggingBatchResponse", () => {
  test("keeps all valid rows for a normal response", () => {
    const parsed = parseTaggingBatchResponse(
      body(ITEMS.map((item) => row(item.id, "line-b"))),
      ITEMS,
    );

    assert.equal(parsed.batchFailed, false);
    assert.equal(parsed.lineById.size, 5);
    assert.deepEqual(parsed.keywordFallbackIds, []);
    assert.deepEqual(parsed.summary, {
      requested: 5,
      valid: 5,
      salvaged: 5,
      invalid: 0,
      missing: 0,
      duplicate: 0,
      unknown: 0,
    });
  });

  test("salvages valid tagging rows when one item is invalid", () => {
    const parsed = parseTaggingBatchResponse(
      body([
        row("p1", "line-a"),
        row("p2", "line-b"),
        { id: "p3", digest_line: 123 },
        row("p4", "skip"),
        row("p5", "preprint"),
      ]),
      ITEMS,
    );

    assert.equal(parsed.batchFailed, false);
    assert.equal(parsed.lineById.get("p1"), "line-a");
    assert.equal(parsed.lineById.get("p2"), "line-b");
    assert.equal(parsed.lineById.has("p3"), false);
    assert.equal(parsed.lineById.get("p4"), "skip");
    assert.equal(parsed.lineById.get("p5"), "preprint");
    assert.deepEqual(parsed.keywordFallbackIds, ["p3"]);
    assert.equal(parsed.summary.salvaged, 4);
    assert.equal(parsed.summary.invalid, 1);
    assert.equal(parsed.summary.missing, 1);
    assert.equal(parsed.issues[0]?.kind, "invalid_type");
    assert.match(parsed.issues[0] && "path" in parsed.issues[0] ? parsed.issues[0].path : "", /results\[2\]\.digest_line/);
  });

  test("falls back for whole batch on malformed JSON", () => {
    const parsed = parseTaggingBatchResponse("{ not json", ITEMS);

    assert.equal(parsed.batchFailed, true);
    assert.equal(parsed.lineById.size, 0);
    assert.deepEqual(parsed.keywordFallbackIds, ITEMS.map((item) => item.id));
    assert.equal(parsed.issues[0]?.kind, "json_parse");
    assert.equal(parsed.summary.missing, 5);
  });

  test("falls back for whole batch when results is missing", () => {
    const parsed = parseTaggingBatchResponse(JSON.stringify({ items: [] }), ITEMS);

    assert.equal(parsed.batchFailed, true);
    assert.equal(parsed.issues[0]?.kind, "schema_shape");
  });

  test("does not apply tagging by array index when order changes", () => {
    const parsed = parseTaggingBatchResponse(
      body([
        row("p5", "line-a"),
        row("p1", "line-b"),
        row("p3", "skip"),
        row("p2", "preprint"),
        row("p4", "line-a"),
      ]),
      ITEMS,
    );

    assert.equal(parsed.lineById.get("p1"), "line-b");
    assert.equal(parsed.lineById.get("p5"), "line-a");
    assert.equal(parsed.summary.salvaged, 5);
  });

  test("never maps A paper tagging onto B when ids are wrong", () => {
    const parsed = parseTaggingBatchResponse(
      body([
        row("p1", "line-a"),
        row("not-in-batch", "line-b", "Beta Study"),
        { id: "p2", digest_line: null },
      ]),
      ITEMS.slice(0, 3),
    );

    assert.equal(parsed.lineById.get("p1"), "line-a");
    assert.equal(parsed.lineById.has("p2"), false);
    assert.equal(parsed.lineById.has("p3"), false);
    assert.equal(parsed.summary.unknown, 1);
    assert.equal(parsed.summary.invalid, 1);
    assert.deepEqual(parsed.keywordFallbackIds, ["p2", "p3"]);
  });

  test("fail-closes duplicate ids instead of keeping the first tagging row", () => {
    const parsed = parseTaggingBatchResponse(
      body([row("p1", "line-a"), row("p1", "line-b"), row("p2", "skip")]),
      ITEMS.slice(0, 2),
    );

    assert.equal(parsed.lineById.has("p1"), false);
    assert.equal(parsed.lineById.get("p2"), "skip");
    assert.deepEqual(parsed.keywordFallbackIds, ["p1"]);
    assert.equal(parsed.summary.duplicate, 1);
    assert.equal(parsed.summary.salvaged, 1);
  });

  test("fail-closes when a valid row is followed by a malformed duplicate id", () => {
    const parsed = parseTaggingBatchResponse(
      body([row("p1", "line-a"), { id: "p1", digest_line: null }, row("p2", "line-b")]),
      ITEMS.slice(0, 2),
    );

    assert.equal(parsed.lineById.has("p1"), false);
    assert.equal(parsed.lineById.get("p2"), "line-b");
    assert.equal(parsed.summary.duplicate, 1);
    assert.equal(parsed.summary.invalid, 1);
  });

  test("counts missing fields separately from wrong types", () => {
    const parsed = parseTaggingBatchResponse(
      body([row("p1", "line-a"), { id: "p2" }, { id: "p3", digest_line: null }]),
      ITEMS.slice(0, 3),
    );

    assert.equal(parsed.lineById.get("p1"), "line-a");
    assert.equal(parsed.summary.invalid, 2);
    assert.equal(parsed.issues.some((issue) => issue.kind === "missing_field"), true);
    assert.equal(parsed.issues.some((issue) => issue.kind === "invalid_type"), true);
  });

  test("title-match applies only when id is missing and normalized title is unique", () => {
    const parsed = parseTaggingBatchResponse(
      body([
        { title: "  alpha   study ", digest_line: "line-a" },
        row("p2", "line-b"),
      ]),
      ITEMS.slice(0, 2),
    );

    assert.equal(parsed.lineById.get("p1"), "line-a");
    assert.equal(parsed.lineById.get("p2"), "line-b");
    assert.equal(parsed.titleMatched, 1);
    assert.equal(parsed.summary.salvaged, 2);
  });

  test("title-match fail-closes when normalized title is ambiguous in the batch", () => {
    const items = [
      { id: "p1", title: "Same Title" },
      { id: "p2", title: "same   title" },
    ];
    const parsed = parseTaggingBatchResponse(
      body([{ title: "Same Title", digest_line: "line-a" }]),
      items,
    );

    assert.equal(parsed.lineById.size, 0);
    assert.equal(parsed.titleMatched, 0);
    assert.deepEqual(parsed.keywordFallbackIds, ["p1", "p2"]);
    assert.equal(parsed.issues.some((issue) => issue.kind === "ambiguous_title"), true);
  });

  test("does not title-match when id is present but unknown", () => {
    const parsed = parseTaggingBatchResponse(
      body([{ id: "ghost", title: "Alpha Study", digest_line: "line-a" }, row("p2", "line-b")]),
      ITEMS.slice(0, 2),
    );

    assert.equal(parsed.lineById.has("p1"), false);
    assert.equal(parsed.lineById.get("p2"), "line-b");
    assert.equal(parsed.titleMatched, 0);
    assert.equal(parsed.summary.unknown, 1);
    assert.deepEqual(parsed.keywordFallbackIds, ["p1"]);
  });

  test("does not title-match a paper whose id was duplicated", () => {
    const parsed = parseTaggingBatchResponse(
      body([
        row("p1", "line-a"),
        row("p1", "line-b"),
        { title: "Alpha Study", digest_line: "skip" },
        row("p2", "line-b"),
      ]),
      ITEMS.slice(0, 2),
    );

    assert.equal(parsed.lineById.has("p1"), false);
    assert.equal(parsed.lineById.get("p2"), "line-b");
    assert.equal(parsed.titleMatched, 0);
  });

  test("fail-closes duplicate title-only rows for the same unique paper", () => {
    const parsed = parseTaggingBatchResponse(
      body([
        { title: "Alpha Study", digest_line: "line-a" },
        { title: "alpha study", digest_line: "line-b" },
        row("p2", "skip"),
      ]),
      ITEMS.slice(0, 2),
    );

    assert.equal(parsed.lineById.has("p1"), false);
    assert.equal(parsed.lineById.get("p2"), "skip");
    assert.equal(parsed.titleMatched, 0);
    assert.equal(parsed.summary.duplicate, 1);
  });

  test("fail-closes when an id row and a title-only row claim the same paper", () => {
    const parsed = parseTaggingBatchResponse(
      body([row("p1", "line-a"), { title: "Alpha Study", digest_line: "skip" }]),
      ITEMS.slice(0, 1),
    );

    assert.equal(parsed.lineById.has("p1"), false);
    assert.equal(parsed.titleMatched, 0);
    assert.deepEqual(parsed.keywordFallbackIds, ["p1"]);
    assert.equal(parsed.summary.duplicate, 1);
  });

  test("fail-closes when a valid title-only row is followed by a malformed title-only duplicate", () => {
    const parsed = parseTaggingBatchResponse(
      body([
        { title: "Alpha Study", digest_line: "line-a" },
        { title: "Alpha Study", digest_line: null },
        row("p2", "line-b"),
      ]),
      ITEMS.slice(0, 2),
    );

    assert.equal(parsed.lineById.has("p1"), false);
    assert.equal(parsed.lineById.get("p2"), "line-b");
    assert.deepEqual(parsed.keywordFallbackIds, ["p1"]);
    assert.equal(parsed.titleMatched, 0);
    assert.equal(parsed.summary.duplicate, 1);
    assert.equal(parsed.summary.invalid, 1);
    assert.equal(parsed.issues.some((issue) => issue.kind === "duplicate_id" && issue.id === "p1"), true);
  });

  test("fail-closes when a malformed title-only row is followed by a valid title-only duplicate", () => {
    const parsed = parseTaggingBatchResponse(
      body([
        { title: "Alpha Study", digest_line: null },
        { title: "alpha study", digest_line: "line-a" },
        row("p2", "line-b"),
      ]),
      ITEMS.slice(0, 2),
    );

    assert.equal(parsed.lineById.has("p1"), false);
    assert.equal(parsed.lineById.get("p2"), "line-b");
    assert.deepEqual(parsed.keywordFallbackIds, ["p1"]);
    assert.equal(parsed.titleMatched, 0);
    assert.equal(parsed.summary.duplicate, 1);
    assert.equal(parsed.summary.invalid, 1);
  });

  test("fail-closes when an id row is followed by a malformed title-only claim for the same paper", () => {
    const parsed = parseTaggingBatchResponse(
      body([row("p1", "line-a"), { title: "Alpha Study", digest_line: null }, row("p2", "line-b")]),
      ITEMS.slice(0, 2),
    );

    assert.equal(parsed.lineById.has("p1"), false);
    assert.equal(parsed.lineById.get("p2"), "line-b");
    assert.deepEqual(parsed.keywordFallbackIds, ["p1"]);
    assert.equal(parsed.summary.duplicate, 1);
    assert.equal(parsed.summary.invalid, 1);
  });

  test("fail-closes when a valid title-only row is followed by a malformed id claim for the same paper", () => {
    const parsed = parseTaggingBatchResponse(
      body([{ title: "Alpha Study", digest_line: "line-a" }, { id: "p1", digest_line: null }, row("p2", "line-b")]),
      ITEMS.slice(0, 2),
    );

    assert.equal(parsed.lineById.has("p1"), false);
    assert.equal(parsed.lineById.get("p2"), "line-b");
    assert.deepEqual(parsed.keywordFallbackIds, ["p1"]);
    assert.equal(parsed.titleMatched, 0);
    assert.equal(parsed.summary.duplicate, 1);
    assert.equal(parsed.summary.invalid, 1);
  });

  test("fail-closes when a malformed id row is followed by a valid title-only claim for the same paper", () => {
    const parsed = parseTaggingBatchResponse(
      body([{ id: "p1", digest_line: null }, { title: "Alpha Study", digest_line: "line-a" }, row("p2", "line-b")]),
      ITEMS.slice(0, 2),
    );

    assert.equal(parsed.lineById.has("p1"), false);
    assert.equal(parsed.lineById.get("p2"), "line-b");
    assert.deepEqual(parsed.keywordFallbackIds, ["p1"]);
    assert.equal(parsed.titleMatched, 0);
    assert.equal(parsed.summary.duplicate, 1);
    assert.equal(parsed.summary.invalid, 1);
  });

  test("fail-closes when a malformed title-only row is followed by a valid id claim for the same paper", () => {
    const parsed = parseTaggingBatchResponse(
      body([{ title: "Alpha Study", digest_line: null }, row("p1", "line-a"), row("p2", "line-b")]),
      ITEMS.slice(0, 2),
    );

    assert.equal(parsed.lineById.has("p1"), false);
    assert.equal(parsed.lineById.get("p2"), "line-b");
    assert.deepEqual(parsed.keywordFallbackIds, ["p1"]);
    assert.equal(parsed.summary.duplicate, 1);
    assert.equal(parsed.summary.invalid, 1);
  });

  test("formatTaggingBatchSummary is stable for logs", () => {
    assert.equal(
      formatTaggingBatchSummary({
        requested: 5,
        valid: 4,
        salvaged: 4,
        invalid: 1,
        missing: 1,
        duplicate: 0,
        unknown: 0,
      }),
      "requested=5 valid=4 salvaged=4 invalid=1 missing=1 duplicate=0 unknown=0",
    );
  });
});
