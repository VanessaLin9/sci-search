import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { shouldSkipForDigest } from "../../src/domain/life-science/digest/skipNonResearch.js";
import { enrichPapers, PAPER_ENRICHER_REGISTRY } from "../../src/enrichers/index.js";
import { enrichNatureMethodsPaper } from "../../src/enrichers/nature-methods.js";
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
