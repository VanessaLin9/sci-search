import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  parseSummarizeResponse,
  SummarizeStructuredOutputError,
} from "../../src/digest/parseSummarizeResponse.js";

function valid(id = "p1") {
  return {
    id,
    title_zh: `標題 ${id}`,
    summary_zh: `摘要 ${id}`,
    topic_tags: ["tag-a", "tag-b"],
  };
}

describe("parseSummarizeResponse", () => {
  test("accepts a valid single-paper payload and trims strings", () => {
    const parsed = parseSummarizeResponse(
      JSON.stringify({
        id: " p1 ",
        title_zh: "  標題  ",
        summary_zh: "  摘要  ",
        topic_tags: ["  tag-a  ", "tag-b"],
      }),
      "p1",
    );

    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.deepEqual(parsed.fields, {
      titleZh: "標題",
      summaryZh: "摘要",
      topicTags: ["tag-a", "tag-b"],
    });
    assert.equal(parsed.summary.salvaged, 1);
  });

  test("classifies malformed JSON separately from schema failure", () => {
    const parsed = parseSummarizeResponse("{ not json", "p1");

    assert.equal(parsed.ok, false);
    if (parsed.ok) return;
    assert.equal(parsed.failureKind, "json_parse");
    assert.equal(parsed.issues[0]?.kind, "json_parse");
    assert.equal(parsed.summary.missing, 1);
  });

  test("classifies missing fields with a path", () => {
    const parsed = parseSummarizeResponse(
      JSON.stringify({ id: "p1", title_zh: "標題", topic_tags: ["tag-a"] }),
      "p1",
    );

    assert.equal(parsed.ok, false);
    if (parsed.ok) return;
    assert.equal(parsed.failureKind, "schema_validation");
    assert.equal(parsed.issues[0]?.kind, "missing_field");
    assert.equal(parsed.issues[0] && "path" in parsed.issues[0] ? parsed.issues[0].path : "", "summary_zh");
    assert.equal(parsed.summary.invalid, 1);
  });

  test("classifies null and wrong-type fields as schema validation", () => {
    const nullTitle = parseSummarizeResponse(
      JSON.stringify({ ...valid(), title_zh: null }),
      "p1",
    );
    const numericSummary = parseSummarizeResponse(
      JSON.stringify({ ...valid(), summary_zh: 12 }),
      "p1",
    );
    const badTags = parseSummarizeResponse(
      JSON.stringify({ ...valid(), topic_tags: "tag-a" }),
      "p1",
    );

    for (const parsed of [nullTitle, numericSummary, badTags]) {
      assert.equal(parsed.ok, false);
      if (parsed.ok) continue;
      assert.equal(parsed.failureKind, "schema_validation");
      assert.equal(parsed.issues[0]?.kind, "invalid_type");
    }
  });

  test("fail-closes id mismatch instead of applying another paper's fields", () => {
    const parsed = parseSummarizeResponse(JSON.stringify(valid("p2")), "p1");

    assert.equal(parsed.ok, false);
    if (parsed.ok) return;
    assert.equal(parsed.failureKind, "id_mismatch");
    assert.equal(parsed.summary.unknown, 1);
    assert.match(
      parsed.issues[0] && "message" in parsed.issues[0] ? parsed.issues[0].message : "",
      /expected p1, got p2/,
    );
  });

  test("rejects empty strings after trim", () => {
    const parsed = parseSummarizeResponse(
      JSON.stringify({ ...valid(), title_zh: "   " }),
      "p1",
    );

    assert.equal(parsed.ok, false);
    if (parsed.ok) return;
    assert.equal(parsed.failureKind, "schema_validation");
    assert.equal(parsed.issues[0]?.kind, "empty_field");
  });

  test("SummarizeStructuredOutputError keeps parse kind for callers", () => {
    const parsed = parseSummarizeResponse("{", "p1");
    assert.equal(parsed.ok, false);
    if (parsed.ok) return;
    const error = new SummarizeStructuredOutputError(parsed);
    assert.equal(error.parseKind, "json_parse");
    assert.match(error.message, /json_parse/);
  });
});
