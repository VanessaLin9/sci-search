import assert from "node:assert/strict";
import { test } from "node:test";
import { waitForDigestFallbackRetry } from "../../src/digest/digestFallbackRetry.js";
import type { ClassifiedRoutingFailure } from "../../src/routing/classifyRoutingFailure.js";
import { createRoutingBudget } from "../../src/routing/routingBudget.js";
import { createFakeClock } from "../routing/helpers/fakeClock.js";

test("fallback retry accepts transient failures and rejects permanent/output failures", async () => {
  const cases: Array<[ClassifiedRoutingFailure, boolean]> = [
    ...[500, 502, 503, 504, 529].map(
      (status): [ClassifiedRoutingFailure, boolean] => [
        { kind: "server_error", status, message: "temporary" },
        true,
      ],
    ),
    [{ kind: "network", message: "connection reset" }, true],
    [{ kind: "timeout", message: "timed out" }, true],
    [{ kind: "unknown", status: 410, message: "gone" }, false],
    [{ kind: "server_error", status: 501, message: "not implemented" }, false],
    [{ kind: "auth", status: 401, message: "unauthorized" }, false],
    [{ kind: "parse", message: "invalid JSON" }, false],
    [{ kind: "length", message: "truncated" }, false],
    [{ kind: "config", message: "missing key" }, false],
    [{ kind: "unknown", message: "unknown failure" }, false],
  ];
  for (const [failure, expected] of cases) {
    const clock = createFakeClock();
    const result = await waitForDigestFallbackRetry(
      {
        clock,
        budget: createRoutingBudget(clock, 10_000),
        jitterMs: () => 250,
      },
      failure,
      "fallback",
      ["missing"],
    );
    assert.equal(result, expected, `${failure.kind}/${failure.status}`);
    assert.deepEqual(clock.sleeps, expected ? [1_250] : []);
  }
});

test("fallback 429 is owned by transport; 503 respects its retry hint", async () => {
  for (const kind of ["rate_limit", "server_error"] as const) {
    const clock = createFakeClock();
    const result = await waitForDigestFallbackRetry(
      {
        clock,
        budget: createRoutingBudget(clock, 10_000),
        jitterMs: () => 0,
      },
      {
        kind,
        status: kind === "rate_limit" ? 429 : 503,
        message: "temporary",
        headers: new Headers({ "retry-after": "2" }),
      },
      "fallback",
      ["missing"],
    );
    assert.equal(result, kind === "server_error");
    assert.deepEqual(clock.sleeps, kind === "server_error" ? [2_000] : []);
  }
});

test("fallback retry caps provider waits and checks budget again after late sleep", async () => {
  const clock = createFakeClock();
  const budget = createRoutingBudget(clock, 61_000);
  const result = await waitForDigestFallbackRetry(
    { clock, budget, jitterMs: () => 0 },
    {
      kind: "server_error",
      status: 503,
      message: "temporarily unavailable",
      headers: new Headers({ "retry-after": "9999" }),
    },
    "fallback",
    ["missing"],
  );
  assert.equal(result, true);
  assert.deepEqual(clock.sleeps, [60_000]);
  assert.equal(budget.requestTimeoutMs(5_000), 1_000);

  const lateClock = createFakeClock();
  const lateBudget = createRoutingBudget(lateClock, 3_000);
  lateClock.sleep = async () => {
    lateClock.advance(3_001);
  };
  const skipped = await waitForDigestFallbackRetry(
    {
      clock: lateClock,
      budget: lateBudget,
      jitterMs: () => 0,
    },
    { kind: "server_error", status: 503, message: "temporary" },
    "fallback",
    ["missing"],
  );
  assert.equal(skipped, false);
});
