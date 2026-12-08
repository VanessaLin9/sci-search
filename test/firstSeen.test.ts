import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadDigestFileConfig } from "../src/config.js";
import {
  filterPapersByIntakeWindow,
  dedupePapers,
} from "../src/filterPapers.js";
import { isPaperSeen, paperIdentityKeys } from "../src/paperIdentity.js";
import { readSeenPaperKeys } from "../src/seenPapers.js";
import { validateProcessedPapersFile } from "../src/processedData.js";
import { latePublicationLabel } from "../src/email/digestHtmlHelpers.js";
import { renderDigestHtml } from "../src/email/renderDigestHtml.js";
import type { ClassifiedPaper } from "../src/types.js";

const paper = (
  id: string,
  overrides: Partial<ClassifiedPaper> = {},
): ClassifiedPaper => ({
  id,
  title: id,
  journal: "PNAS",
  sourceId: "pnas",
  url: `https://example.test/${id}`,
  publishedDate: "2026-12-01",
  section: "biology",
  matchedKeywords: [],
  ...overrides,
});

test("first-seen window includes 14 days, excludes 15, invalid dates and never accepts future Taipei dates", () => {
  assert.equal(loadDigestFileConfig().firstSeenLookbackDays, 14);
  assert.equal(loadDigestFileConfig().maxOverflowPerSource, 5);
  const input = [
    paper("14", { publishedDate: "2026-11-22T16:00:00Z" }), // Taipei 11/23
    paper("15", { publishedDate: "2026-11-22T15:59:59Z" }),
    paper("today", { publishedDate: "2026-12-07T15:59:59Z" }),
    paper("future", { publishedDate: "2026-12-07T16:00:00Z" }),
    paper("bad", { publishedDate: "invalid" }),
  ];
  assert.deepEqual(
    filterPapersByIntakeWindow(input, "2026-12-07", 14).map((p) => p.id),
    ["14", "today"],
  );
  assert.deepEqual(
    filterPapersByIntakeWindow(input, "2026-12-07", 0).map((p) => p.id),
    ["today"],
  );
});

test("DOI, id and normalized URL aliases prevent historical and same-day duplicates across sources", () => {
  const originals = [
    paper("doi", { doi: "https://doi.org/10.1234/AbC" }),
    paper("shared-id"),
    paper("url-old", { url: "https://EXAMPLE.test/path/?b=2&a=1#old" }),
  ];
  const duplicates = [
    paper("different", { doi: "10.1234/abc", sourceId: "science" }),
    paper("shared-id", { url: "https://elsewhere.test" }),
    paper("url-new", { url: "https://example.test/path?a=1&b=2#new" }),
  ];
  const seen = new Set(originals.flatMap(paperIdentityKeys));
  assert.ok(duplicates.every((p) => isPaperSeen(p, seen)));
  assert.deepEqual(dedupePapers([...originals, ...duplicates]), originals);
  assert.equal(isPaperSeen(paper("distinct"), seen), false);
  assert.equal(
    isPaperSeen(
      paper("query-new", { url: "https://example.test/?path=/article" }),
      new Set(
        paperIdentityKeys(
          paper("query-old", { url: "https://example.test/?path=/article/" }),
        ),
      ),
    ),
    false,
    "query values remain meaningful identity, even when they end in a slash",
  );
});

test("history includes included, routing-excluded and capped identities; ignores today/future and tolerates corrupt/missing files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sci-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (date: string, data: unknown) => {
    await mkdir(join(root, date), { recursive: true });
    await writeFile(join(root, date, "papers.json"), JSON.stringify(data));
  };
  await write("2026-12-05", {
    reportDate: "2026-12-05",
    papers: [paper("included")],
    excludedPapers: [
      {
        paper: paper("excluded"),
        reason: "life-science-routing",
        verdict: "no",
      },
    ],
    furtherReadingCapped: [
      { id: "capped", url: "https://example.test/capped" },
    ],
  });
  await write("2026-12-07", {
    reportDate: "2026-12-07",
    papers: [paper("today")],
  });
  await write("2026-12-08", {
    reportDate: "2026-12-08",
    papers: [paper("future")],
  });
  await write("2026-12-04", { broken: true });
  await mkdir(join(root, "2026-12-03"));
  await mkdir(join(root, "2026-12-02"));
  await writeFile(join(root, "2026-12-02", "papers.json"), "{bad JSON");
  await write("2026-12-01", {
    reportDate: "2026-12-07",
    papers: [paper("mismatch")],
  });
  const warnings = t.mock.method(console, "warn", () => {});
  const seen = await readSeenPaperKeys("2026-12-07", root);
  for (const id of ["included", "excluded", "capped"])
    assert.ok(isPaperSeen(paper(id), seen), id);
  for (const id of ["today", "future", "mismatch"])
    assert.equal(isPaperSeen(paper(id), seen), false, id);
  assert.equal(warnings.mock.callCount(), 4);
  assert.equal(
    (await readSeenPaperKeys("2026-12-07", join(root, "absent"))).size,
    0,
  );
  assert.equal(warnings.mock.callCount(), 5);
  assert.equal(
    validateProcessedPapersFile({ reportDate: "2026-12-01", papers: [] })
      .furtherReadingCapped,
    undefined,
  );
});

test("late publication labels appear in featured source lines and overflow items only before report date", () => {
  const late = paper("late", {
    featured: true,
    digestLine: "line-b",
    publishedDate: "2026-11-22T16:00:00Z",
  });
  const overflow = paper("overflow", {
    featured: false,
    digestLine: "line-b",
    publishedDate: "2026-12-01",
  });
  const today = paper("today", {
    featured: false,
    digestLine: "line-b",
    publishedDate: "2026-12-07",
  });
  assert.equal(latePublicationLabel(late, "2026-12-07"), "11/23 發表");
  assert.equal(latePublicationLabel(today, "2026-12-07"), "");
  assert.equal(
    latePublicationLabel(
      paper("future", { publishedDate: "2026-12-08" }),
      "2026-12-07",
    ),
    "",
  );
  assert.equal(
    latePublicationLabel(
      paper("invalid", { publishedDate: "bad" }),
      "2026-12-07",
    ),
    "",
  );
  const html = renderDigestHtml({
    reportDate: "2026-12-07",
    papers: [late, overflow, today],
  });
  assert.match(html, /PNAS 11\/23 發表/);
  assert.match(html, /12\/1 發表/);
  assert.doesNotMatch(html, /12\/7 發表/);
});
