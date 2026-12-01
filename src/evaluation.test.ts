import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { evaluateDataset, type EvaluationCase } from "./evaluation.js";
import { runEvaluationCli } from "./eval.js";
import { SUBMIT_REVIEW_TOOL_NAME } from "./reviewer.js";

const sampleCase: EvaluationCase = {
  id: "case-1",
  category: "numbers",
  originalText: "延迟下降了 20%。",
  mustPreserve: ["20%"],
  allowedEdits: ["去口语词"],
  candidateDraft: "延迟下降了不少。",
  expectedPassed: false,
};

test("evaluateDataset validate-only checks schema without invoking model resolver", async () => {
  let called = false;
  const report = await evaluateDataset([sampleCase], { run: false }, {
    resolveOptions: () => {
      called = true;
      throw new Error("should not resolve");
    },
  });
  assert.equal(called, false);
  assert.equal(report.execution, "validate-only");
  assert.equal(report.cases, 1);
});

test("evaluateDataset runs generate and judge modes and computes summary stats", async () => {
  const polisher = fauxProvider({ provider: "faux-eval-p" });
  const reviewer = fauxProvider({ provider: "faux-eval-r" });
  const models = createModels();
  models.setProvider(polisher.provider);
  models.setProvider(reviewer.provider);

  polisher.setResponses([
    () => fauxAssistantMessage([fauxText("延迟下降了 20%。")]),
    () => fauxAssistantMessage([fauxText("延迟下降了 20%。")]),
  ]);
  reviewer.setResponses([
    () => fauxAssistantMessage([fauxToolCall(SUBMIT_REVIEW_TOOL_NAME, { passed: true, summary: "ok" })]),
  ]);

  const genReport = await evaluateDataset(
    [sampleCase],
    { run: true, mode: "generate", variants: ["single", "guarded"] },
    { resolveOptions: () => ({ models, model: polisher.getModel(), reviewModels: models, reviewModel: reviewer.getModel() }) },
  );
  assert.equal(genReport.records.length, 2);
  assert.equal(genReport.records[1].predictedPassed, true);

  reviewer.setResponses([
    () => fauxAssistantMessage([fauxToolCall(SUBMIT_REVIEW_TOOL_NAME, { passed: false, summary: "漏掉 20%" })]),
  ]);
  const judgeReport = await evaluateDataset(
    [sampleCase],
    { run: true, mode: "judge", variants: ["guarded"] },
    { resolveOptions: () => ({ models, model: polisher.getModel(), reviewModels: models, reviewModel: reviewer.getModel() }) },
  );
  assert.equal(judgeReport.summary[0].rejectedIncorrect, 1);
  assert.equal(judgeReport.summary[0].falseAcceptRate, 0);
});

test("runEvaluationCli summarizes human annotations offline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-polisher-eval-"));
  try {
    const runPath = join(dir, "run.json");
    const annPath = join(dir, "ann.json");
    const outPath = join(dir, "out.json");
    await writeFile(runPath, JSON.stringify({
      schemaVersion: 1,
      execution: "run",
      records: [{
        caseId: "case-1",
        category: "numbers",
        variant: "dual",
        mode: "generate",
        originalText: "原文",
        mustPreserve: ["x"],
        allowedEdits: ["y"],
        config: {},
        models: {},
        elapsedMs: 10,
        requestCounts: { polish: 1, review: 1, total: 2 },
        draftText: "成稿",
        predictedPassed: true,
        human: { passed: null, reviewer: "", notes: "" },
      }],
    }), "utf8");
    await writeFile(annPath, JSON.stringify([
      { caseId: "case-1", variant: "dual", draftText: "成稿", passed: true, reviewer: "alice", notes: "good" },
    ]), "utf8");

    const code = await runEvaluationCli(["--summarize", runPath, "--annotations", annPath, "--output", outPath]);
    assert.equal(code, 0);
    const merged = JSON.parse(await readFile(outPath, "utf8"));
    assert.equal(merged.summary[0].humanPassRate, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
