import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type {
  ChatCompletion,
  ChatCompletionCreateParamsNonStreaming,
} from "openai/resources/chat/completions";
import { loadKeywords, loadDigestFileConfig } from "../../src/config.js";
import {
  createDigestLlmClient,
  resetDigestLlmClientCache,
} from "../../src/digest/digestLlmClient.js";
import {
  createRoutingLlmClient,
  resetRoutingLlmClientCache,
} from "../../src/routing/routingLlmClient.js";
import { runPipeline } from "../../src/pipeline.js";
import {
  toProcessedPapersFile,
  validateProcessedPapersFile,
} from "../../src/processedData.js";
import { summarizeSourceStatuses } from "../../src/quality/sourceStatus.js";
import {
  buildDigestQuality,
  digestQualityLines,
} from "../../src/quality/digestQuality.js";
import { renderDigestHtml } from "../../src/email/renderDigestHtml.js";
import type { Source } from "../../src/types.js";
import { installPipelineTestEnv } from "../helpers/pipelineTestEnv.js";

function completion(data: unknown): ChatCompletion {
  return {
    id: "offline",
    object: "chat.completion",
    created: 0,
    model: "test-model",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: JSON.stringify(data),
          refusal: null,
        },
        finish_reason: "stop",
        logprobs: null,
      },
    ],
  };
}
function payload(params: ChatCompletionCreateParamsNonStreaming) {
  const content = params.messages.find((m) => m.role === "user")?.content;
  assert.equal(typeof content, "string");
  return JSON.parse(
    (content as string).slice((content as string).indexOf("{")),
  ) as { papers: Array<{ id: string }>; paper: { id: string } };
}

test("pipeline: history before routing, cap before LLM, persistent identities prevent recurrence, same-day reruns stay stable", async (t) => {
  installPipelineTestEnv();
  resetDigestLlmClientCache();
  resetRoutingLlmClientCache();
  t.after(() => {
    resetDigestLlmClientCache();
    resetRoutingLlmClientCache();
  });
  const root = await mkdtemp(join(tmpdir(), "sci-intake-e2e-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source: Source = {
    id: "offline",
    name: "離線來源",
    publisher: "Offline",
    kind: "rss",
    url: "https://feed.test/rss",
    scope: "broad-science",
    priority: 1,
  };
  const old = (id: string, overrides: Record<string, unknown> = {}) => ({
    id,
    title: id,
    journal: source.name,
    sourceId: source.id,
    url: `https://paper.test/${id}`,
    publishedDate: "2026-12-01",
    section: "biology",
    matchedKeywords: [],
    ...overrides,
  });
  await mkdir(join(root, "2026-12-05"));
  await writeFile(
    join(root, "2026-12-05", "papers.json"),
    JSON.stringify({
      reportDate: "2026-12-05",
      papers: [old("prior-doi", { doi: "10.1234/SEEN" })],
      excludedPapers: [
        {
          paper: old("https://paper.test/seen-id"),
          reason: "life-science-routing",
          verdict: "no",
        },
      ],
      furtherReadingCapped: [
        { id: "prior-url", url: "https://paper.test/seen-url/" },
      ],
    }),
  );
  const item = (id: string, date = "2026-12-01", guid = "") =>
    `<item><title>Molecular biology ${id}</title><link>https://paper.test/${id}</link><guid>${guid || `https://paper.test/${id}`}</guid><pubDate>${date}</pubDate><description>Full English research abstract describing molecular biology.</description></item>`;
  const fresh = Array.from({ length: 27 }, (_, i) =>
    item(`new-${String(i).padStart(2, "0")}`),
  ).join("");
  const xml = `<rss version="2.0"><channel><title>Offline</title><link>https://feed.test</link><description>Offline</description>${fresh}${item("excluded")}${item("new-00")}${item("seen-doi", "2026-12-07", "10.1234/seen")}${item("seen-id")}${item("seen-url/#fragment")}${item("too-old", "2026-11-22")}${item("future", "2026-12-08")}</channel></rss>`;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    assert.equal(
      String(input),
      source.url,
      "all LLM calls must use fake clients; no live fetch",
    );
    return new Response(xml);
  });
  const routingIds: string[] = [];
  const spatialIds: string[] = [];
  // Spy on the actual cached LLM clients, returning offline completions.
  t.mock.method(
    createRoutingLlmClient().chat.completions,
    "create",
    async (params: ChatCompletionCreateParamsNonStreaming) => {
      const { papers } = payload(params);
      const system = String(params.messages[0]!.content);
      if (system.includes("spatial_confidence")) {
        spatialIds.push(...papers.map((p) => p.id));
        return completion({
          results: papers.map((p) => ({ id: p.id, spatial_confidence: 0.2 })),
        });
      }
      routingIds.push(...papers.map((p) => p.id));
      return completion({
        results: papers.map((p) => ({
          id: p.id,
          verdict: p.id.endsWith("/excluded") ? "no" : "yes",
        })),
      });
    },
  );
  const summarizeIds: string[] = [];
  const translateIds: string[] = [];
  // Summarize uses a timeout-specific cached client, so cover that client too.
  const digestHandler = async (
    params: ChatCompletionCreateParamsNonStreaming,
  ) => {
    const body = payload(params);
    if (body.paper) {
      summarizeIds.push(body.paper.id);
      return completion({
        id: body.paper.id,
        title_zh: "測試譯名",
        summary_zh: "測試摘要",
        topic_tags: ["test"],
      });
    }
    translateIds.push(...body.papers.map((p) => p.id));
    return completion({
      results: body.papers.map((p) => ({ id: p.id, title_zh: "測試譯名" })),
    });
  };
  t.mock.method(
    createDigestLlmClient(undefined, { maxRetries: 0 }).chat.completions,
    "create",
    digestHandler,
  );
  t.mock.method(
    createDigestLlmClient(undefined, {
      timeoutMs: loadDigestFileConfig().summarizeTimeoutMs,
      maxRetries: 0,
    }).chat.completions,
    "create",
    digestHandler,
  );
  const options = {
    sources: [source],
    keywords: await loadKeywords(),
    reportDate: "2026-12-07",
    scopeBySourceId: new Map([[source.id, source.scope]]),
    rssSourceIds: [source.id],
    biorxivSourceIds: [],
    historyRoot: root,
  };
  const first = await runPipeline(options);
  assert.equal(routingIds.length, 28); // 27 candidates + one routing exclusion, seen items never reach gate.
  assert.equal(spatialIds.length, 27);
  assert.equal(first.routing.excluded.length, 1);
  assert.equal(first.digest.selection.featured, 12);
  assert.equal(first.digest.selection.overflow, 5);
  assert.equal(first.digest.selection.total, 17);
  assert.equal(summarizeIds.length, 12);
  assert.equal(translateIds.length, 5);
  assert.equal(first.digest.summarize.llmSummarized, 12);
  assert.equal(first.digest.translate.llmTranslated, 5);
  const capped = first.digest.furtherReadingCapped!;
  assert.equal(capped.length, 10);
  for (const p of capped) {
    assert.ok(!summarizeIds.includes(p.id));
    assert.ok(!translateIds.includes(p.id));
  }
  const statuses = summarizeSourceStatuses(
    [source],
    first.sourceResults,
    capped,
  );
  const persisted = validateProcessedPapersFile(
    toProcessedPapersFile({ ...first, sourceStatus: statuses }),
  );
  assert.equal(persisted.furtherReadingCapped!.length, 10);
  assert.deepEqual(Object.keys(persisted.furtherReadingCapped![0]!).sort(), [
    "doi",
    "id",
    "url",
  ]);
  const quality = buildDigestQuality(persisted);
  assert.deepEqual(quality.furtherReadingCapped, {
    total: 10,
    bySource: { offline: 10 },
  });
  assert.equal(statuses[0]!.furtherReadingCapped, 10);
  assert.match(
    digestQualityLines(quality).join("\n"),
    /延伸閱讀超過上限未收：離線來源 10 篇（共 10 篇）/,
  );
  const html = renderDigestHtml(persisted);
  for (const p of capped) assert.ok(!html.includes(p.title));
  await mkdir(join(root, options.reportDate));
  await writeFile(
    join(root, options.reportDate, "papers.json"),
    JSON.stringify(persisted),
  );
  const rerun = await runPipeline(options);
  assert.deepEqual(rerun.papers, first.papers);
  assert.deepEqual(rerun.digest.furtherReadingCapped, capped);
  const beforeNext = routingIds.length;
  const next = await runPipeline({ ...options, reportDate: "2026-12-08" });
  // The only new candidate on 12/08 is the formerly future paper.
  assert.deepEqual(routingIds.slice(beforeNext), ["https://paper.test/future"]);
  assert.equal(next.papers.length, 1);
});
