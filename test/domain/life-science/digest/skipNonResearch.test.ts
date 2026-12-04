import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { shouldSkipForDigest } from "../../../../src/domain/life-science/digest/skipNonResearch.js";
import type { Paper } from "../../../../src/types.js";

// Minimal identities from 2026-11-10 / 12-01 / 12-02 results and 06-10 regression data.
const natureCases = JSON.parse(
  readFileSync(
    new URL(
      "../../../fixtures/nature-nonresearch-aliases.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as (Pick<
  Paper,
  "id" | "title" | "sourceId" | "url" | "doi" | "articleType"
> & {
  expectedSkip: boolean;
})[];

for (const paper of natureCases) {
  test(`shouldSkipForDigest: real Nature example ${paper.title}`, () => {
    assert.equal(shouldSkipForDigest(paper), paper.expectedSkip);
  });
}

test("shouldSkipForDigest: news type aliases normalize case, ampersands and whitespace", () => {
  for (const articleType of [
    "News",
    " news ",
    "News & Views",
    "News And Views",
    "news & views",
    "NEWS  AND  VIEWS",
    "\tNews\u00a0&\nViews ",
    "News&Views",
    "News Feature",
    " NEWS  FEATURE ",
  ]) {
    assert.equal(
      shouldSkipForDigest({
        title: "Mapping protein interactions",
        sourceId: "nature",
        articleType,
      }),
      true,
      articleType,
    );
  }
});

test("shouldSkipForDigest: roundup fallback requires a full title, missing type and Nature source", () => {
  for (const title of [
    "Top ten news stories in 2026",
    "Biotech news from around the world",
  ]) {
    for (const articleType of [undefined, "", " \t"]) {
      assert.equal(
        shouldSkipForDigest({
          title,
          sourceId: "nature-biotechnology",
          articleType,
        }),
        true,
      );
    }
    for (const articleType of [
      "OriginalPaper",
      "BriefCommunication",
      "Research Briefings",
    ]) {
      assert.equal(
        shouldSkipForDigest({
          title,
          sourceId: "nature-biotechnology",
          articleType,
        }),
        false,
      );
    }
    for (const sourceId of ["cell", "biorxiv"]) {
      assert.equal(shouldSkipForDigest({ title, sourceId }), false);
    }
  }
  assert.equal(
    shouldSkipForDigest({
      title: " TOP  TEN NEWS STORIES IN 2027 ",
      sourceId: "nature",
    }),
    true,
  );
  for (const title of [
    "Neural responses to news stories in 2026",
    "Top ten news stories in 2026 reveal patterns of information diffusion",
    "Biotech news from around the world shapes public perception",
    "China plans ban on biotech exports",
  ]) {
    assert.equal(
      shouldSkipForDigest({ title, sourceId: "nature-biotechnology" }),
      false,
      title,
    );
  }
});

test("shouldSkipForDigest: a typeless d41586 URL alone is not a skip signal", () => {
  const paper = {
    title: "Mapping protein interactions",
    sourceId: "nature",
    url: "https://www.nature.com/articles/d41586-026-01753-9",
    doi: "10.1038/d41586-026-01753-9",
  };
  assert.equal(shouldSkipForDigest(paper), false);
});

test("shouldSkipForDigest: missing abstract alone is not skip", () => {
  assert.equal(
    shouldSkipForDigest({
      title:
        "Spatial transcriptomics maps the developing mouse brain across regions",
      sourceId: "nature-methods",
      section: "single-cell-spatial",
      matchedKeywords: ["spatial transcriptomics"],
      abstract: undefined,
    }),
    false,
  );
});

test("shouldSkipForDigest: career/advice title is skip even without abstract", () => {
  assert.equal(
    shouldSkipForDigest({
      title: "Trainee advice for a future that seems uncertain",
      sourceId: "nature-methods",
      section: "other",
      matchedKeywords: [],
    }),
    true,
  );
});

test("shouldSkipForDigest: From reading to writing skips via explicit Comment type", () => {
  assert.equal(
    shouldSkipForDigest({
      title: "From reading to writing",
      sourceId: "nature-biotechnology",
      articleType: "Comment",
      abstract:
        "DNA writing is entering a period of rapid innovation, with enzymatic and cellular approaches.",
      section: "biology",
      matchedKeywords: ["biology"],
    }),
    true,
  );
});

test("shouldSkipForDigest: short Nature research without type or primary keywords is not skip", () => {
  for (const matchedKeywords of [undefined, [], ["biology"]]) {
    assert.equal(
      shouldSkipForDigest({
        title: "Mapping protein interactions",
        sourceId: "nature-methods",
        abstract: "We map protein interactions using a new quantitative assay.",
        matchedKeywords,
      }),
      false,
    );
  }
});

test("shouldSkipForDigest: research paper with abstract is not skip", () => {
  assert.equal(
    shouldSkipForDigest({
      title: "Spatial transcriptomics maps the developing mouse brain",
      sourceId: "nature-methods",
      abstract:
        "We present a spatial transcriptomics atlas of the developing mouse brain.",
      section: "single-cell-spatial",
      matchedKeywords: ["spatial transcriptomics"],
    }),
    false,
  );
});

test("shouldSkipForDigest: preprint is never skip here", () => {
  assert.equal(
    shouldSkipForDigest({
      title: "Editorial",
      sourceId: "biorxiv",
      abstract: "",
      section: "other",
    }),
    false,
  );
});

test("shouldSkipForDigest: explicit editorial articleType is skip", () => {
  assert.equal(
    shouldSkipForDigest({
      title: "A long research-looking title about cells",
      sourceId: "nature",
      abstract: "Something.",
      articleType: "Editorial",
    }),
    true,
  );
});
