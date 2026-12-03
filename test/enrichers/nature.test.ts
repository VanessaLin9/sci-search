import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { selectFeatured } from "../../src/domain/life-science/digest/selection.js";
import { shouldSkipForDigest } from "../../src/domain/life-science/digest/skipNonResearch.js";
import { enrichPapers, PAPER_ENRICHER_REGISTRY } from "../../src/enrichers/index.js";
import { enrichNatureMainPaper } from "../../src/enrichers/nature-main.js";
import { enrichNatureMethodsPaper } from "../../src/enrichers/nature-methods.js";
import type { Paper } from "../../src/types.js";
import { makePaper } from "../helpers/paperTestFixtures.js";

function mockHtml(t: TestContext, html: string) {
  // Mock fetchHtml's HTTP transport; every request stays offline.
  return t.mock.method(globalThis, "fetch", async () =>
    new Response(html, { headers: { "content-type": "text/html" } }),
  );
}

function naturePaper(overrides: Parameters<typeof makePaper>[0] = { id: "nature-test" }) {
  return makePaper({
    title: "Mapping protein interactions",
    sourceId: "nature-methods",
    url: "https://www.nature.com/articles/test-paper",
    ...overrides,
  });
}

test("Nature family attaches Comment type without an HTML abstract and leaves skip to digest", async (t) => {
  const fetchMock = mockHtml(t, '<meta name="dc.type" content="Comment">');
  const paper = naturePaper();
  const enriched = await enrichNatureMethodsPaper(paper);

  assert.equal(fetchMock.mock.callCount(), 1);
  assert.equal(fetchMock.mock.calls[0]?.arguments[0], paper.url);
  assert.equal(enriched.articleType, "Comment");
  assert.equal(enriched.abstract, undefined);
  assert.equal(shouldSkipForDigest(enriched), true);
});

test("Nature family retains news dc.type for digest skip instead of dropping it during enrichment", async () => {
  for (const articleType of ["News", "News And Views", " NEWS  AND  VIEWS ", "News Feature"]) {
    const paper = naturePaper({ id: "news-type", abstract: "An existing usable abstract." });
    const enriched = await enrichNatureMethodsPaper(
      paper,
      async () => `<meta name="dc.type" content="${articleType}">`,
    );
    assert.ok(enriched);
    assert.equal(enriched.articleType, articleType.trim());
    assert.equal(enriched.abstract, paper.abstract);
    assert.equal(shouldSkipForDigest(enriched), true);
  }
});

test("Nature family fills missing and teaser abstracts alongside articleType", async (t) => {
  mockHtml(t, `
    <meta name="dc.type" content="OriginalPaper">
    <meta name="description" content="We map protein interactions with a quantitative assay.">
  `);

  for (const abstract of [undefined, "Smith et al. report a new protein assay."]) {
    const enriched = await enrichNatureMethodsPaper(naturePaper({ id: "research", abstract }));
    assert.equal(enriched.articleType, "OriginalPaper");
    assert.equal(enriched.abstract, "We map protein interactions with a quantitative assay.");
    assert.equal(shouldSkipForDigest(enriched), false);
  }
});

test("enrichPapers attaches type to every shared Nature-family source even with a usable abstract", async (t) => {
  const fetchMock = mockHtml(t, `
    <meta name="dc.type" content="Editorial">
    <meta name="description" content="HTML description must not replace the existing abstract.">
  `);
  const papers = Object.entries(PAPER_ENRICHER_REGISTRY)
    .filter(([, kind]) => kind === "nature-methods")
    .map(([sourceId]) =>
      naturePaper({
        id: sourceId,
        sourceId,
        abstract: "An existing usable RSS abstract about protein interactions.",
      }),
    );

  const result = await enrichPapers(papers);

  assert.equal(fetchMock.mock.callCount(), papers.length);
  assert.equal(result.papers.length, papers.length);
  assert.equal(result.excludedCount, 0);
  assert.equal(result.enrichedCount, 0);
  for (const paper of result.papers) {
    assert.equal(paper.articleType, "Editorial", paper.sourceId);
    assert.equal(paper.abstract, papers.find((original) => original.id === paper.id)?.abstract);
    assert.equal(shouldSkipForDigest(paper), true, paper.sourceId);
  }
});

test("Nature family without dc.type keeps short research, including when the abstract is missing", async (t) => {
  mockHtml(t, "<html><head></head></html>");
  const papers = [
    naturePaper({ id: "missing-abstract" }),
    naturePaper({ id: "with-abstract", abstract: "An existing usable research abstract." }),
  ];
  const result = await enrichPapers(papers);

  assert.equal(result.excludedCount, 0);
  assert.equal(result.papers.length, 2);
  for (const [index, paper] of result.papers.entries()) {
    assert.equal(paper.articleType, undefined);
    assert.equal(paper.abstract, papers[index]?.abstract);
    assert.equal(shouldSkipForDigest(paper), false);
  }
});

test("Nature family preserves an existing articleType when HTML has none", async (t) => {
  mockHtml(t, "<html><head></head></html>");
  const enriched = await enrichNatureMethodsPaper(
    naturePaper({ id: "known-comment", articleType: "Comment" }),
  );
  assert.equal(enriched.articleType, "Comment");
  assert.equal(shouldSkipForDigest(enriched), true);
});

test("enrichPapers retains research if Nature metadata fetch fails", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Fixture HTTP failure");
  });
  t.mock.method(console, "warn", () => {});
  const paper = naturePaper({ id: "fetch-failure", abstract: "An existing research abstract." });
  const result = await enrichPapers([paper]);

  assert.deepEqual(result.papers, [paper]);
  assert.equal(result.excludedCount, 0);
  assert.equal(shouldSkipForDigest(result.papers[0]!), false);
});

test("Nature main keeps its type gating even when the abstract is already usable", async (t) => {
  mockHtml(t, '<meta name="dc.type" content="Editorial">');
  const result = await enrichPapers([
    naturePaper({ id: "nature-main-editorial", sourceId: "nature", abstract: "Usable abstract." }),
  ]);
  assert.deepEqual(result.papers, []);
  assert.equal(result.excludedCount, 1);
});

test("other journals with usable abstracts still bypass HTML enrichment", async (t) => {
  const fetchMock = mockHtml(t, "");
  const paper = makePaper({ id: "pnas-research", sourceId: "pnas", abstract: "Usable abstract." });
  const result = await enrichPapers([paper]);

  assert.equal(fetchMock.mock.callCount(), 0);
  assert.deepEqual(result.papers, [paper]);
});

// Ticket identity with a synthetic abstract: no production data or live APIs needed.
const GENETICS_PAPER: Paper = {
  id: "10.1038/s41588-026-02733-5",
  doi: "10.1038/s41588-026-02733-5",
  title:
    "Single-nucleus atlas of cell-type specific genetic regulation in the human brain",
  journal: "Nature Genetics",
  sourceId: "nature-genetics",
  publishedDate: "2026-09-23",
  url: "https://www.nature.com/articles/s41588-026-02733-5",
};
const REAL_ABSTRACT =
  "Synthetic test abstract. Single-nucleus profiling maps cell-type specific genetic regulation " +
  "in the human brain and connects regulatory variation to distinct neuronal populations.";
const TEASER = "Smith et al. report a single-nucleus atlas of the human brain.";
const TYPE_META = '<meta name="dc.type" content="OriginalPaper">';
const ABSTRACT_META = `<meta name="description" content="${REAL_ABSTRACT}">`;

function crossrefResponse(
  abstract: unknown = `<jats:p>${REAL_ABSTRACT}</jats:p>`,
): Response {
  return Response.json({ message: { abstract } });
}

function captureLogs(t: TestContext): string[] {
  const logs: string[] = [];
  for (const method of ["info", "warn"] as const) {
    t.mock.method(console, method, (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
  }
  return logs;
}

function assertPaperLog(logs: string[], paper: Paper, pattern: RegExp): void {
  assert.ok(
    logs.some(
      (line) =>
        pattern.test(line) &&
        line.includes(paper.doi ?? paper.id) &&
        line.includes(paper.title),
    ),
    `Missing paper-specific log matching ${pattern}: ${logs.join("\n")}`,
  );
}

const cases = [
  {
    sourceId: "nature-methods",
    journal: "Nature Methods",
    enrich: enrichNatureMethodsPaper,
  },
  {
    sourceId: "nature-genetics",
    journal: "Nature Genetics",
    enrich: enrichNatureMethodsPaper,
  },
  { sourceId: "nature", journal: "Nature", enrich: enrichNatureMainPaper },
];

for (const { sourceId, journal, enrich } of cases) {
  const paper: Paper = { ...GENETICS_PAPER, sourceId, journal };

  for (const htmlFails of [false, true]) {
    test(`${journal}: Crossref backfills when HTML ${htmlFails ? "throws" : "has no abstract"}`, async (t) => {
      const logs = captureLogs(t);
      const htmlFetcher = t.mock.fn(async (url: string) => {
        assert.equal(url, paper.url);
        if (htmlFails) throw new Error("HTML unavailable");
        return TYPE_META;
      });
      const fetchMock = t.mock.method(
        globalThis,
        "fetch",
        async (input: RequestInfo | URL) => {
          assert.equal(
            input,
            `https://api.crossref.org/works/${encodeURIComponent(paper.doi!)}`,
          );
          return crossrefResponse();
        },
      );

      const result = await enrich(paper, htmlFetcher);

      assert.equal(result?.abstract, REAL_ABSTRACT);
      assert.equal(htmlFetcher.mock.callCount(), 1);
      assert.equal(fetchMock.mock.callCount(), 1);
      assertPaperLog(logs, paper, /HTML.*failed/);
      assertPaperLog(logs, paper, /Crossref fallback abstract used/);
    });
  }

  test(`${journal}: HTML abstract replaces a teaser without calling Crossref`, async (t) => {
    const logs = captureLogs(t);
    const fetchMock = t.mock.method(globalThis, "fetch", async () => {
      throw new Error("Crossref must not be called");
    });

    const result = await enrich(
      { ...paper, abstract: TEASER },
      async () => TYPE_META + ABSTRACT_META,
    );

    assert.equal(result?.abstract, REAL_ABSTRACT);
    assert.equal(fetchMock.mock.callCount(), 0);
    assertPaperLog(logs, paper, /HTML abstract used/);
  });

  test(`${journal}: preserves an existing usable abstract`, async (t) => {
    captureLogs(t);
    const htmlFetcher = t.mock.fn(async () => TYPE_META + ABSTRACT_META);
    const fetchMock = t.mock.method(globalThis, "fetch", async () => {
      throw new Error("Crossref must not be called");
    });
    const existing = "An existing English abstract from RSS.";

    const result = await enrich({ ...paper, abstract: existing }, htmlFetcher);

    assert.equal(result?.abstract, existing);
    // Nature-family enrichers now fetch HTML for articleType even when an abstract exists.
    assert.equal(htmlFetcher.mock.callCount(), 1);
    assert.equal(result?.articleType, "OriginalPaper");
    assert.equal(fetchMock.mock.callCount(), 0);
  });

  test(`${journal}: RSS and HTML teasers fall through to Crossref`, async (t) => {
    const logs = captureLogs(t);
    const fetchMock = t.mock.method(globalThis, "fetch", async () =>
      crossrefResponse(),
    );

    const result = await enrich(
      { ...paper, abstract: TEASER },
      async () => TYPE_META + `<meta name="description" content="${TEASER}">`,
    );

    assert.equal(result?.abstract, REAL_ABSTRACT);
    assert.equal(fetchMock.mock.callCount(), 1);
    assertPaperLog(logs, paper, /Crossref fallback abstract used/);
  });

  const failures = [
    { name: "no abstract", response: () => Response.json({ message: {} }) },
    { name: "404", response: () => new Response(null, { status: 404 }) },
    { name: "short abstract", response: () => crossrefResponse("Too short.") },
    { name: "teaser", response: () => crossrefResponse(`${TEASER} ${TEASER}`) },
    { name: "HTTP error", response: () => new Response(null, { status: 503 }) },
    { name: "invalid JSON", response: () => new Response("invalid JSON") },
    {
      name: "network error",
      response: (): Response => {
        throw new Error("Crossref unavailable");
      },
    },
  ];

  for (const { name, response } of failures) {
    test(`${journal}: retains the paper without an abstract on HTML + Crossref failure (${name})`, async (t) => {
      const logs = captureLogs(t);
      const fetchMock = t.mock.method(globalThis, "fetch", async () =>
        response(),
      );
      const result = await enrich(
        { ...paper, abstract: TEASER },
        async () => TYPE_META,
      );

      assert.ok(result);
      assert.equal(result.id, paper.id);
      assert.equal(result.abstract, undefined);
      assert.equal(fetchMock.mock.callCount(), 1);
      assertPaperLog(logs, paper, /HTML abstract failed/);
      assertPaperLog(logs, paper, /Crossref abstract failed/);
      const selected = selectFeatured(
        [{ ...result, digestLine: "line-a" as const }],
        {
          maxFeatured: 12,
          priorityBySourceId: new Map(),
        },
      );
      assert.equal(selected.papers[0].featured, false);
      assert.equal(selected.stats.overflowLineA, 1);
    });
  }

  test(`${journal}: catches both transport errors and keeps the paper`, async (t) => {
    const logs = captureLogs(t);
    t.mock.method(globalThis, "fetch", async () => {
      throw new Error("Crossref unavailable");
    });
    const result = await enrich(paper, async () => {
      throw new Error("HTML unavailable");
    });

    assert.ok(result);
    assert.equal(result.id, paper.id);
    assert.equal(result.abstract, undefined);
    assertPaperLog(logs, paper, /HTML failed/);
    assertPaperLog(logs, paper, /Crossref abstract failed/);
  });

  test(`${journal}: logs unavailable Crossref fallback when there is no DOI`, async (t) => {
    const logs = captureLogs(t);
    const fetchMock = t.mock.method(globalThis, "fetch", async () =>
      crossrefResponse(),
    );
    const withoutDoi = { ...paper, id: "paper-without-doi", doi: undefined };

    const result = await enrich(withoutDoi, async () => TYPE_META);

    assert.equal(result?.abstract, undefined);
    assert.equal(fetchMock.mock.callCount(), 0);
    assertPaperLog(logs, withoutDoi, /HTML abstract failed/);
    assertPaperLog(logs, withoutDoi, /Crossref fallback unavailable.*no DOI/);
  });
}

test("Nature HTML skips teaser metadata to find a real abstract in a later candidate", async (t) => {
  captureLogs(t);
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    crossrefResponse(),
  );
  const result = await enrichNatureMethodsPaper(
    GENETICS_PAPER,
    async () =>
      `<meta name="description" content="${TEASER}">` +
      `<meta name="dc.description" content="${REAL_ABSTRACT}">`,
  );

  assert.equal(result.abstract, REAL_ABSTRACT);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("Nature main preserves type gating before Crossref fallback", async (t) => {
  captureLogs(t);
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    crossrefResponse(),
  );
  for (const dcType of [
    undefined,
    "",
    "Editorial",
    "News",
    "News & Views",
    "News And Views",
    "NEWS  AND  VIEWS",
    "News Feature",
    "Author Correction",
  ]) {
    const result = await enrichNatureMainPaper(
      { ...GENETICS_PAPER, sourceId: "nature" },
      async () =>
        dcType === undefined ? "" : `<meta name="dc.type" content="${dcType}">`,
    );
    assert.equal(result, null, `must exclude dc.type=${dcType}`);
  }
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("2026-09-23 Nature Genetics fixture becomes featured through registered enrichment", async (t) => {
  const logs = captureLogs(t);
  const fetchMock = t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL) => {
      if (input === GENETICS_PAPER.url) return new Response("<html></html>");
      assert.equal(
        input,
        `https://api.crossref.org/works/${encodeURIComponent(GENETICS_PAPER.doi!)}`,
      );
      return crossrefResponse();
    },
  );

  const enriched = await enrichPapers([GENETICS_PAPER]);
  assert.equal(enriched.enrichedCount, 1);
  assert.equal(enriched.excludedCount, 0);
  assert.equal(enriched.papers[0].abstract, REAL_ABSTRACT);
  const selected = selectFeatured(
    enriched.papers.map((paper) => ({
      ...paper,
      digestLine: "line-a" as const,
    })),
    { maxFeatured: 12, priorityBySourceId: new Map([["nature-genetics", 1]]) },
  );
  assert.equal(selected.papers[0].featured, true);
  assert.equal(selected.stats.overflow, 0);
  assert.equal(fetchMock.mock.callCount(), 2);
  assertPaperLog(logs, GENETICS_PAPER, /HTML abstract failed/);
  assertPaperLog(logs, GENETICS_PAPER, /Crossref fallback abstract used/);
});
