import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { sendDigestEmail } from "../../src/email/sendDigest.js";
import { validateProcessedPapersFile } from "../../src/processedData.js";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const fixture = (date: string) =>
  validateProcessedPapersFile(
    JSON.parse(
      readFileSync(join(repo, `test/fixtures/quality/${date}.json`), "utf8"),
    ),
  );

for (const date of ["2026-11-08", "2026-11-15", "2026-11-29"]) {
  test(`${date}: empty sends skip without credentials or transport, including dry-run`, async (t) => {
    t.mock.method(globalThis, "fetch", async () => {
      throw new Error("network forbidden");
    });
    let calls = 0;
    for (const dryRun of [false, true]) {
      const result = await sendDigestEmail(
        { ...fixture(date), dryRun },
        async () => {
          calls++;
          throw new Error("must not send");
        },
      );
      assert.equal(result.status, "skipped-empty");
      assert.equal(result.skipped, "empty-digest");
      assert.equal(result.paperCount, 0);
      assert.equal(result.dryRun, dryRun);
    }
    assert.equal(calls, 0);
  });
}

test("papers hidden by skip or missing digestLine do not trigger sending", async () => {
  const input = fixture("2026-12-02");
  input.papers = input.papers.slice(0, 2);
  input.papers[0]!.digestLine = "skip";
  delete input.papers[1]!.digestLine;
  const result = await sendDigestEmail(input, async () => {
    throw new Error("must not send");
  });
  assert.equal(result.skipped, "empty-digest");
});

test("nonempty send preserves subject, visible count, HTML and recipient; dry-run never invokes transport", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("network forbidden");
  });
  const originalEnv = { ...process.env };
  t.after(() => {
    process.env = originalEnv;
  });
  Object.assign(process.env, {
    RESEND_API_KEY: "offline-key",
    DIGEST_TO_EMAIL: "reader@example.test",
    DIGEST_FROM_EMAIL: "digest@example.test",
    DIGEST_SUBJECT_PREFIX: "Fixture",
  });
  const input = fixture("2026-12-02");
  // A complete content day remains sendable; only visible-count emptiness blocks sends.
  for (const p of input.papers) {
    p.titleZh = "標題";
    p.summaryZh = "摘要";
  }
  let calls = 0;
  const send: NonNullable<Parameters<typeof sendDigestEmail>[1]> = async (
    config,
    message,
  ) => {
    calls++;
    assert.deepEqual(config.to, ["reader@example.test"]);
    assert.match(message.html, /精選 12 篇 · 更多收錄 42 篇/);
    assert.match(message.html, /摘要/);
    assert.equal(message.subject, "Fixture · 2026-12-02 (54 papers)");
    return { id: "offline-email-id" };
  };
  const result = await sendDigestEmail(input, send);
  assert.equal(result.status, "sent");
  assert.equal(result.emailId, "offline-email-id");
  assert.equal(result.paperCount, 54);
  const dry = await sendDigestEmail({ ...input, dryRun: true }, send);
  assert.equal(dry.status, "dry-run");
  assert.equal(calls, 1);
  const overflowOnly = {
    ...input,
    papers: input.papers.filter((p) => !p.featured),
  };
  const overflow = await sendDigestEmail(
    { ...overflowOnly, dryRun: true },
    send,
  );
  assert.equal(overflow.status, "dry-run");
  assert.equal(overflow.paperCount, 42);
});

function runCli(
  date: string,
  response: "sent" | "failed" | "forbidden",
  dryRun = false,
) {
  // A disposable work directory inside this worktree: no real output or .env is read/written.
  const cwd = mkdtempSync(join(repo, "test/.quality-cli-"));
  try {
    cpSync(join(repo, "config"), join(cwd, "config"), { recursive: true });
    const dir = join(cwd, "data/processed", date);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "papers.json"), JSON.stringify(fixture(date)));
    const summaryPath = join(cwd, "summary.md");
    const transport =
      response === "forbidden"
        ? 'async () => { throw new Error("NETWORK FORBIDDEN"); }'
        : `async () => new Response(${JSON.stringify(JSON.stringify(response === "sent" ? { id: "offline-id" } : { message: "offline failure" }))}, {status: ${response === "sent" ? 200 : 503}})`;
    const script = `globalThis.fetch = ${transport}; process.argv = [process.execPath, "sendDigest", "--date", ${JSON.stringify(date)}${dryRun ? ', "--dry-run"' : ""}]; await import(${JSON.stringify(new URL("../../src/commands/sendDigest.ts", import.meta.url).href)});`;
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        resolve(repo, "node_modules/tsx/dist/loader.mjs"),
        "--input-type=module",
        "-e",
        script,
      ],
      {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          RESEND_API_KEY: "offline-key",
          DIGEST_TO_EMAIL: "reader@example.test",
          DIGEST_FROM_EMAIL: "digest@example.test",
          GITHUB_STEP_SUMMARY: summaryPath,
        },
      },
    );
    return { ...result, summary: readFileSync(summaryPath, "utf8") };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("CLI dry-run reports would skip for each historical empty date and writes Step Summary", () => {
  for (const date of ["2026-11-08", "2026-11-15", "2026-11-29"]) {
    const result = runCli(date, "forbidden", true);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Would skip empty digest/);
    assert.doesNotMatch(result.stdout, /Would send|NETWORK FORBIDDEN/);
    assert.match(result.summary, /因空信未寄/);
    assert.match(result.summary, /來源完整性未知/);
  }
});

test("CLI reports accepted send with incomplete Chinese; a green exit does not imply complete quality", () => {
  const result = runCli("2026-12-02", "sent");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Resend email id: offline-id/);
  assert.match(result.summary, /需注意/);
  assert.match(result.summary, /10\/12（83.3%）/);
  assert.match(result.summary, /18\/42（42.9%）/);
  assert.match(result.summary, /已寄（Resend 已接受/);
});

test("CLI preserves failed exit and explicitly records failed send in logs and Step Summary", () => {
  const result = runCli("2026-12-02", "failed");
  assert.equal(result.status, 1);
  assert.match(result.stdout, /寄送失敗/);
  assert.match(result.stderr, /Resend API error \(503\): offline failure/);
  assert.match(result.summary, /寄送失敗/);
  assert.doesNotMatch(result.summary, /寄送結果：已寄/);
});
