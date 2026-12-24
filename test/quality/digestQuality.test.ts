import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  buildDigestQuality,
  digestQualityLines,
} from "../../src/quality/digestQuality.js";
import { digestQualityMarkdown } from "../../src/quality/reportDigestQuality.js";
import {
  validateProcessedPapersFile,
  toProcessedPapersFile,
} from "../../src/processedData.js";
import { renderDigestHtml } from "../../src/email/renderDigestHtml.js";
import { summarizeSourceStatuses } from "../../src/quality/sourceStatus.js";
import { loadKeywords, loadSources } from "../../src/config.js";
import { runPipeline } from "../../src/pipeline.js";
import { buildSourceScopeById } from "../../src/routing/sourceScope.js";

function fixture(date: string) {
  return validateProcessedPapersFile(
    JSON.parse(
      readFileSync(
        new URL(`../fixtures/quality/${date}.json`, import.meta.url),
        "utf8",
      ),
    ),
  );
}

for (const [date, failures] of [
  ["2026-11-08", 2],
  ["2026-11-15", 2],
  ["2026-11-29", 1],
] as const) {
  test(`${date}: legacy source status is unknown; simulated missing sources remain explicit`, () => {
    const input = fixture(date);
    const legacy = buildDigestQuality(input, "skipped-empty");
    assert.equal(legacy.status, "attention");
    assert.equal(legacy.sources.known, false);
    assert.equal(legacy.chinese.featuredSummary.percent, null);
    assert.deepEqual(legacy.selected, { featured: 0, overflow: 0 });
    const oldHtml = renderDigestHtml(input);
    assert.match(oldHtml, /來源完整性未知/);
    assert.doesNotMatch(oldHtml, /已檢查設定的 RSS 來源/);
    input.sourceStatus = Array.from({ length: failures }, (_, i) => ({
      sourceId: `simulated-failure-${i}`,
      status: "failed",
    }));
    input.sourceStatus.push({
      sourceId: "simulated-unread",
      status: "not-attempted",
    });
    const quality = buildDigestQuality(input, "skipped-empty");
    assert.equal(quality.sources.failed.length, failures);
    const html = renderDigestHtml(input);
    assert.match(html, /來源失敗：simulated-failure-0/);
    assert.match(html, /未讀取來源：simulated-unread/);
    assert.match(digestQualityLines(quality).join("\n"), /因空信未寄/);
  });
}

test("12/02: successful process and sent email still report incomplete Chinese and fallback", () => {
  const input = fixture("2026-12-02");
  const q = buildDigestQuality(input, "sent");
  assert.equal(q.status, "attention");
  assert.deepEqual(q.selected, { featured: 12, overflow: 42 });
  assert.deepEqual(q.chinese.featuredSummary, {
    completed: 10,
    total: 12,
    percent: 83.3,
  });
  assert.deepEqual(q.chinese.overflowTitle, {
    completed: 18,
    total: 42,
    percent: 42.9,
  });
  assert.ok(q.issues.includes("chinese-incomplete"));
  assert.ok(q.issues.includes("llm-fallback"));
  for (const stage of ["summarize", "translate"]) {
    const m = q.models.find((m) => m.stage === stage)!;
    assert.equal(m.primarySucceeded, 0);
    assert.match(m.primaryModel, /無成功（請求：/);
    assert.equal(m.fallbackModel, "gemini-3.5-flash-lite");
    assert.equal(m.fallbackSucceeded, stage === "summarize" ? 10 : 18);
    assert.equal(m.failed, stage === "summarize" ? 2 : 24);
  }
  const html = renderDigestHtml({ ...input, modelFooter: input });
  assert.match(html, /summarize: 無成功（請求：meta\/muse-glimmer-30b） 0\/12/);
  assert.match(digestQualityMarkdown(q), /83.3%/);
  input.digest!.models!.summarize!.primary.observed = ["response-from-unusable-completion"];
  assert.match(buildDigestQuality(input, "sent").models.find((m) => m.stage === "summarize")!.primaryModel, /無成功/);
  assert.doesNotMatch(buildDigestQuality(input, "sent").models.find((m) => m.stage === "summarize")!.primaryModel, /response-from-unusable-completion/);
});

test("only complete fields, successful sources, primary results and actual send give complete status", () => {
  const input = fixture("2026-12-02");
  input.sourceStatus = [{ sourceId: "fixture", status: "succeeded" }];
  for (const paper of input.papers) {
    paper.summaryZh = "中文摘要";
    paper.titleZh = "中文標題";
  }
  input.routing!.stats.llmClassified = 88;
  input.routing!.stats.keywordFallbackClassified = 0;
  const d = input.digest!;
  d.tagging.llmTagged = d.tagging.llmClassified;
  d.tagging.fallback = 0;
  d.tagging.failures = 0;
  for (const stats of [d.summarize!, d.translate!]) {
    stats.primarySucceeded = stats.requested;
    stats.fallbackSucceeded = 0;
    stats.failed = 0;
  }
  assert.equal(buildDigestQuality(input, "sent").status, "complete");
  for (const outcome of ["pending", "failed", "dry-run"] as const) {
    assert.equal(buildDigestQuality(input, outcome).status, "attention");
  }
  input.papers[0]!.summaryZh = "  ";
  assert.ok(
    buildDigestQuality(input, "sent").issues.includes("chinese-incomplete"),
  );
});

test("all legacy fixtures parse and missing model counters are unknown rather than assumed primary success", () => {
  const input = fixture("2026-12-02");
  delete input.digest!.models;
  delete input.digest!.summarize!.primarySucceeded;
  delete input.digest!.summarize!.fallbackSucceeded;
  const q = buildDigestQuality(input, "sent");
  assert.ok(q.issues.includes("llm-status-unknown"));
  assert.match(
    q.models.find((m) => m.stage === "summarize")!.primaryModel,
    /成功數未知/,
  );
});

test("pipeline distinguishes zero matching RSS/API from failed RSS and partially failed bioRxiv; persists statuses", async (t) => {
  const sources = await loadSources();
  const keywords = await loadKeywords();
  let failCategory = true;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("api.biorxiv.org")) {
      if (
        failCategory &&
        new URL(url).searchParams.get("category") === "cell_biology"
      )
        throw new Error("offline category failure");
      return new Response(
        JSON.stringify({
          messages: [{ status: "no posts found" }],
          collection: [],
        }),
      );
    }
    if (url.includes("nmeth")) return new Response("<html>not XML</html>");
    return new Response(
      '<?xml version="1.0"?><rss version="2.0"><channel><title>Empty</title><link>https://example.test</link><description>Fixture</description></channel></rss>',
    );
  });
  const run = await runPipeline({
    sources,
    keywords,
    reportDate: "2026-11-08",
    scopeBySourceId: buildSourceScopeById(sources),
    rssSourceIds: sources
      .filter((source) => source.kind === "rss")
      .map((source) => source.id),
    biorxivSourceIds: ["biorxiv"],
  });
  const statuses = summarizeSourceStatuses(sources, run.sourceResults);
  assert.equal(
    statuses.find((s) => s.sourceId === "cell")!.status,
    "succeeded",
  );
  assert.equal(
    statuses.find((s) => s.sourceId === "nature-methods")!.status,
    "failed",
  );
  assert.equal(
    statuses.find((s) => s.sourceId === "biorxiv")!.status,
    "failed",
  );
  assert.match(
    statuses.find((s) => s.sourceId === "biorxiv")!.reason!,
    /cell_biology/,
  );
  assert.equal(
    sources.some((source) => source.id === "elife"),
    false,
  );
  assert.equal(
    statuses.some((status) => status.status === "not-attempted"),
    false,
  );
  assert.equal(
    buildDigestQuality({
      reportDate: "2026-11-08",
      papers: [],
      sourceStatus: statuses,
    }).issues.includes("source-not-attempted"),
    false,
  );
  const persisted = toProcessedPapersFile({ ...run, sourceStatus: statuses });
  assert.deepEqual(
    validateProcessedPapersFile(JSON.parse(JSON.stringify(persisted)))
      .sourceStatus,
    statuses,
  );
  failCategory = false;
  const zeroApi = await runPipeline({
    sources,
    keywords,
    reportDate: "2026-11-08",
    scopeBySourceId: buildSourceScopeById(sources),
    rssSourceIds: [],
    biorxivSourceIds: ["biorxiv"],
  });
  assert.equal(zeroApi.sourceResults[0]!.status, "succeeded");
  assert.equal(zeroApi.sourceResults[0]!.papers.length, 0);
});

test("summary escapes source/model metadata", () => {
  const input = fixture("2026-11-08");
  input.sourceStatus = [{ sourceId: "<script>\n# fake", status: "failed" }];
  const markdown = digestQualityMarkdown(buildDigestQuality(input));
  assert.doesNotMatch(markdown, /<script>|\n# fake/);
  assert.match(markdown, /&lt;script&gt;/);
});

test("whole spatial stage throw with zero classified count still exposes rule fallback and failures", () => {
  const input = fixture("2026-12-02");
  input.digest!.tagging.llmClassified = 0;
  const q = buildDigestQuality(input, "sent");
  const spatial = q.models.find((m) => m.stage === "spatial")!;
  assert.equal(spatial.requested, 28);
  assert.equal(spatial.failed, 28);
  assert.equal(spatial.fallbackSucceeded, 28);
  assert.equal(spatial.fallbackModel, "規則備援");
});
