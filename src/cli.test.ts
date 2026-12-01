import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { runCli } from "./index.js";
import type { PolishResult } from "./workflow.js";

function makeStubResult(status: PolishResult["status"]): PolishResult {
  const passed = status !== "needs_review";
  const review = status === "unreviewed" ? undefined : {
    passed,
    summary: passed ? "ok" : "needs fix",
    issues: passed ? [] : ["drift"],
    suggestions: passed ? [] : ["fix"],
  };
  return {
    status,
    originalText: "原文",
    polishedText: "润色正文",
    provider: "faux",
    modelId: "faux-1",
    appliedSkills: [],
    glossaryCount: 0,
    attempts: 1,
    reviewEnabled: status !== "unreviewed",
    passed,
    review,
    chunks: [{ chunkIndex: 1, originalText: "原文", polishedText: "润色正文", attempts: 1, passed, review, rounds: [], messages: [] }],
    failedChunks: passed ? [] : [{ chunkIndex: 1, originalText: "原文", polishedText: "润色正文", attempts: 1, passed: false, review, rounds: [], messages: [] }],
    rounds: [],
    messages: [],
  };
}

function makeDeps(status: PolishResult["status"]) {
  const faux = fauxProvider({ provider: "faux" });
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  return {
    resolveModelConfig: async () => ({ models, model, thinkingLevel: "off" as const }),
    polishText: async () => makeStubResult(status),
  };
}

test("CLI --strict returns 2, saves --report, and withholds --output on needs_review", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-polisher-cli-"));
  try {
    const inputPath = join(dir, "in.txt");
    const outputPath = join(dir, "out.txt");
    const reportPath = join(dir, "report.json");
    await writeFile(inputPath, "原始转录", "utf8");

    const code = await runCli(
      ["--file", inputPath, "--output", outputPath, "--report", reportPath, "--strict"],
      makeDeps("needs_review"),
    );
    assert.equal(code, 2);
    const savedReport = JSON.parse(await readFile(reportPath, "utf8"));
    assert.equal(savedReport.status, "needs_review");
    await assert.rejects(readFile(outputPath, "utf8"), { code: "ENOENT" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI writes --output on pass and rejects report colliding with input/output", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-polisher-cli-"));
  try {
    const inputPath = join(dir, "in.txt");
    const outputPath = join(dir, "out.txt");
    await writeFile(inputPath, "原始转录", "utf8");

    const okCode = await runCli(["--file", inputPath, "--output", outputPath], makeDeps("passed"));
    assert.equal(okCode, 0);
    assert.equal((await readFile(outputPath, "utf8")).trim(), "润色正文");

    const collideCode = await runCli(["--file", inputPath, "--report", inputPath], makeDeps("passed"));
    assert.equal(collideCode, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
