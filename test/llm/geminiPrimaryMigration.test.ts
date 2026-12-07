import { summarizeFeaturedPapers } from "../../src/digest/summarizePapers.js";
import { translateOverflowTitles } from "../../src/digest/translateTitles.js";
import { resetDigestLlmClientCache } from "../../src/digest/digestLlmClient.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, test } from "node:test";
import { APIError } from "openai/core/error.js";
import { classifyBroadSciencePapers } from "../../src/routing/classifyBroadScience.js";
import { routeLifeSciencePapers } from "../../src/routing/routeLifeScience.js";
import { classifySpatialWithLlm } from "../../src/digest/classifySpatial.js";
import {
  getDigestLlmConfig,
  withDigestFallbackEndpoint,
} from "../../src/digest/config.js";
import { getRoutingLlmConfig } from "../../src/routing/config.js";
import { classifyRoutingFailure } from "../../src/routing/classifyRoutingFailure.js";
import { normalizeLlmModelId } from "../../src/llm/llmProviderProfile.js";
import { getClassificationFallbackConfig } from "../../src/llm/classificationFallback.js";
import { withLlmModelRun } from "../../src/llm/llmModelAvailability.js";
import { installLlmRateLimitTestHarness } from "../../src/llm/llmTransportRateLimit.js";
import { resetRoutingLlmClientCache } from "../../src/routing/routingLlmClient.js";
import {
  buildDigestQuality,
  digestQualityLines,
} from "../../src/quality/digestQuality.js";
import { validateProcessedPapersFile } from "../../src/processedData.js";
import type { ClassifiedPaper } from "../../src/types.js";
import { createFakeClock } from "../routing/helpers/fakeClock.js";

const google = "https://generativelanguage.googleapis.com/v1beta/openai";
const nvidia = "https://integrate.api.nvidia.com/v1";
const primaryModel = "gemini-3.5-flash-lite";
const fallbackModel = "nvidia/nemotron-3.5-lightning-30b-a3b";
const originalFetch = globalThis.fetch;
beforeEach(() => {
  Object.assign(process.env, {
    ROUTE_LIFE_SCIENCE: "1",
    ENABLE_LLM_DIGEST: "1",
    ROUTING_LLM_API_KEY: "fake-nvidia",
    ROUTING_LLM_BASE_URL: nvidia,
    ROUTING_LLM_MODEL: fallbackModel,
    ROUTING_LLM_PROFILE: "nvidia",
    DIGEST_LLM_API_KEY: "fake-google",
    DIGEST_LLM_BASE_URL: google,
    DIGEST_LLM_MODEL: primaryModel,
    DIGEST_LLM_PROFILE: "gemini",
    DIGEST_LLM_FALLBACK_API_KEY: "fake-nvidia",
    DIGEST_LLM_FALLBACK_BASE_URL: nvidia,
    DIGEST_LLM_FALLBACK_MODEL: fallbackModel,
    DIGEST_LLM_FALLBACK_PROFILE: "nvidia",
  });
  installLlmRateLimitTestHarness({ minStartIntervalMs: 0 });
  resetRoutingLlmClientCache();
  resetDigestLlmClientCache();
  globalThis.fetch = async () => {
    throw new Error("Offline test: unexpected request");
  };
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  resetRoutingLlmClientCache();
});

function paper(id: string): ClassifiedPaper {
  return {
    id,
    title: `Molecular mechanisms of spatial transcriptomics ${id}`,
    abstract:
      "We studied cell signaling in tissue using experimental molecular assays.",
    journal: "Science",
    sourceId: "science",
    url: `https://example.test/${id}`,
    publishedDate: "2026-12-07",
    section: "single-cell-spatial",
    matchedKeywords: ["spatial transcriptomics"],
  };
}
type Body = {
  model: string;
  response_format?: unknown;
  chat_template_kwargs?: { enable_thinking?: boolean };
  messages: { role: string; content: string }[];
};
type Request = { primary: boolean; body: Body; ids: string[] };
function installFetch(
  primaryFailure: number | "parse" | "timeout" | undefined,
  fallbackFailure?: number,
) {
  const calls: Request[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const primary = url.startsWith(nvidia);
    assert.ok(
      primary || url.startsWith(google),
      `Unexpected offline URL: ${url}`,
    );
    const body = JSON.parse(String(init?.body)) as Body;
    const user = body.messages.find((m) => m.role === "user")!.content;
    const payload = JSON.parse(user.slice(user.indexOf("{"))) as {
      papers: { id: string }[];
    };
    const ids = payload.papers.map((p) => p.id);
    calls.push({ primary, body, ids });
    assert.equal(
      new Headers(init?.headers).get("authorization"),
      `Bearer ${primary ? "fake-nvidia" : "fake-google"}`,
    );
    assert.equal(body.model, primary ? fallbackModel : primaryModel);
    assert.deepEqual(
      body.response_format,
      primary ? undefined : { type: "json_object" },
    );
    assert.equal(
      body.chat_template_kwargs?.enable_thinking,
      primary ? false : undefined,
    );
    const failure = primary ? primaryFailure : fallbackFailure;
    if (typeof failure === "number")
      return new Response(null, { status: failure });
    if (failure === "timeout") throw new Error("Request timed out.");
    const content =
      failure === "parse"
        ? "broken JSON"
        : JSON.stringify({
            results: ids.map((id) => ({
              id,
              verdict: "yes",
              spatial_confidence: 0.9,
            })),
          });
    return new Response(
      JSON.stringify({
        id: "offline",
        object: "chat.completion",
        created: 0,
        model: primary ? fallbackModel : primaryModel,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content },
            finish_reason: "stop",
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  return calls;
}

for (const status of [404, 410] as const) {
  test(`HTTP ${status}: SDK and status-bearing errors are model_unavailable`, () => {
    for (const error of [
      new APIError(status, undefined, "", new Headers()),
      { status },
    ]) {
      assert.equal(classifyRoutingFailure(error).kind, "model_unavailable");
      assert.equal(classifyRoutingFailure(error).status, status);
    }
    assert.equal(
      classifyRoutingFailure(new APIError(400, undefined, "", new Headers()))
        .kind,
      "unknown",
    );
  });
  for (const stage of ["routing", "spatial"] as const) {
    test(`${stage}: dead primary HTTP ${status} falls back, reports roles and circuits across batches`, async () => {
      const calls = installFetch(status);
      const result =
        stage === "routing"
          ? await classifyBroadSciencePapers(
              ["a", "b"].map((id) => ({
                id,
                title: "Spatial biology",
                journal: "Science",
                source_id: "science",
              })),
              { configOverrides: { maxPapersPerBatch: 1 } },
            )
          : await classifySpatialWithLlm({
              papers: Array.from({ length: 9 }, (_, i) => paper(`p${i}`)),
            });
      assert.equal(calls.filter((c) => c.primary).length, 1);
      assert.equal(calls.filter((c) => !c.primary).length, 2);
      assert.equal(result.model!.primarySucceeded, 0);
      assert.equal(
        result.model!.fallback!.succeeded,
        stage === "routing" ? 2 : 9,
      );
      assert.equal(result.model!.keywordFallback, 0);
      assert.equal(result.model!.unavailable!.status, status);
      assert.deepEqual(result.model!.fallback!.observed, [primaryModel]);
      if ("stats" in result) {
        assert.equal(result.stats.fallbackSucceeded, 9);
        assert.equal(result.stats.fallback, 0);
      } else assert.deepEqual(result.degradedPaperIds, []);
    });
    test(`${stage}: both endpoints gone use keyword; each dead role is called only once`, async () => {
      const calls = installFetch(status, 410);
      if (stage === "routing") {
        const result = await routeLifeSciencePapers({
          papers: Array.from({ length: 41 }, (_, i) => paper(`p${i}`)),
          scopeBySourceId: new Map([["science", "broad-science"]]),
        });
        assert.equal(result.stats.keywordFallbackClassified, 41);
        assert.equal(result.stats.llmFallbackClassified, 0);
        assert.equal(result.model!.keywordFallback, 41);
        assert.equal(result.model!.fallback!.unavailable!.status, 410);
      } else {
        const result = await classifySpatialWithLlm({
          papers: Array.from({ length: 9 }, (_, i) => paper(`p${i}`)),
        });
        assert.equal(result.stats.fallback, 9);
        assert.equal(result.stats.fallbackSucceeded, 0);
        assert.equal(result.model.fallback!.unavailable!.status, 410);
      }
      assert.equal(calls.length, 2);
    });
  }
}
for (const failure of ["parse", "timeout", 429, 503] as const) {
  test(`routing/spatial: primary ${failure} recovers through Gemini`, async () => {
    const calls = installFetch(failure);
    const r = await classifyBroadSciencePapers(
      [{ id: "a", title: "Biology", journal: "Science", source_id: "science" }],
      { clock: createFakeClock() },
    );
    const s = await classifySpatialWithLlm({ papers: [paper("s")] });
    assert.equal(r.model!.fallback!.succeeded, 1);
    assert.equal(s.stats.fallbackSucceeded, 1);
    assert.equal(s.stats.fallback, 0);
    assert.equal(calls.filter((c) => !c.primary).length, 2);
  });
}
for (const stage of ["routing", "spatial"] as const) {
  test(`${stage}: fallback not configured retains keyword degradation`, async () => {
    delete process.env.DIGEST_LLM_MODEL;
    const calls = installFetch(410);
    const result =
      stage === "routing"
        ? await classifyBroadSciencePapers([
            {
              id: "a",
              title: "Biology",
              journal: "Science",
              source_id: "science",
            },
          ])
        : await classifySpatialWithLlm({ papers: [paper("a")] });
    assert.equal(calls.length, 1);
    assert.equal(result.model!.fallback, undefined);
    assert.equal(result.model!.keywordFallback, 1);
  });
}
test("legacy NVIDIA primary does not activate new classification fallback", () => {
  process.env.DIGEST_LLM_BASE_URL = nvidia;
  process.env.DIGEST_LLM_PROFILE = "nvidia";
  process.env.DIGEST_LLM_MODEL = fallbackModel;
  const config = getRoutingLlmConfig();
  assert.equal(getClassificationFallbackConfig(config), undefined);
});
test("Gemini primary and NVIDIA fallback resolve correct flags, spacing, timeouts and concurrency", () => {
  const primary = getDigestLlmConfig();
  const fallback = withDigestFallbackEndpoint(primary)!;
  assert.equal(primary.providerProfile!.policy.minStartIntervalMs, 7500);
  assert.equal(primary.preferJsonResponseFormat, true);
  assert.equal(primary.disableThinking, false);
  assert.equal(primary.summarizeConcurrency, 1);
  assert.equal(primary.summarizeStageBudgetMs, 900000);
  assert.equal(primary.maxPapersPerBatch, 8);
  assert.equal(getRoutingLlmConfig().maxPapersPerBatch, 40);
  assert.equal(
    getClassificationFallbackConfig(getRoutingLlmConfig())!.model,
    primaryModel,
  );
  assert.equal(fallback.apiKey, "fake-nvidia");
  assert.equal(fallback.baseUrl, nvidia);
  assert.equal(fallback.providerProfile!.policy.minStartIntervalMs, 2000);
  assert.equal(fallback.preferJsonResponseFormat, false);
  assert.equal(fallback.disableThinking, true);
  assert.equal(fallback.summarizeFallbackTimeoutMs, 90000);
  assert.equal(fallback.summarizeFallbackConcurrency, 2);
});
test("Google catalog and chat ids normalize symmetrically; NVIDIA resource-like ids stay intact", () => {
  assert.equal(
    normalizeLlmModelId(`models/${primaryModel}`, google),
    primaryModel,
  );
  assert.equal(normalizeLlmModelId(primaryModel, google), primaryModel);
  assert.equal(normalizeLlmModelId("models/custom", nvidia), "models/custom");
});
test("one pipeline invocation shares dead endpoints across stages; the next invocation starts fresh", async () => {
  const calls = installFetch(410);
  const run = () =>
    withLlmModelRun(async () => {
      await classifyBroadSciencePapers([
        { id: "a", title: "Biology", journal: "Science", source_id: "science" },
      ]);
      const spatial = await classifySpatialWithLlm({ papers: [paper("a")] });
      assert.equal(spatial.stats.fallbackSucceeded, 1);
      assert.equal(spatial.model.unavailable?.status, 410);
    });
  await run();
  assert.equal(calls.filter((c) => c.primary).length, 1);
  await run();
  assert.equal(calls.filter((c) => c.primary).length, 2);
});

test("persisted model-gone metadata survives validation and marks each quality stage attention", () => {
  const input = validateProcessedPapersFile(
    JSON.parse(
      readFileSync(
        new URL("../fixtures/quality/2026-12-02.json", import.meta.url),
        "utf8",
      ),
    ),
  );
  const gone = {
    requested: primaryModel,
    unavailable: {
      kind: "model_unavailable" as const,
      status: 404 as const,
      host: new URL(google).host,
    },
    primarySucceeded: 0,
    keywordFallback: 2,
    fallback: {
      requested: fallbackModel,
      observed: [fallbackModel],
      succeeded: 3,
    },
  };
  input.routing!.model = gone;
  input.digest!.models!.spatial = gone;
  input.digest!.models!.summarize!.primary = { ...gone, succeeded: 0 };
  input.digest!.models!.translate!.model = gone;
  input.digest!.models!.translate!.fallback = {
    requested: fallbackModel,
    succeeded: 0,
    unavailable: {
      kind: "model_unavailable",
      status: 410,
      host: new URL(nvidia).host,
    },
  };
  const persisted = validateProcessedPapersFile(
    JSON.parse(JSON.stringify(input)),
  );
  const quality = buildDigestQuality(persisted, "sent");
  assert.equal(quality.status, "attention");
  for (const stage of ["路由", "空間分類", "摘要", "翻譯"]) {
    assert.ok(
      quality.issues.includes(
        `${stage}主模型 ${primaryModel} 已下線或不存在（HTTP 404）`,
      ),
    );
  }
  assert.ok(
    quality.issues.includes(
      `翻譯備援模型 ${fallbackModel} 已下線或不存在（HTTP 410）`,
    ),
  );
  assert.match(
    digestQualityLines(quality).find((line) => line.startsWith("routing："))!,
    /主模型.*HTTP 404/,
  );
  const routing = quality.models.find((m) => m.stage === "routing")!;
  assert.equal(routing.primarySucceeded, 0);
  assert.equal(routing.fallbackSucceeded, 3);
  assert.equal(routing.fallbackModel, fallbackModel);
  assert.equal(
    routing.keywordFallback,
    input.routing!.stats.keywordFallbackClassified,
  );
});

for (const status of [429, 503]) {
  for (const stage of ["routing", "spatial"] as const) {
    test(`${stage}: primary and fallback HTTP ${status} degrade once per endpoint`, async () => {
      const calls = installFetch(status, status);
      if (stage === "routing") {
        const result = await classifyBroadSciencePapers([
          {
            id: "a",
            title: "Biology",
            journal: "Science",
            source_id: "science",
          },
        ]);
        assert.deepEqual(result.degradedPaperIds, ["a"]);
        assert.equal(result.model!.keywordFallback, 1);
        assert.equal(result.model!.fallback!.succeeded, 0);
      } else {
        const result = await classifySpatialWithLlm({ papers: [paper("a")] });
        assert.equal(result.stats.fallback, 1);
        assert.equal(result.stats.fallbackSucceeded, 0);
      }
      assert.equal(calls.length, 2);
    });
  }
}
test("Google digest key cannot silently fall through to the NVIDIA routing key", () => {
  delete process.env.DIGEST_LLM_API_KEY;
  assert.throws(
    () => getDigestLlmConfig(),
    /DIGEST_LLM_API_KEY is required for the Google endpoint/,
  );
  assert.equal(
    getClassificationFallbackConfig(getRoutingLlmConfig()),
    undefined,
  );
});

// Full summarize/translate orchestrators: new-role failures transfer once, never sleep on the primary.

for (const stage of ["summarize", "translate"] as const) {
  for (const status of [404, 410, 429, 503] as const) {
    for (const fallbackFails of [false, true]) {
      test(`${stage}: Google HTTP ${status}, NVIDIA ${fallbackFails ? "failure degrades" : "success recovers"}`, async () => {
        const calls: string[] = [];
        const clock = createFakeClock();
        process.env.DIGEST_LLM_MODEL = `models/${primaryModel}`;
        globalThis.fetch = async (input, init) => {
          const primary = String(input).startsWith(google);
          const body = JSON.parse(String(init?.body)) as Body;
          calls.push(body.model);
          assert.equal(body.model, primary ? primaryModel : fallbackModel);
          assert.deepEqual(
            body.response_format,
            primary ? { type: "json_object" } : undefined,
          );
          assert.equal(
            body.chat_template_kwargs?.enable_thinking,
            primary ? undefined : false,
          );
          assert.equal(
            new Headers(init?.headers).get("authorization"),
            `Bearer ${primary ? "fake-google" : "fake-nvidia"}`,
          );
          if (primary || fallbackFails) return new Response(null, { status });
          const user = body.messages.find((m) => m.role === "user")!.content;
          const payload = JSON.parse(user.slice(user.indexOf("{"))) as {
            paper?: { id: string };
            papers?: { id: string }[];
          };
          const content =
            stage === "summarize"
              ? {
                  id: payload.paper!.id,
                  title_zh: "繁中標題",
                  summary_zh: "繁中摘要",
                  topic_tags: ["生物學"],
                }
              : {
                  results: payload.papers!.map(({ id }) => ({
                    id,
                    title_zh: "繁中標題",
                  })),
                };
          return new Response(
            JSON.stringify({
              id: "offline",
              object: "chat.completion",
              created: 0,
              model: fallbackModel,
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: JSON.stringify(content),
                  },
                  finish_reason: "stop",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        };
        const papers = [
          {
            ...paper("a"),
            digestLine: "line-a" as const,
            featured: stage === "summarize",
          },
        ];
        const result =
          stage === "summarize"
            ? await summarizeFeaturedPapers({
                papers,
                scopeBySourceId: new Map([["science", "broad-science"]]),
                clock,
              })
            : await translateOverflowTitles({ papers, clock });
        assert.deepEqual(calls, [primaryModel, fallbackModel]);
        assert.deepEqual(clock.sleeps, []);
        assert.equal(result.stats.primarySucceeded, 0);
        assert.equal(result.stats.fallbackSucceeded, fallbackFails ? 0 : 1);
        assert.equal(result.stats.failed, fallbackFails ? 1 : 0);
        if (status === 404 || status === 410) {
          const primary =
            "primary" in result.models
              ? result.models.primary
              : result.models.model;
          assert.equal(primary.unavailable?.status, status);
          if (fallbackFails)
            assert.equal(result.models.fallback?.unavailable?.status, status);
        }
      });
    }
  }
}

test("model-gone alone changes an otherwise complete quality record to attention", () => {
  const input = validateProcessedPapersFile(
    JSON.parse(
      readFileSync(
        new URL("../fixtures/quality/2026-12-02.json", import.meta.url),
        "utf8",
      ),
    ),
  );
  input.sourceStatus = [{ sourceId: "offline", status: "succeeded" }];
  for (const p of input.papers) {
    p.summaryZh = "中文摘要";
    p.titleZh = "中文標題";
  }
  input.routing!.stats.llmClassified = 88;
  input.routing!.stats.keywordFallbackClassified = 0;
  input.digest!.tagging.llmTagged = input.digest!.tagging.llmClassified;
  input.digest!.tagging.fallback = 0;
  input.digest!.tagging.failures = 0;
  for (const stats of [input.digest!.summarize!, input.digest!.translate!]) {
    stats.primarySucceeded = stats.requested;
    stats.fallbackSucceeded = 0;
    stats.failed = 0;
  }
  assert.equal(buildDigestQuality(input, "sent").status, "complete");
  input.routing!.model = {
    requested: fallbackModel,
    unavailable: {
      kind: "model_unavailable",
      status: 410,
      host: new URL(nvidia).host,
    },
  };
  const quality = buildDigestQuality(input, "sent");
  assert.equal(quality.status, "attention");
  assert.deepEqual(quality.issues, [
    `路由主模型 ${fallbackModel} 已下線或不存在（HTTP 410）`,
  ]);
});

for (const stage of ["summarize", "translate"] as const) {
  test(`${stage}: after a primary 429, later work goes to fallback without joining the primary cooldown`, async () => {
    let primaryCalls = 0;
    let fallbackCalls = 0;
    globalThis.fetch = async (input, init) => {
      if (String(input).startsWith(google)) {
        primaryCalls += 1;
        return new Response(null, { status: 429 });
      }
      fallbackCalls += 1;
      const body = JSON.parse(String(init?.body)) as Body;
      const user = body.messages.find((m) => m.role === "user")!.content;
      const payload = JSON.parse(user.slice(user.indexOf("{"))) as {
        paper?: { id: string };
        papers?: { id: string }[];
      };
      const fields = (id: string) => ({
        id,
        title_zh: "繁中標題",
        summary_zh: "繁中摘要",
        topic_tags: ["細胞"],
      });
      return new Response(
        JSON.stringify({
          id: "offline",
          object: "chat.completion",
          created: 0,
          model: fallbackModel,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: JSON.stringify(
                  payload.paper
                    ? fields(payload.paper.id)
                    : { results: payload.papers!.map(({ id }) => fields(id)) },
                ),
              },
              finish_reason: "stop",
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    };
    const papers = ["a", "b", "c"].map((id) => ({
      ...paper(id),
      digestLine: "line-a" as const,
      featured: stage === "summarize",
    }));
    const config = { ...getDigestLlmConfig(), maxPapersPerBatch: 1 };
    const clock = createFakeClock();
    const result =
      stage === "summarize"
        ? await summarizeFeaturedPapers({
            papers,
            config,
            clock,
            scopeBySourceId: new Map(),
          })
        : await translateOverflowTitles({ papers, config, clock });
    assert.equal(primaryCalls, 1);
    assert.equal(fallbackCalls, 3);
    assert.equal(result.stats.fallbackSucceeded, 3);
    assert.deepEqual(clock.sleeps, []);
  });
}
