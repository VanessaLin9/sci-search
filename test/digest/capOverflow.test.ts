import assert from "node:assert/strict";
import { test } from "node:test";
import { loadSources } from "../../src/config.js";
import { summarizeSourceStatuses } from "../../src/quality/sourceStatus.js";
import {
  buildDigestQuality,
  digestQualityLines,
} from "../../src/quality/digestQuality.js";
import { validateProcessedPapersFile } from "../../src/processedData.js";
import { capOverflow } from "../../src/digest/capOverflow.js";
import { selectFeatured } from "../../src/domain/life-science/digest/selection.js";
import type { ClassifiedPaper, DigestLine } from "../../src/types.js";

const paper = (
  id: string,
  sourceId: string,
  digestLine: DigestLine,
): ClassifiedPaper => ({
  id,
  title: id,
  sourceId,
  journal: sourceId,
  url: `https://example.test/${id}`,
  publishedDate: "2026-12-01",
  section: "biology",
  matchedKeywords: [],
  digestLine,
});

test("cap=5 per source uses line rank, source priority and title; featured and skip remain untouched", () => {
  const input = [
    ...["pnas", "nature-communications"].flatMap((source) => [
      ...["z", "y", "x", "w", "v"].map((title) =>
        paper(`${source}-${title}`, source, "line-b"),
      ),
      paper(`${source}-first`, source, "line-a"),
      paper(`${source}-skip`, source, "skip"),
      { ...paper(`${source}-featured`, source, "line-b"), featured: true },
    ]),
  ];
  const priority = new Map([
    ["nature-communications", 1],
    ["pnas", 2],
  ]);
  const result = capOverflow(input, 5, priority);
  assert.deepEqual(
    result.capped.map((p) => p.id),
    ["nature-communications-z", "pnas-z"],
  );
  for (const source of ["pnas", "nature-communications"]) {
    assert.equal(
      result.papers.filter(
        (p) => p.sourceId === source && !p.featured && p.digestLine !== "skip",
      ).length,
      5,
    );
    assert.ok(result.papers.some((p) => p.id === `${source}-first`));
    assert.ok(result.papers.some((p) => p.id === `${source}-featured`));
    assert.ok(result.papers.some((p) => p.id === `${source}-skip`));
  }
  assert.equal(capOverflow(input, 0, priority).capped.length, 12);
  assert.equal(capOverflow(input, 2, priority).capped.length, 8);
});

test("cap never changes featured A → B → preprint pools or the maxFeatured 12 result", () => {
  const input = [
    ...Array.from({ length: 7 }, (_, i) => ({
      ...paper(`a-${i}`, "pnas", "line-a"),
      abstract: "Abstract",
    })),
    ...Array.from({ length: 9 }, (_, i) => ({
      ...paper(`b-${i}`, "pnas", "line-b"),
      abstract: "Abstract",
    })),
    ...Array.from({ length: 9 }, (_, i) => ({
      ...paper(`pre-${i}`, "biorxiv", "preprint"),
      abstract: "Abstract",
    })),
  ];
  const priority = new Map([
    ["biorxiv", 0],
    ["pnas", 1],
  ]);
  const selected = selectFeatured(input, {
    maxFeatured: 12,
    priorityBySourceId: priority,
  });
  const result = capOverflow(selected.papers, 5, priority);
  assert.deepEqual(
    result.papers.filter((p) => p.featured),
    selected.papers.filter((p) => p.featured),
  );
  assert.equal(result.papers.filter((p) => p.featured).length, 12);
  assert.equal(
    result.papers.filter((p) => p.featured && p.digestLine === "preprint")
      .length,
    0,
  );
  assert.equal(result.capped.length, 4);
});

test("sourceStatus and quality preserve per-source cut counts and total, including legacy optional fields", async () => {
  const sources = (await loadSources()).filter((s) =>
    ["pnas", "nature-communications"].includes(s.id),
  );
  const capped = [
    paper("p1", "pnas", "line-b"),
    paper("p2", "pnas", "line-b"),
    paper("nc", "nature-communications", "line-a"),
  ];
  const statuses = summarizeSourceStatuses(
    sources,
    sources.map((s) => ({
      stats: { sourceId: s.id },
      status: "succeeded" as const,
    })),
    capped,
  );
  const restored = validateProcessedPapersFile({
    reportDate: "2026-12-07",
    papers: [],
    sourceStatus: statuses,
  });
  const quality = buildDigestQuality(restored);
  assert.deepEqual(quality.furtherReadingCapped, {
    total: 3,
    bySource: { pnas: 2, "nature-communications": 1 },
  });
  assert.match(
    digestQualityLines(quality).join("\n"),
    /延伸閱讀超過上限未收：PNAS 2 篇、Nature Communications 1 篇（共 3 篇）/,
  );
});
