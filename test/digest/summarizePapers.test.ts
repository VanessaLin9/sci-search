import { installLlmRateLimitTestHarness } from "../../src/llm/llmTransportRateLimit.js";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import type { ChatCompletion } from "openai/resources/chat/completions";
import type { DigestLlmConfig } from "../../src/digest/config.js";
import { resetDigestLlmClientCache } from "../../src/digest/digestLlmClient.js";
import { summarizeFeaturedPapers } from "../../src/digest/summarizePapers.js";
import type { ClassifiedPaper, SourceScope } from "../../src/types.js";
import { installPipelineTestEnv } from "../helpers/pipelineTestEnv.js";
import { createFakeClock } from "../routing/helpers/fakeClock.js";

type RequestRecord = {
  model: string;
  paperId: string;
  url: string;
  authorization: string;
};

function featuredPaper(id: string): ClassifiedPaper {
  return {
    id,
    title: `Title ${id}`,
    journal: "Test Journal",
    publishedDate: "2026-08-01",
    url: `https://example.test/${id}`,
    doi: `10.test/${id}`,
    abstract: "A short abstract suitable for summarize fixtures.",
    sourceId: "science",
    matchedKeywords: [],
    section: "other",
    digestLine: "line-b",
    featured: true,
  };
}

function digestConfig(overrides: Partial<DigestLlmConfig> = {}): DigestLlmConfig {
  return {
    apiKey: "test-digest-key",
    baseUrl: "https://api.example.test/v1",
    model: "primary-model",
    fallbackModel: "gemini-3.5-flash-lite",
    fallbackApiKey: "test-gemini-key",
    fallbackBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    fallbackPreferJsonResponseFormat: true,
    fallbackDisableThinking: false,
    maxFeatured: 12,
    overflowShowTitleZh: true,
    maxPapersPerBatch: 8,
    maxInputTokens: 28_000,
    timeoutMs: 5_000,
    maxTokens: 1_024,
    maxRetries: 0,
    summarizeTimeoutMs: 90_000,
    summarizeFallbackTimeoutMs: 240_000,
    summarizeStageBudgetMs: 900_000,
    summarizeMaxRetries: 0,
    summarizeConcurrency: 2,
    summarizeFallbackConcurrency: 2,
    preferJsonResponseFormat: false,
    disableThinking: false,
    ...overrides,
  };
}

function chatCompletion(content: string, model = "primary-model"): ChatCompletion {
  return {
    id: "chatcmpl-summarize-test",
    object: "chat.completion",
    created: 0,
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content, refusal: null },
        finish_reason: "stop",
        logprobs: null,
      },
    ],
    usage: { prompt_tokens: 20, completion_tokens: 40, total_tokens: 60 },
  };
}

function successBody(paperId: string): string {
  return JSON.stringify({
    id: paperId,
    title_zh: `繁中標題 ${paperId}`,
    summary_zh: `繁中摘要 ${paperId}`,
    topic_tags: ["tag-a", "tag-b"],
  });
}

function parseRequest(
  input: RequestInfo | URL,
  init?: RequestInit,
): { model: string; paperId: string; url: string; authorization: string } {
  const body =
    typeof init?.body === "string"
      ? init.body
      : init?.body
        ? undefined
        : undefined;
  if (!body || typeof body !== "string") {
    throw new Error("missing chat completion body");
  }
  const request = JSON.parse(body) as {
    model?: string;
    messages?: Array<{ role?: string; content?: string }>;
  };
  const user = request.messages?.find((message) => message.role === "user")?.content ?? "";
  const payloadStart = user.indexOf("{");
  const payload = JSON.parse(user.slice(payloadStart)) as { paper: { id: string } };
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  const headers = new Headers(init?.headers);
  return {
    model: request.model ?? "",
    paperId: payload.paper.id,
    url,
    authorization: headers.get("authorization") ?? "",
  };
}

type MockHandler = (request: RequestRecord, callIndex: number) => Response;

function installSummarizeFetch(handler: MockHandler): {
  requests: RequestRecord[];
} {
  const requests: RequestRecord[] = [];
  resetDigestLlmClientCache();
  let callIndex = 0;

  globalThis.fetch = (async (input, init) => {
    const request = parseRequest(input as RequestInfo | URL, init);
    requests.push(request);
    const index = callIndex;
    callIndex += 1;
    return handler(request, index);
  }) as typeof fetch;

  return { requests };
}

function jsonOk(paperId: string, model: string): Response {
  return new Response(JSON.stringify(chatCompletion(successBody(paperId), model)), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function httpError(status: number, message: string, headers?: Record<string, string>): Response {
  return new Response(message, {
    status,
    headers: { "content-type": "text/plain", ...headers },
  });
}

const scopeBySourceId = new Map<string, SourceScope>([["science", "broad-science"]]);

beforeEach(() => installLlmRateLimitTestHarness({ minStartIntervalMs: 0 }));

let originalFetch: typeof fetch;
let originalConsoleLog: typeof console.log;

before(() => {
  installPipelineTestEnv();
  originalFetch = globalThis.fetch;
  originalConsoleLog = console.log;
});

after(() => {
  globalThis.fetch = originalFetch;
  console.log = originalConsoleLog;
  resetDigestLlmClientCache();
});

describe("summarizeFeaturedPapers dual-model fallback", () => {
  for (const fixture of [
    { date: "12/02", missing: 2, primaryStatus: 410 },
    { date: "11/12", missing: 9, primaryStatus: 404 },
  ]) {
    for (const recovers of [true, false]) {
      test(`${fixture.date}: ${fixture.missing}/12 fallback 503s ${recovers ? "recover" : "remain visible"} without redoing successes`, async (t) => {
        const clock = createFakeClock();
    installLlmRateLimitTestHarness({ clock, minStartIntervalMs: 0 });
        const papers = Array.from({ length: 12 }, (_, i) =>
          featuredPaper(`p${i}`),
        );
        const missingIds = papers
          .slice(0, fixture.missing)
          .map((paper) => paper.id);
        const fallbackCalls = new Map<string, number>();
        const { requests } = installSummarizeFetch((request) => {
          if (request.model === "primary-model") {
            return httpError(
              fixture.primaryStatus,
              "primary endpoint unavailable",
            );
          }
          const calls = (fallbackCalls.get(request.paperId) ?? 0) + 1;
          fallbackCalls.set(request.paperId, calls);
          if (
            missingIds.includes(request.paperId) &&
            (calls === 1 || !recovers)
          ) {
            return httpError(503, "fallback temporarily unavailable");
          }
          return jsonOk(request.paperId, request.model);
        });
        const logs: string[] = [];
        t.mock.method(console, "log", (...args: unknown[]) =>
          logs.push(args.join(" ")),
        );

        const result = await summarizeFeaturedPapers({
          papers,
          scopeBySourceId,
          config: digestConfig({
            summarizeConcurrency: 1,
            summarizeFallbackConcurrency: 1,
          }),
          clock,
          jitterMs: () => 0,
        });

        assert.equal(
          requests.filter((request) => request.model === "primary-model")
            .length,
          1,  // 404/410 opens the primary circuit for the remaining papers.
        );
        for (const paper of papers) {
          assert.equal(
            fallbackCalls.get(paper.id),
            missingIds.includes(paper.id) ? 2 : 1,
          );
          if (recovers || !missingIds.includes(paper.id)) {
            assert.deepEqual(result.fieldsById.get(paper.id), {
              titleZh: `繁中標題 ${paper.id}`,
              summaryZh: `繁中摘要 ${paper.id}`,
              topicTags: ["tag-a", "tag-b"],
            });
          } else {
            assert.equal(result.fieldsById.has(paper.id), false);
          }
        }
        assert.deepEqual(
          clock.sleeps,
          missingIds.map(() => 1_000),
        );
        assert.equal(result.stats.failed, recovers ? 0 : fixture.missing);
        assert.equal(
          result.stats.fallbackSucceeded,
          recovers ? 12 : 12 - fixture.missing,
        );
        assert.equal(
          result.models.fallback?.succeeded,
          result.stats.fallbackSucceeded,
        );
        assert.match(
          logs.join("\n"),
          /transient failure kind=server_error status=503/,
        );
        const warning = logs.find((line) =>
          line.includes("WARNING chinese_incomplete"),
        );
        if (recovers) {
          assert.equal(warning, undefined);
        } else {
          assert.ok(
            warning?.includes(
              `failed=${fixture.missing} ids=${JSON.stringify(missingIds)}`,
            ),
          );
        }
      });
    }
  }

  test("503 recovery preserves primary success and only retries the failed fallback paper", async () => {
    const { requests } = installSummarizeFetch((request, index) => {
      if (request.paperId === "good") return jsonOk("good", request.model);
      if (request.model === "primary-model") return httpError(410, "gone");
      return index === 2
        ? httpError(503, "unavailable")
        : jsonOk("missing", request.model);
    });
    const result = await summarizeFeaturedPapers({
      papers: [featuredPaper("good"), featuredPaper("missing")],
      scopeBySourceId,
      config: digestConfig({ summarizeConcurrency: 1 }),
      clock: createFakeClock(),
      jitterMs: () => 0,
    });
    assert.deepEqual(
      requests.map((r) => [r.paperId, r.model]),
      [
        ["good", "primary-model"],
        ["missing", "primary-model"],
        ["missing", "gemini-3.5-flash-lite"],
        ["missing", "gemini-3.5-flash-lite"],
      ],
    );
    assert.equal(result.fieldsById.get("good")?.summaryZh, "繁中摘要 good");
    assert.equal(
      result.fieldsById.get("missing")?.summaryZh,
      "繁中摘要 missing",
    );
    assert.equal(result.stats.failed, 0);
  });

  test("permanent fallback 410 and malformed output are not retried", async () => {
    for (const malformed of [false, true]) {
      const clock = createFakeClock();
    installLlmRateLimitTestHarness({ clock, minStartIntervalMs: 0 });
      const { requests } = installSummarizeFetch((request) => {
        if (request.model === "primary-model" || !malformed)
          return httpError(410, "gone");
        return new Response(
          JSON.stringify(chatCompletion("not json", request.model)),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      });
      const result = await summarizeFeaturedPapers({
        papers: [featuredPaper("missing")],
        scopeBySourceId,
        config: digestConfig(),
        clock,
      });
      assert.equal(requests.length, 2);
      assert.deepEqual(clock.sleeps, []);
      assert.equal(result.stats.failed, 1);
    }
  });

  test("fallback 503 retry is skipped when wait plus useful request exceeds shared budget", async (t) => {
    const clock = createFakeClock();
    installLlmRateLimitTestHarness({ clock, minStartIntervalMs: 0 });
    const logs: string[] = [];
    t.mock.method(console, "log", (...args: unknown[]) =>
      logs.push(args.join(" ")),
    );
    const { requests } = installSummarizeFetch((request) => {
      if (request.model === "primary-model") return httpError(410, "gone");
      clock.advance(1_001);
      return httpError(503, "unavailable");
    });
    const result = await summarizeFeaturedPapers({
      papers: [featuredPaper("missing")],
      scopeBySourceId,
      config: digestConfig({ summarizeStageBudgetMs: 3_000 }),
      clock,
      jitterMs: () => 0,
    });
    assert.equal(requests.length, 2);
    assert.deepEqual(clock.sleeps, []);
    assert.equal(result.stats.failed, 1);
    assert.match(
      logs.join("\n"),
      /transient retry skipped · reason=budget_exhausted/,
    );
    assert.match(
      logs.join("\n"),
      /WARNING chinese_incomplete stage=summarize failed=1 ids=\["missing"\]/,
    );
  });

  test("fallback retry timeout is clipped to the shared time left after request and backoff", async (t) => {
    const clock = createFakeClock();
    installLlmRateLimitTestHarness({ clock, minStartIntervalMs: 0 });
    const logs: string[] = [];
    t.mock.method(console, "log", (...args: unknown[]) =>
      logs.push(args.join(" ")),
    );
    const { requests } = installSummarizeFetch((request, index) => {
      if (index === 0) return httpError(410, "gone");
      if (index === 1) {
        clock.advance(500);
        return httpError(503, "unavailable");
      }
      return jsonOk(request.paperId, request.model);
    });
    const result = await summarizeFeaturedPapers({
      papers: [featuredPaper("missing")],
      scopeBySourceId,
      config: digestConfig({ summarizeStageBudgetMs: 3_000 }),
      clock,
      jitterMs: () => 0,
    });
    assert.equal(requests.length, 3);
    assert.equal(result.stats.failed, 0);
    assert.match(
      logs.join("\n"),
      /transient-retry.*HTTP create.*timeout=1500ms/,
    );
  });
  test("primary success keeps fields and does not call fallback", async () => {
    const paper = featuredPaper("p1");
    const { requests } = installSummarizeFetch((request) => jsonOk(request.paperId, request.model));

    const { fieldsById, stats } = await summarizeFeaturedPapers({
      papers: [paper],
      scopeBySourceId,
      config: digestConfig(),
      clock: createFakeClock(),
      jitterMs: () => 0,
    });

    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.model, "primary-model");
    assert.equal(fieldsById.get("p1")?.titleZh, "繁中標題 p1");
    assert.deepEqual(stats, {
      requested: 1,
      llmSummarized: 1,
      primarySucceeded: 1,
      fallbackSucceeded: 0,
      failed: 0,
    });
  });

  test("records API-returned model id separately from requested env model", async () => {
    const paper = featuredPaper("alias");
    installSummarizeFetch(() => jsonOk("alias", "provider-alias"));

    const { models } = await summarizeFeaturedPapers({
      papers: [paper],
      scopeBySourceId,
      config: digestConfig({ model: "env-primary" }),
      clock: createFakeClock(),
      jitterMs: () => 0,
    });

    assert.equal(models.primary.requested, "env-primary");
    assert.deepEqual(models.primary.observed, ["provider-alias"]);
    assert.equal(models.primary.succeeded, 1);
    assert.equal(models.fallback?.requested, "gemini-3.5-flash-lite");
    assert.equal(models.fallback?.succeeded, 0);
  });

  test("primary 529 goes to fallback without same-model retry", async () => {
    const paper = featuredPaper("p2");
    const { requests } = installSummarizeFetch((request) => {
      if (request.model === "primary-model") {
        return httpError(529, "529 status code (no body)");
      }
      return jsonOk(request.paperId, request.model);
    });

    const { fieldsById, stats } = await summarizeFeaturedPapers({
      papers: [paper],
      scopeBySourceId,
      config: digestConfig(),
      clock: createFakeClock(),
      jitterMs: () => 0,
    });

    assert.deepEqual(
      requests.map((item) => item.model),
      ["primary-model", "gemini-3.5-flash-lite"],
    );
    assert.equal(fieldsById.get("p2")?.summaryZh, "繁中摘要 p2");
    assert.deepEqual(stats, {
      requested: 1,
      llmSummarized: 1,
      primarySucceeded: 0,
      fallbackSucceeded: 1,
      failed: 0,
    });
  });

  test("fallback uses separate Gemini baseUrl and API key", async () => {
    const paper = featuredPaper("p2b");
    const { requests } = installSummarizeFetch((request) => {
      if (request.model === "primary-model") {
        return httpError(529, "529 status code (no body)");
      }
      return jsonOk(request.paperId, request.model);
    });

    await summarizeFeaturedPapers({
      papers: [paper],
      scopeBySourceId,
      config: digestConfig(),
      clock: createFakeClock(),
      jitterMs: () => 0,
    });

    assert.equal(requests.length, 2);
    assert.match(requests[0]?.url ?? "", /api\.example\.test/);
    assert.match(requests[0]?.authorization ?? "", /test-digest-key/);
    assert.match(requests[1]?.url ?? "", /generativelanguage\.googleapis\.com/);
    assert.match(requests[1]?.authorization ?? "", /test-gemini-key/);
    assert.equal(requests[1]?.model, "gemini-3.5-flash-lite");
  });

  test("both models fail keeps English card stats", async () => {
    const paper = featuredPaper("p3");
    installSummarizeFetch((request) => httpError(503, `${request.model} unavailable`));

    const { fieldsById, stats } = await summarizeFeaturedPapers({
      papers: [paper],
      scopeBySourceId,
      config: digestConfig(),
      clock: createFakeClock(),
      jitterMs: () => 0,
    });

    assert.equal(fieldsById.size, 0);
    assert.deepEqual(stats, {
      requested: 1,
      llmSummarized: 0,
      primarySucceeded: 0,
      fallbackSucceeded: 0,
      failed: 1,
    });
  });

  test("429 waits once then retries primary before fallback", async () => {
    const paper = featuredPaper("p4");
    const clock = createFakeClock();
    installLlmRateLimitTestHarness({ clock, minStartIntervalMs: 0 });
    let primaryCalls = 0;
    const { requests } = installSummarizeFetch((request) => {
      if (request.model === "primary-model") {
        primaryCalls += 1;
        if (primaryCalls === 1) {
          return httpError(429, "rate limited", { "retry-after": "1" });
        }
        return httpError(529, "still overloaded");
      }
      return jsonOk(request.paperId, request.model);
    });

    const { stats } = await summarizeFeaturedPapers({
      papers: [paper],
      scopeBySourceId,
      config: digestConfig(),
      clock,
      jitterMs: () => 0,
    });

    assert.deepEqual(
      requests.map((item) => item.model),
      ["primary-model", "primary-model", "gemini-3.5-flash-lite"],
    );
    assert.deepEqual(clock.sleeps, [1_000]);
    assert.deepEqual(stats, {
      requested: 1,
      llmSummarized: 1,
      primarySucceeded: 0,
      fallbackSucceeded: 1,
      failed: 0,
    });
  });

  test("429 with successful primary retry never calls fallback", async () => {
    const paper = featuredPaper("p5");
    const clock = createFakeClock();
    installLlmRateLimitTestHarness({ clock, minStartIntervalMs: 0 });
    let primaryCalls = 0;
    const { requests } = installSummarizeFetch((request) => {
      if (request.model === "primary-model") {
        primaryCalls += 1;
        if (primaryCalls === 1) {
          return httpError(429, "rate limited", { "retry-after": "2" });
        }
        return jsonOk(request.paperId, request.model);
      }
      throw new Error("fallback should not run");
    });

    const { stats } = await summarizeFeaturedPapers({
      papers: [paper],
      scopeBySourceId,
      config: digestConfig(),
      clock,
      jitterMs: () => 0,
    });

    assert.deepEqual(
      requests.map((item) => item.model),
      ["primary-model", "primary-model"],
    );
    assert.deepEqual(clock.sleeps, [2_000]);
    assert.equal(stats.primarySucceeded, 1);
    assert.equal(stats.fallbackSucceeded, 0);
  });

  test("budget exhaustion skips fallback and counts as failed", async () => {
    const paper = featuredPaper("p6");
    const clock = createFakeClock();
    installLlmRateLimitTestHarness({ clock, minStartIntervalMs: 0 });
    const { requests } = installSummarizeFetch((request) => {
      if (request.model === "primary-model") {
        // Advance wall budget past stage limit before fallback can start.
        clock.advance(900_000);
        return httpError(529, "529 status code (no body)");
      }
      throw new Error("fallback should be budget-skipped");
    });

    const logs: string[] = [];
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };

    const { fieldsById, stats } = await summarizeFeaturedPapers({
      papers: [paper],
      scopeBySourceId,
      config: digestConfig({ summarizeStageBudgetMs: 900_000 }),
      clock,
      jitterMs: () => 0,
    });

    assert.deepEqual(
      requests.map((item) => item.model),
      ["primary-model"],
    );
    assert.equal(fieldsById.size, 0);
    assert.equal(stats.failed, 1);
    assert.match(logs.join("\n"), /role=fallback reason=budget_exhausted/);
  });

  test("partial success: one primary ok, one fallback ok, one failed", async () => {
    const papers = [featuredPaper("ok"), featuredPaper("fb"), featuredPaper("bad")];
    const { requests } = installSummarizeFetch((request) => {
      if (request.paperId === "ok") {
        return jsonOk(request.paperId, request.model);
      }
      if (request.paperId === "fb") {
        if (request.model === "primary-model") {
          return httpError(500, "primary boom");
        }
        return jsonOk(request.paperId, request.model);
      }
      return httpError(500, "always fail");
    });

    const { fieldsById, stats } = await summarizeFeaturedPapers({
      papers,
      scopeBySourceId,
      config: digestConfig({ summarizeConcurrency: 1, summarizeFallbackConcurrency: 1 }),
      clock: createFakeClock(),
      jitterMs: () => 0,
    });

    assert.equal(fieldsById.has("ok"), true);
    assert.equal(fieldsById.has("fb"), true);
    assert.equal(fieldsById.has("bad"), false);
    assert.ok(requests.some((item) => item.paperId === "ok" && item.model === "primary-model"));
    assert.ok(requests.some((item) => item.paperId === "fb" && item.model === "gemini-3.5-flash-lite"));
    assert.ok(!requests.some((item) => item.paperId === "ok" && item.model === "gemini-3.5-flash-lite"));
    assert.deepEqual(stats, {
      requested: 3,
      llmSummarized: 2,
      primarySucceeded: 1,
      fallbackSucceeded: 1,
      failed: 1,
    });
  });

  test("malformed primary JSON can be recovered by fallback", async () => {
    const paper = featuredPaper("p7");
    const { requests } = installSummarizeFetch((request) => {
      if (request.model === "primary-model") {
        return new Response(
          JSON.stringify(chatCompletion("this is not json", request.model)),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return jsonOk(request.paperId, request.model);
    });

    const { fieldsById, stats, models } = await summarizeFeaturedPapers({
      papers: [paper],
      scopeBySourceId,
      config: digestConfig(),
      clock: createFakeClock(),
      jitterMs: () => 0,
    });

    assert.deepEqual(
      requests.map((item) => item.model),
      ["primary-model", "gemini-3.5-flash-lite"],
    );
    assert.equal(fieldsById.get("p7")?.titleZh, "繁中標題 p7");
    assert.equal(stats.fallbackSucceeded, 1);
    assert.deepEqual(models.primary.observed, ["primary-model"]);
    assert.equal(models.primary.succeeded, 0);
    assert.deepEqual(models.fallback?.observed, ["gemini-3.5-flash-lite"]);
  });

  test("id mismatch on primary goes to fallback", async () => {
    const paper = featuredPaper("p8");
    installSummarizeFetch((request) => {
      if (request.model === "primary-model") {
        return new Response(
          JSON.stringify(
            chatCompletion(
              JSON.stringify({
                id: "wrong-id",
                title_zh: "錯",
                summary_zh: "錯",
                topic_tags: ["x"],
              }),
              request.model,
            ),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return jsonOk(request.paperId, request.model);
    });

    const { fieldsById, stats } = await summarizeFeaturedPapers({
      papers: [paper],
      scopeBySourceId,
      config: digestConfig(),
      clock: createFakeClock(),
      jitterMs: () => 0,
    });

    assert.equal(fieldsById.get("p8")?.titleZh, "繁中標題 p8");
    assert.equal(stats.primarySucceeded, 0);
    assert.equal(stats.fallbackSucceeded, 1);
  });
});

describe("summarizeFeaturedPapers structured-output classification", () => {
  test("schema failure on one paper does not pollute another paper", async (t) => {
    const logs: string[] = [];
    t.mock.method(console, "log", (...args: unknown[]) => logs.push(args.join(" ")));

    installSummarizeFetch((request) => {
      if (request.paperId === "good") return jsonOk("good", request.model);
      return new Response(
        JSON.stringify(
          chatCompletion(
            JSON.stringify({
              id: "bad",
              title_zh: "壞標題",
              summary_zh: null,
              topic_tags: ["x"],
            }),
            request.model,
          ),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const { fieldsById, stats } = await summarizeFeaturedPapers({
      papers: [featuredPaper("good"), featuredPaper("bad")],
      scopeBySourceId,
      config: digestConfig({
        fallbackModel: undefined,
        fallbackApiKey: undefined,
        fallbackBaseUrl: undefined,
        summarizeConcurrency: 1,
      }),
      clock: createFakeClock(),
      jitterMs: () => 0,
    });

    assert.equal(fieldsById.get("good")?.summaryZh, "繁中摘要 good");
    assert.equal(fieldsById.has("bad"), false);
    assert.equal(stats.primarySucceeded, 1);
    assert.equal(stats.failed, 1);
    assert.match(logs.join("\n"), /schema_validation/);
    assert.match(logs.join("\n"), /invalid_type at summary_zh/);
    assert.match(logs.join("\n"), /summarize parse: requested=2 valid=1 salvaged=1/);
  });

  test("distinguishes provider failure, JSON parse failure, and schema validation failure", async (t) => {
    const logs: string[] = [];
    t.mock.method(console, "log", (...args: unknown[]) => logs.push(args.join(" ")));

    installSummarizeFetch((request) => {
      if (request.paperId === "provider") return httpError(500, "provider boom");
      if (request.paperId === "json") {
        return new Response(JSON.stringify(chatCompletion("{ not json", request.model)), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify(
          chatCompletion(
            JSON.stringify({
              id: "schema",
              title_zh: "標題",
              topic_tags: ["x"],
            }),
            request.model,
          ),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const { fieldsById, stats } = await summarizeFeaturedPapers({
      papers: [featuredPaper("provider"), featuredPaper("json"), featuredPaper("schema")],
      scopeBySourceId,
      config: digestConfig({
        fallbackModel: undefined,
        fallbackApiKey: undefined,
        fallbackBaseUrl: undefined,
        summarizeConcurrency: 1,
      }),
      clock: createFakeClock(),
      jitterMs: () => 0,
    });

    assert.equal(fieldsById.size, 0);
    assert.equal(stats.failed, 3);
    const joined = logs.join("\n");
    assert.match(joined, /parse=provider_failure/);
    assert.match(joined, /parse=json_parse/);
    assert.match(joined, /parse=schema_validation/);
    assert.match(joined, /json_parse=1 schema_validation=1 id_mismatch=0 provider_failure=1/);
    assert.match(joined, /json_parse json_parse:/);
  });

  test("missing fields keep the English fallback for that paper only", async () => {
    installSummarizeFetch((request) => {
      if (request.paperId === "ok") return jsonOk("ok", request.model);
      return new Response(
        JSON.stringify(
          chatCompletion(
            JSON.stringify({
              id: "missing",
              title_zh: "只有標題",
              summary_zh: "只有摘要",
            }),
            request.model,
          ),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const { fieldsById, stats } = await summarizeFeaturedPapers({
      papers: [featuredPaper("ok"), featuredPaper("missing")],
      scopeBySourceId,
      config: digestConfig({
        fallbackModel: undefined,
        fallbackApiKey: undefined,
        fallbackBaseUrl: undefined,
        summarizeConcurrency: 1,
      }),
      clock: createFakeClock(),
      jitterMs: () => 0,
    });

    assert.equal(fieldsById.has("ok"), true);
    assert.equal(fieldsById.has("missing"), false);
    assert.equal(stats.llmSummarized, 1);
    assert.equal(stats.failed, 1);
  });
});
