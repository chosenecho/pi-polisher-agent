import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const fixturePath = fileURLToPath(new URL("./cli.fixture.ts", import.meta.url));
const projectDir = fileURLToPath(new URL("../", import.meta.url));

function invoke(scenario: string, args: string[]) {
  // Keep only OS runtime variables; real model credentials and .env are never read.
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "Path", "SystemRoot", "WINDIR", "TEMP", "TMP", "HOME", "USERPROFILE"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const child = spawnSync(process.execPath, ["--import", "tsx", fixturePath, scenario,
    "--max-attempts", "1", "--no-guardrails", "--review-model", "offline-reviewer", ...args], {
    cwd: projectDir,
    env,
    encoding: "utf-8",
    input: "",
    timeout: 30_000,
  });
  assert.ifError(child.error);
  return child;
}

async function inTemp(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "pi-cli-"));
  try { await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test("CLI strict needs_review exits 2, preserves output, and retains full JSON report", async () => {
  await inTemp(async (dir) => {
    const output = join(dir, "result.txt");
    const report = join(dir, "report.json");
    await writeFile(output, "existing result", "utf-8");
    const child = invoke("failed", ["--strict", "--output", output, "--report", report, "今天会议确定了方案。"]);
    assert.equal(child.status, 2, child.stderr);
    assert.equal(child.stdout, "");
    assert.equal(await readFile(output, "utf-8"), "existing result");
    const audit = JSON.parse(await readFile(report, "utf-8"));
    assert.equal(audit.status, "needs_review");
    assert.equal(audit.passed, false);
    assert.equal(audit.failedChunks.length, 1);
    assert.deepEqual(audit.failedChunks[0].review.issues, ["主体指代不明确。"]);
    assert.ok(audit.totalUsage.polish);
    assert.ok(audit.totalUsage.review);
    assert.ok(audit.totalUsage.total);
    assert.ok(Array.isArray(audit.regions));
    assert.ok(Array.isArray(audit.boundaryReviews));
    assert.match(child.stderr, /人工复核/);
  });
});

test("CLI default preserves final-draft output after failed review", () => {
  const child = invoke("failed", ["今天会议确定了方案。"]);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, "今天会议确定了方案。\n");
  assert.doesNotMatch(child.stdout, /评审|人工复核|Agent/);
});

test("CLI strict passed emits only body and writes output", async () => {
  await inTemp(async (dir) => {
    const output = join(dir, "result.txt");
    const child = invoke("passed", ["--strict", "--output", output, "今天会议确定了方案。"]);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, "今天会议确定了方案。\n");
    assert.equal(await readFile(output, "utf-8"), child.stdout);
  });
});

test("CLI strict no-review preserves unreviewed status without claiming a review pass", async () => {
  await inTemp(async (dir) => {
    const report = join(dir, "report.json");
    const child = invoke("passed", ["--strict", "--no-review", "--report", report, "今天会议确定了方案。"]);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, "今天会议确定了方案。\n");
    assert.equal(JSON.parse(await readFile(report, "utf-8")).status, "unreviewed");
  });
});

test("CLI report path cannot overwrite input or output, including normalized aliases", async () => {
  await inTemp(async (dir) => {
    const file = join(dir, "source.txt");
    await writeFile(file, "original content", "utf-8");
    for (const args of [
      ["--file", file, "--report", join(dir, ".", "source.txt")],
      ["--glossary", file, "--report", file, "今天会议确定了方案。"],
      ["--output", file, "--report", file, "今天会议确定了方案。"],
    ]) {
      const child = invoke("passed", args);
      assert.equal(child.status, 1, child.stderr);
      assert.equal(child.stdout, "");
      assert.match(child.stderr, /报告路径/);
      assert.equal(await readFile(file, "utf-8"), "original content");
    }
  });
});

test("CLI strict withholds unresolved boundary-only failures and forwards boundary-review", async () => {
  await inTemp(async (dir) => {
    const report = join(dir, "report.json");
    const child = invoke("boundary", ["--strict", "--boundary-review", "--report", report, "今天会议确定了方案。"]);
    assert.equal(child.status, 2, child.stderr);
    assert.equal(child.stdout, "");
    assert.match(child.stderr, /衔接复核.*1, 2/);
    const audit = JSON.parse(await readFile(report, "utf-8"));
    assert.deepEqual(audit.failedChunks, []);
    assert.equal(audit.boundaryReviews[0].resolved, false);
  });
});

test("CLI strict buffers no-review deltas even if the workflow fails midway", () => {
  const child = invoke("stream-error", ["--strict", "--no-review", "今天会议确定了方案。"]);
  assert.equal(child.status, 1);
  assert.equal(child.stdout, "");
  assert.match(child.stderr, /offline interrupted stream/);
});

test("CLI default no-review streams only the final body", () => {
  const child = invoke("passed", ["--no-review", "今天会议确定了方案。"]);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, "今天会议确定了方案。\n");
});

test("CLI operational errors exit 1 and keep stdout empty", () => {
  const child = invoke("error", ["--strict", "今天会议确定了方案。"]);
  assert.equal(child.status, 1);
  assert.equal(child.stdout, "");
  assert.match(child.stderr, /offline fixture error/);
});
