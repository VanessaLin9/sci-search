import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loadKeywords, loadSources } from "../../src/config.js";
import { fetchRssSource } from "../../src/fetchRss.js";
import { filterPapersByDate, filterPapersByIntakeWindow } from "../../src/filterPapers.js";
import { normalizeRssItemToPaper } from "../../src/normalize.js";
import { runPipeline } from "../../src/pipeline.js";
import {
  toProcessedPapersFile,
  validateProcessedPapersFile,
} from "../../src/processedData.js";
import { buildSourceScopeById } from "../../src/routing/sourceScope.js";
import { splitPapersByRoutingScope } from "../../src/domain/life-science/routing/route.js";
import {
  buildDigestQuality,
  digestQualityLines,
} from "../../src/quality/digestQuality.js";
import { buildSourceCoverage } from "../../src/quality/sourceCoverage.js";
import { summarizeSourceStatuses } from "../../src/quality/sourceStatus.js";
import { digestQualityMarkdown } from "../../src/quality/reportDigestQuality.js";
import { renderDigestHtml } from "../../src/email/renderDigestHtml.js";
import type { Paper } from "../../src/types.js";

const pnasXml = readFileSync(
  new URL("../fixtures/pnas/etoc-2026-12-06.xml", import.meta.url),
  "utf8",
);
const rss = (items = "") =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>Offline</title><link>https://example.test</link><description>Fixture</description>${items}</channel></rss>`;

test("PNAS RDF dc:date already becomes isoDate: issue notice is skipped, online dates match only their own day", async (t) => {
  const sources = await loadSources();
  const source = sources.find((s) => s.id === "pnas")!;
  t.mock.method(globalThis, "fetch", async () => new Response(pnasXml));
  const feed = await fetchRssSource(source);
  assert.equal(feed.items.length, 3);
  assert.equal(feed.items[1]!.pubDate, undefined);
  assert.equal(feed.items[1]!.isoDate, "2026-11-23T08:00:00.000Z");
  const papers = feed.items
    .map((item) => normalizeRssItemToPaper(item, source))
    .filter((paper): paper is Paper => paper !== null);
  assert.equal(papers.length, 2); // In This Issue retains the existing skip rule.
  assert.equal(filterPapersByDate(papers, "2026-11-23").length, 1);
  assert.equal(filterPapersByDate(papers, "2026-12-01").length, 0); // coverDate is not the online date.
  assert.equal(filterPapersByDate(papers, "2026-12-05").length, 0);
  assert.equal(filterPapersByIntakeWindow(papers, "2026-12-07", 14).length, 2);
  assert.equal(filterPapersByIntakeWindow(papers, "2026-12-08", 14).length, 1);
  const intakeCoverage = buildSourceCoverage(feed.items.map(item => item.isoDate), "2026-12-07", 0, 2);
  assert.equal(intakeCoverage.intakeCount, 2);
  assert.equal(intakeCoverage.onReportDateCount, 0);
  assert.equal(intakeCoverage.zeroReason, undefined); // Late arrivals are intake, not a missing source.
  const split = splitPapersByRoutingScope(
    papers,
    buildSourceScopeById(sources),
  );
  assert.equal(split.lifeScienceOnly.length, 0);
  assert.equal(split.broadScience.length, 2); // PNAS still goes through the broad-science gate.
});

test("coverage distinguishes empty, unusable dates, older feed, other dates and existing filters in Taipei time", () => {
  assert.equal(
    buildSourceCoverage([], "2026-12-05", 0).zeroReason,
    "empty-feed",
  );
  assert.deepEqual(
    buildSourceCoverage([undefined, "invalid", ""], "2026-12-05", 0),
    {
      rawItemCount: 3,
      missingDateCount: 3,
      reportDateItemCount: 0,
      onReportDateCount: 0,
      zeroReason: "unusable-dates",
    },
  );
  assert.equal(
    buildSourceCoverage(["2026-12-01"], "2026-12-05", 0).zeroReason,
    "feed-behind",
  );
  assert.equal(
    buildSourceCoverage(["2026-12-06"], "2026-12-05", 0).zeroReason,
    "date-mismatch",
  );
  const filtered = buildSourceCoverage(
    ["2026-12-04T16:30:00Z"],
    "2026-12-05",
    0,
  );
  assert.equal(filtered.latestItemDate, "2026-12-05");
  assert.equal(filtered.reportDateItemCount, 1);
  assert.equal(filtered.zeroReason, "filtered-out");
  assert.equal(
    buildSourceCoverage(["2026-12-04T16:30:00Z"], "2026-12-05", 1).zeroReason,
    undefined,
  );
});

test("pipeline persists raw source coverage, reports failed/zero sources in quality summary and existing empty preview", async (t) => {
  const sources = await loadSources();
  const keywords = await loadKeywords();
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input);
    // Older than the intake window: this test still exercises a missing source.
    if (url.includes("pnas.org")) return new Response(pnasXml.replaceAll("2026-11", "2026-10").replaceAll("2026-12-01", "2026-11-01"));
    if (url.includes("nmeth"))
      return new Response("<html>temporary response</html>");
    if (url.includes("science.org"))
      return new Response(
        rss(
          "<item><title>No date</title><link>https://example.test/no-date</link></item>",
        ),
      );
    if (url.includes("api.biorxiv.org")) {
      if (new URL(url).searchParams.get("category") === "cell_biology") {
        return new Response(
          JSON.stringify({
            messages: [{ status: "ok", cursor: 0, count: 1, total: 1 }],
            collection: [
              {
                title: "Orbital mechanics",
                doi: "10.1101/offline",
                date: "2026-12-05",
              },
            ],
          }),
        );
      }
      return new Response(
        JSON.stringify({
          messages: [{ status: "no posts found" }],
          collection: [],
        }),
      );
    }
    return new Response(rss());
  });
  const run = await runPipeline({
    sources,
    keywords,
    reportDate: "2026-12-05",
    scopeBySourceId: buildSourceScopeById(sources),
    rssSourceIds: ["pnas", "nature-methods", "cell", "science"],
    biorxivSourceIds: ["biorxiv"],
  });
  const statuses = summarizeSourceStatuses(sources, run.sourceResults);
  const find = (id: string) => statuses.find((s) => s.sourceId === id)!;
  assert.equal(find("pnas").coverage!.zeroReason, "feed-behind");
  assert.equal(find("pnas").coverage!.rawItemCount, 3);
  assert.equal(find("pnas").coverage!.latestItemDate, "2026-11-01");
  assert.equal(find("nature-methods").status, "failed");
  assert.equal(
    find("nature-methods").reason,
    "Feed nature-methods did not return XML",
  );
  assert.equal(find("nature-methods").coverage, undefined); // Failed fetch is not a successful empty feed.
  assert.equal(find("cell").coverage!.zeroReason, "empty-feed");
  assert.equal(find("science").coverage!.zeroReason, "unusable-dates");
  assert.equal(find("biorxiv").coverage!.zeroReason, "filtered-out"); // Raw dates counted before keyword screening.
  assert.equal(find("biorxiv").coverage!.rawItemCount, 1);
  const persisted = toProcessedPapersFile({ ...run, sourceStatus: statuses });
  const restored = validateProcessedPapersFile(
    JSON.parse(JSON.stringify(persisted)),
  );
  assert.deepEqual(restored.sourceStatus, statuses);
  const quality = buildDigestQuality(restored, "skipped-empty");
  assert.deepEqual(quality.sources.details, statuses);
  assert.ok(quality.issues.includes("source-date-unusable"));
  const lines = digestQualityLines(quality).join("\n");
  assert.match(
    lines,
    /Nature Methods（抓取失敗：Feed nature-methods did not return XML）/,
  );
  assert.match(
    lines,
    /PNAS：抓到 3 篇.*最新日期早於報告日.*最新文章日期 2026-11-01/,
  );
  assert.match(lines, /Science：抓到 1 篇.*文章日期無法判讀/);
  assert.match(lines, /Cell：抓到 0 篇.*無法據此確認沒有新文/);
  assert.match(
    lines,
    /bioRxiv：抓到 1 篇.*其中 1 篇符合報告日，但經既有篩選後為零篇/,
  );
  assert.match(renderDigestHtml(restored), /PNAS：抓到 3 篇/);
  assert.match(digestQualityMarkdown(quality), /最新文章日期 2026-11-01/);
  // A nonempty digest also exposes missing sources through the existing admin summary.
  assert.match(
    digestQualityLines(
      buildDigestQuality({
        ...restored,
        papers: [
          {
            id: "offline",
            title: "Offline",
            url: "https://example.test",
            publishedDate: "2026-12-05",
            sourceId: "cell",
            journal: "Cell",
            section: "biology",
            matchedKeywords: [],
          },
        ],
      }),
    ).join("\n"),
    /Nature Methods（抓取失敗/,
  );
});

test("partial bioRxiv failure retains successful raw counts and category reason without claiming complete coverage", async (t) => {
  const sources = await loadSources();
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const category = new URL(String(input)).searchParams.get("category");
    if (category === "cell_biology")
      throw new Error("offline category failure");
    if (category === "genomics") {
      return new Response(
        JSON.stringify({
          messages: [{ status: "ok", cursor: 0, count: 1, total: 1 }],
          collection: [
            {
              title: "Orbital mechanics",
              doi: "10.1101/partial",
              date: "2026-12-05",
            },
          ],
        }),
      );
    }
    return new Response(
      JSON.stringify({
        messages: [{ status: "no posts found" }],
        collection: [],
      }),
    );
  });
  const run = await runPipeline({
    sources,
    keywords: await loadKeywords(),
    reportDate: "2026-12-05",
    scopeBySourceId: buildSourceScopeById(sources),
    rssSourceIds: [],
    biorxivSourceIds: ["biorxiv"],
  });
  const statuses = summarizeSourceStatuses(sources, run.sourceResults);
  const biorxiv = statuses.find((s) => s.sourceId === "biorxiv")!;
  assert.equal(biorxiv.status, "failed");
  assert.match(biorxiv.reason!, /cell_biology.*offline category failure/);
  assert.equal(biorxiv.coverage!.rawItemCount, 1);
  assert.equal(biorxiv.coverage!.reportDateItemCount, 1);
  const lines = digestQualityLines(
    buildDigestQuality({
      reportDate: run.reportDate,
      papers: [],
      sourceStatus: statuses,
    }),
  ).join("\n");
  assert.match(lines, /bioRxiv（抓取失敗/);
  assert.match(lines, /部分資料（來源仍缺席）：bioRxiv/);
});

test("coverage metadata stays escaped in HTML and Markdown; legacy statuses remain compatible", () => {
  const input = {
    reportDate: "2026-12-05",
    papers: [],
    sourceStatus: [
      {
        sourceId: "offline",
        sourceName: "<script>\n# bad",
        status: "succeeded" as const,
        coverage: buildSourceCoverage([undefined], "2026-12-05", 0),
      },
    ],
  };
  assert.doesNotMatch(renderDigestHtml(input), /<script>/);
  assert.doesNotMatch(
    digestQualityMarkdown(buildDigestQuality(input)),
    /<script>|\n# bad/,
  );
  const legacy = validateProcessedPapersFile({
    reportDate: input.reportDate,
    papers: [],
    sourceStatus: [{ sourceId: "pnas", status: "succeeded" }],
  });
  assert.equal(legacy.sourceStatus![0]!.coverage, undefined);
  assert.equal(buildDigestQuality(legacy).sources.succeeded, 1);
  assert.match(
    digestQualityLines(
      buildDigestQuality({ reportDate: input.reportDate, papers: [] }),
    ).join("\n"),
    /來源完整性未知/,
  );
});
