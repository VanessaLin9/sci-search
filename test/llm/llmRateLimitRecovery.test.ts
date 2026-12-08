import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, mock, test } from "node:test";
import { classifyBroadSciencePapers } from "../../src/routing/classifyBroadScience.js";
import { classifySpatialWithLlm } from "../../src/digest/classifySpatial.js";
import { summarizeFeaturedPapers } from "../../src/digest/summarizePapers.js";
import { translateOverflowTitles } from "../../src/digest/translateTitles.js";
import { getDigestLlmConfig } from "../../src/digest/config.js";
import { resetRoutingLlmClientCache } from "../../src/routing/routingLlmClient.js";
import { resetDigestLlmClientCache } from "../../src/digest/digestLlmClient.js";
import { installLlmRateLimitTestHarness } from "../../src/llm/llmTransportRateLimit.js";
import { withLlmModelRun } from "../../src/llm/llmModelAvailability.js";
import { readGoogleRateLimitDetails } from "../../src/llm/llmRateLimitHint.js";
import { planRateLimitWait } from "../../src/routing/routingRetryPolicy.js";
import { GEMINI_MIN_START_INTERVAL_MS } from "../../src/llm/llmRequestScheduler.js";
import type { LlmModelUsage } from "../../src/llm/llmModelUsage.js";
import {
  buildDigestQuality,
  digestQualityLines,
} from "../../src/quality/digestQuality.js";
import { validateProcessedPapersFile } from "../../src/processedData.js";
import type { ClassifiedPaper } from "../../src/types.js";
import { createFakeClock } from "../routing/helpers/fakeClock.js";

const google = "https://generativelanguage.googleapis.com/v1beta/openai";
const nvidia = "https://integrate.api.nvidia.com/v1";
const gemini = "gemini-3.5-flash-lite";
const lightning = "nvidia/nemotron-3.5-lightning-30b-a3b";
type Stage = "routing" | "spatial" | "summarize" | "translate";
const stages: Stage[] = ["routing", "spatial", "summarize", "translate"];
const originalFetch = globalThis.fetch;
let clock = createFakeClock(Date.now());
let logs: string[] = [];
beforeEach(() => {
  clock = createFakeClock(Date.now());
  mock.method(Date, "now", () => clock.now());
  logs = [];
  mock.method(console, "log", (...args: unknown[]) =>
    logs.push(args.join(" ")),
  );
  installLlmRateLimitTestHarness({ clock, useProviderPolicies: true });
  resetRoutingLlmClientCache();
  resetDigestLlmClientCache();
  Object.assign(process.env, {
    ROUTING_LLM_MODEL: lightning,
    ROUTING_LLM_API_KEY: "offline-nvidia",
    ROUTING_LLM_BASE_URL: nvidia,
    ROUTING_LLM_PROFILE: "nvidia",
    DIGEST_LLM_MODEL: gemini,
    DIGEST_LLM_API_KEY: "offline-google",
    DIGEST_LLM_BASE_URL: google,
    DIGEST_LLM_PROFILE: "gemini",
    DIGEST_LLM_FALLBACK_MODEL: lightning,
    DIGEST_LLM_FALLBACK_API_KEY: "offline-nvidia",
    DIGEST_LLM_FALLBACK_BASE_URL: nvidia,
    DIGEST_LLM_FALLBACK_PROFILE: "nvidia",
  });
  globalThis.fetch = async () => {
    throw new Error("Offline test: unexpected request");
  };
});
afterEach(() => {
  mock.restoreAll();
  globalThis.fetch = originalFetch;
});
function paper(id: string, stage: Stage): ClassifiedPaper {
  return {
    id,
    title: `Spatial transcriptomics of cell signaling ${id}`,
    journal: "Science",
    sourceId: "science",
    publishedDate: "2026-12-07",
    url: `https://example.test/${id}`,
    abstract: "We measured molecular pathways in tissue cells.",
    matchedKeywords: ["spatial transcriptomics"],
    section: "single-cell-spatial",
    digestLine: "line-a",
    featured: stage === "summarize",
  };
}
async function invoke(
  stage: Stage,
  count = 1,
  batchSize = 1,
): Promise<LlmModelUsage> {
  const papers = Array.from({ length: count }, (_, i) => paper(`p${i}`, stage));
  if (stage === "routing") {
    const result = await classifyBroadSciencePapers(
      papers.map(({ id, title, journal }) => ({
        id,
        title,
        journal,
        source_id: "science",
      })),
      { clock, configOverrides: { maxPapersPerBatch: batchSize } },
    );
    return result.model!;
  }
  if (stage === "spatial")
    return (await classifySpatialWithLlm({ papers })).model;
  const config = { ...getDigestLlmConfig(), maxPapersPerBatch: batchSize };
  if (stage === "summarize")
    return (
      await summarizeFeaturedPapers({
        papers,
        config,
        clock,
        scopeBySourceId: new Map(),
      })
    ).models.primary;
  return (await translateOverflowTitles({ papers, config, clock })).models
    .model;
}
function configurePrimary(stage: Stage, provider: "gemini" | "nvidia"): string {
  const primaryBase = provider === "gemini" ? google : nvidia;
  const primaryModel = provider === "gemini" ? gemini : lightning;
  const fallbackBase = provider === "gemini" ? nvidia : google;
  const fallbackModel = provider === "gemini" ? lightning : gemini;
  const setRole = (prefix: string, base: string, model: string) => {
    process.env[`${prefix}_BASE_URL`] = base;
    process.env[`${prefix}_MODEL`] = model;
    process.env[`${prefix}_API_KEY`] =
      base === google ? "offline-google" : "offline-nvidia";
    process.env[`${prefix}_PROFILE`] = base === google ? "gemini" : "nvidia";
  };
  if (stage === "routing" || stage === "spatial") {
    setRole("ROUTING_LLM", primaryBase, primaryModel);
    setRole("DIGEST_LLM", fallbackBase, fallbackModel);
  } else {
    setRole("DIGEST_LLM", primaryBase, primaryModel);
    setRole("DIGEST_LLM_FALLBACK", fallbackBase, fallbackModel);
  }
  return primaryBase;
}
function quotaError(delay?: string, perDay = false): Response {
  return new Response(
    JSON.stringify({
      error: {
        code: 429,
        message: "quota exceeded",
        details: [
          ...(delay
            ? [
                {
                  "@type": "type.googleapis.com/google.rpc.RetryInfo",
                  retryDelay: delay,
                },
              ]
            : []),
          {
            "@type": "type.googleapis.com/google.rpc.QuotaFailure",
            violations: [
              {
                quotaId: perDay
                  ? "GenerateRequestsPerDayPerProjectPerModel-FreeTier"
                  : "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
                quotaValue: 15,
              },
            ],
          },
        ],
      },
    }),
    { status: 429, headers: { "content-type": "application/json" } },
  );
}
function mockRequests(
  primaryBase: string,
  fail: (call: number) => Response | undefined,
) {
  const starts: Array<{ primary: boolean; at: number }> = [];
  let primaryCalls = 0;
  globalThis.fetch = async (input, init) => {
    const primary = String(input).startsWith(primaryBase);
    starts.push({ primary, at: clock.now() });
    if (primary) {
      const error = fail(++primaryCalls);
      if (error) return error;
    }
    const body = JSON.parse(String(init?.body)) as {
      model: string;
      messages: Array<{ role: string; content: string }>;
    };
    const user = body.messages.find((m) => m.role === "user")!.content;
    const payload = JSON.parse(user.slice(user.indexOf("{"))) as {
      paper?: { id: string };
      papers?: Array<{ id: string }>;
    };
    const fields = (id: string) => ({
      id,
      verdict: "yes",
      spatial_confidence: 0.9,
      title_zh: "繁中標題",
      summary_zh: "繁中摘要",
      topic_tags: ["細胞"],
    });
    const result = payload.paper
      ? fields(payload.paper.id)
      : { results: payload.papers!.map(({ id }) => fields(id)) };
    return new Response(
      JSON.stringify({
        id: "offline",
        object: "chat.completion",
        created: 0,
        model: body.model,
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: { role: "assistant", content: JSON.stringify(result) },
          },
        ],
      }),
      { headers: { "content-type": "application/json" } },
    );
  };
  return starts;
}
for (const stage of stages) {
  for (const provider of ["gemini", "nvidia"] as const) {
    for (const hint of ["header", "body"] as const) {
      test(`${stage}/${provider}: short ${hint} hint retries the primary once`, async () => {
        const base = configurePrimary(stage, provider);
        const calls = mockRequests(base, (call) =>
          call === 1
            ? hint === "header"
              ? new Response(null, {
                  status: 429,
                  headers: { "retry-after": "2" },
                })
              : quotaError("2s")
            : undefined,
        );
        const usage = await invoke(stage);
        assert.deepEqual(
          calls.map((c) => c.primary),
          [true, true],
        );
        assert.ok(calls[1]!.at - calls[0]!.at >= 2000);
        assert.equal(usage.fallbackReasons, undefined);
        assert.ok(
          logs.some(
            (line) =>
              line.includes(`429 stage=${stage} role=primary`) &&
              line.includes("decision=retry_primary_once"),
          ),
        );
      });
    }
    test(`${stage}/${provider}: 52s hint immediately falls back, skips next call, and resumes after expiry`, async () => {
      const base = configurePrimary(stage, provider);
      const calls = mockRequests(base, (call) =>
        call === 1 ? quotaError("52s") : undefined,
      );
      await withLlmModelRun(async () => {
        const first = await invoke(stage);
        assert.deepEqual(clock.sleeps, []);
        assert.deepEqual(first.fallbackReasons, { rate_limit: 1 });
        assert.ok(
          logs.some(
            (line) =>
              line.includes(`429 stage=${stage} role=primary`) &&
              line.includes("waitMs=52000") &&
              line.includes("fallback_during_cooldown"),
          ),
        );
        const second = await invoke(stage);
        assert.deepEqual(second.fallbackReasons, { rate_limit: 1 });
        assert.equal(calls.filter((c) => c.primary).length, 1);
        clock.advance(52_000);
        const third = await invoke(stage);
        assert.equal(third.fallbackReasons, undefined);
        assert.deepEqual(
          calls.map((c) => c.primary),
          [true, false, false, true],
        );
      });
    });
    test(`${stage}/${provider}: PerDay ignores a short hint and stays off for this run only`, async () => {
      const base = configurePrimary(stage, provider);
      const calls = mockRequests(base, (call) =>
        call === 1 ? quotaError("2s", true) : undefined,
      );
      await withLlmModelRun(async () => {
        await invoke(stage);
        clock.advance(86_400_000);
        const skipped = await invoke(stage);
        assert.deepEqual(skipped.fallbackReasons, { rate_limit: 1 });
        assert.equal(calls.filter((c) => c.primary).length, 1);
      });
      await withLlmModelRun(() => invoke(stage));
      assert.equal(calls.filter((c) => c.primary).length, 2);
    });
    test(`${stage}/${provider}: a second 429 transfers once; no third primary attempt`, async () => {
      const base = configurePrimary(stage, provider);
      const calls = mockRequests(base, () => quotaError("1s"));
      const usage = await invoke(stage);
      assert.deepEqual(
        calls.map((c) => c.primary),
        [true, true, false],
      );
      assert.deepEqual(usage.fallbackReasons, { rate_limit: 1 });
    });
  }
}

test("Google error wrappers, fractional delays, PerDay and header precedence are parsed without guessing quotas", () => {
  const details = {
    error: {
      error: {
        details: [
          { retryDelay: "0.25s" },
          { violations: [{ quotaId: "RequestsPerDay" }] },
        ],
      },
    },
  };
  assert.deepEqual(readGoogleRateLimitDetails(details), {
    retryDelayMs: 250,
    perDay: true,
  });
  const plan = planRateLimitWait({
    headers: new Headers({ "retry-after": "60" }),
    error: details,
    nowMs: 0,
    jitterMs: () => 0,
  });
  assert.equal(plan.hintedWaitMs, 60000);
  assert.equal(plan.perDay, true);
  assert.equal(
    readGoogleRateLimitDetails({
      error: { details: [{ retryDelay: "invalid" }] },
    }).retryDelayMs,
    undefined,
  );
});

test("12 Gemini summaries and 11 translate batches fit the existing budgets at 7.5s spacing", async () => {
  mockRequests(google, () => undefined);
  const started = clock.now();
  const summaries = await summarizeFeaturedPapers({
    papers: Array.from({ length: 12 }, (_, i) => paper(`s${i}`, "summarize")),
    config: getDigestLlmConfig(),
    clock,
    scopeBySourceId: new Map(),
  });
  assert.equal(summaries.stats.primarySucceeded, 12);
  assert.ok(clock.now() - started >= 11 * GEMINI_MIN_START_INTERVAL_MS);
  assert.ok(
    clock.now() - started < getDigestLlmConfig().summarizeStageBudgetMs,
  );
  const translating = clock.now();
  const titles = await translateOverflowTitles({
    papers: Array.from({ length: 88 }, (_, i) => paper(`t${i}`, "translate")),
    config: getDigestLlmConfig(),
    clock,
  });
  assert.equal(titles.stats.primarySucceeded, 88);
  assert.ok(clock.now() - translating < 300_000);
  // Existing budgets also allow a full request timeout after spacing-only work.
  assert.ok(11 * 7500 + 90_000 < 900_000);
  assert.ok(11 * 7500 + 180_000 < 300_000);
});

test("fallback causes survive processed-data validation and appear separately in quality output", () => {
  const input = validateProcessedPapersFile(
    JSON.parse(
      readFileSync(
        new URL("../fixtures/quality/2026-12-02.json", import.meta.url),
        "utf8",
      ),
    ),
  );
  input.digest!.models!.summarize!.primary.fallbackReasons = {
    rate_limit: 3,
    model_unavailable: 1,
    provider_error: 2,
    parse_or_other: 1,
  };
  const persisted = validateProcessedPapersFile(
    JSON.parse(JSON.stringify(input)),
  );
  const quality = buildDigestQuality(persisted, "sent");
  assert.match(
    digestQualityLines(quality).find((line) => line.startsWith("summarize："))!,
    /摘要因限流改用備援 3 次/,
  );
  assert.deepEqual(
    quality.models.find((m) => m.stage === "summarize")!.fallbackReasons,
    {
      rate_limit: 3,
      model_unavailable: 1,
      provider_error: 2,
      parse_or_other: 1,
    },
  );
  assert.equal(quality.status, "attention");
});

// Review on PR #51: daily-quota (PerDay) suppression is scoped to the model, while the
// temporary 429 cooldown/spacing stays shared per provider + URL + key bucket.
for (const sameModel of [false, true]) {
  test(`PerDay on one Gemini model ${sameModel ? "also stops" : "does not stop"} another stage using ${sameModel ? "the same" : "a different"} Gemini model`, async () => {
    const otherModel = sameModel ? gemini : "gemini-3.5-flash";
    Object.assign(process.env, {
      ROUTING_LLM_MODEL: otherModel,
      ROUTING_LLM_API_KEY: "offline-google",
      ROUTING_LLM_BASE_URL: google,
      ROUTING_LLM_PROFILE: "gemini",
      DIGEST_LLM_MODEL: gemini,
      DIGEST_LLM_API_KEY: "offline-google",
      DIGEST_LLM_BASE_URL: google,
      DIGEST_LLM_PROFILE: "gemini",
    });
    delete process.env.DIGEST_LLM_FALLBACK_MODEL;
    delete process.env.DIGEST_LLM_FALLBACK_API_KEY;
    delete process.env.DIGEST_LLM_FALLBACK_BASE_URL;

    const sent: string[] = [];
    globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { model: string };
      sent.push(body.model);
      if (body.model === gemini) return quotaError("2s", true);
      return new Response(
        JSON.stringify({
          id: "offline",
          object: "chat.completion",
          created: 0,
          model: body.model,
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: {
                role: "assistant",
                content: JSON.stringify({
                  results: [{ id: "p0", verdict: "yes" }],
                }),
              },
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    };

    let afterSummarize = 0;
    await withLlmModelRun(async () => {
      await invoke("summarize");
      afterSummarize = sent.length;
      assert.ok(afterSummarize >= 1);
      // Let the temporary bucket-wide cooldown (short 2s hint) expire.
      clock.advance(120_000);
      await invoke("routing");
    });
    const routingRequests = sent.slice(afterSummarize).length;
    if (sameModel)
      assert.equal(routingRequests, 0, `sent=${JSON.stringify(sent)}`);
    else
      assert.ok(
        routingRequests >= 1,
        `expected routing to reach the other model, sent=${JSON.stringify(sent)}`,
      );
  });
}
