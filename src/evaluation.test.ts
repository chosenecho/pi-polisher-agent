import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { applyHumanAnnotations, evaluateDataset, summarizeEvaluation, validateDataset, type EvaluationCase } from "./evaluation.js";
import { parseEvaluationArgs, runEvaluationCli } from "./eval.js";

const example: EvaluationCase = { id: "tiny", category: "negation", originalText: "没有取消测试。", mustPreserve: ["未取消"], allowedEdits: ["调整标点"], candidateDraft: "测试未取消。", expectedPassed: true };
function fixture() {
  const polish = fauxProvider({ provider: "eval-polish" });
  const review = fauxProvider({ provider: "eval-review" });
  const models = createModels();
  models.setProvider(polish.provider); models.setProvider(review.provider);
  return { polish, review, options: { models, model: polish.getModel(), reviewModel: review.getModel() } };
}
function verdict(passed: boolean) {
  return fauxAssistantMessage([fauxToolCall("submit_review", { passed, summary: passed ? "保持语义" : "语义改变", issues: passed ? [] : ["改变事实"], suggestions: [] })]);
}

test("evaluation 默认仅校验，40例覆盖8类且预设正反标签均衡", async () => {
  const dataset: unknown = JSON.parse(await readFile("evals/fidelity.json", "utf8"));
  validateDataset(dataset);
  assert.equal(dataset.length, 40);
  assert.equal(dataset.filter((row) => row.expectedPassed).length, 20);
  assert.equal(new Set(dataset.map((row) => row.category)).size, 8);
  const report = await evaluateDataset(dataset, {}, { resolveOptions() { throw new Error("默认模式不应解析凭证"); } });
  assert.equal(report.execution, "validate-only");
  assert.deepEqual(report.records, []);
  assert.equal(report.cases, 40);
});

test("evaluation 无效配置在任何凭证解析之前失败", async () => {
  const deps = { resolveOptions() { throw new Error("意外解析凭证"); } };
  await assert.rejects(evaluateDataset([example, example], { run: true }, deps), /重复样例/);
  await assert.rejects(evaluateDataset([example], { run: true, mode: "judge", variants: ["boundary"] }, deps), /仅支持/);
  await assert.rejects(evaluateDataset([example], { variants: ["dual", "dual"] }, deps), /互不重复/);
  await assert.rejects(evaluateDataset([example], { chunkSize: -1 }, deps), /chunkSize/);
  assert.throws(() => validateDataset([{ ...example, expectedPassed: "true" }]), /expectedPassed/);
});

test("evaluation 四种配置经真实工作流faux执行，保存审计和总用量而不输出messages", async () => {
  const f = fixture();
  f.polish.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage([fauxText("测试未取消。")])));
  f.review.setResponses(Array.from({ length: 3 }, () => verdict(true)));
  let resolutions = 0;
  let forwardedPolish = 0, forwardedReview = 0;
  let tick = 0;
  const report = await evaluateDataset([example], { run: true, maxAttempts: 1 }, {
    resolveOptions: () => { resolutions++; return { ...f.options,
      onEvent: (event: AgentEvent) => { if (event.type === "turn_start") forwardedPolish++; },
      onReviewEvent: (event: AgentEvent) => { if (event.type === "turn_start") forwardedReview++; },
    }; }, now: () => ++tick,
  });
  assert.equal(resolutions, 1);
  assert.equal(f.polish.state.callCount, 4);
  assert.equal(f.review.state.callCount, 3);
  assert.equal(forwardedPolish, 4);
  assert.equal(forwardedReview, 3);
  assert.deepEqual(report.records.map((row) => row.requestCounts), [{ polish: 1, review: 0, total: 1 }, { polish: 1, review: 1, total: 2 }, { polish: 1, review: 1, total: 2 }, { polish: 1, review: 1, total: 2 }]);
  assert.deepEqual(report.records.map((row) => [row.config.review, row.config.enableGuardrails, row.config.boundaryReview]), [[false, false, false], [true, false, false], [true, true, false], [true, true, true]]);
  assert.equal(report.records[0].predictedPassed, undefined);
  for (const row of report.records) {
    assert.equal(row.error, undefined);
    assert.equal(row.draftText, "测试未取消。");
    assert.equal(row.elapsedMs, 1);
    assert.equal(row.human.passed, null);
    const saved = JSON.stringify(row.result);
    assert.doesNotMatch(saved, /"messages"/);
    assert.match(saved, /"totalUsage"/);
    assert.match(saved, /"boundaryReviews"/);
    assert.match(saved, /"regions"/);
  }
  assert.ok(report.summary.every((row) => row.labeled === 0));
  const labeled = applyHumanAnnotations(report.records, [{ caseId: example.id, variant: "guarded", draftText: "测试未取消。", passed: false, reviewer: "人工复核者", notes: "测试标签" }]);
  const summary = summarizeEvaluation(labeled).find((row) => row.variant === "guarded")!;
  assert.equal(summary.falseAccept, 1);
  assert.equal(summary.falseAcceptRate, 1);
  assert.throws(() => applyHumanAnnotations(report.records, [{ caseId: example.id, variant: "guarded", draftText: "别的草稿", passed: false, reviewer: "复核者", notes: "" }]), /未匹配/);
});

test("evaluation judge相对人工预设候选稿统计漏放和误杀，不生成稿件", async () => {
  const f = fixture();
  f.review.setResponses([verdict(false), verdict(true)]);
  const bad: EvaluationCase = { ...example, id: "bad", candidateDraft: "测试已取消。", expectedPassed: false };
  const report = await evaluateDataset([example, bad], { run: true, mode: "judge", variants: ["guarded"] }, { resolveOptions: () => f.options });
  assert.equal(f.polish.state.callCount, 0);
  assert.equal(f.review.state.callCount, 2);
  assert.deepEqual(report.records.map((row) => row.requestCounts), [{ polish: 0, review: 1, total: 1 }, { polish: 0, review: 1, total: 1 }]);
  assert.equal(report.summary[0].falseAccept, 1);
  assert.equal(report.summary[0].falseReject, 1);
  assert.equal(report.summary[0].labeled, 2);
  assert.equal(report.summary[0].falseRejectRate, 1);
  assert.equal(report.records[1].draftText, bad.candidateDraft);
});

test("evaluation judge与generate从自定义目录加载同一Skill并优先保留显式Skill", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-eval-skills-"));
  try {
    await mkdir(join(dir, "formal"));
    await mkdir(join(dir, "custom"));
    await writeFile(join(dir, "formal", "SKILL.md"), "---\nname: formal\n---\n磁盘重复规则");
    await writeFile(join(dir, "custom", "SKILL.md"), "---\nname: custom\n---\n自定义目录规则");
    const explicit = { name: "FORMAL", description: "显式风格", content: "显式优先规则" };
    const systems: string[] = [];
    const configs: unknown[] = [];
    for (const mode of ["judge", "generate"] as const) {
      const f = fixture();
      f.polish.setResponses([(context) => {
        const system = context.messages.find((m) => m.role === "system")?.content;
        assert.equal(typeof system, "string");
        systems.push(typeof system === "string" ? system : "");
        return fauxAssistantMessage([fauxText(example.candidateDraft!)]);
      }]);
      f.review.setResponses([(context) => {
        const system = context.messages.find((m) => m.role === "system")?.content;
        assert.equal(typeof system, "string");
        systems.push(typeof system === "string" ? system : "");
        return verdict(true);
      }]);
      const report = await evaluateDataset([example], { run: true, mode, variants: ["dual"], maxAttempts: 1 }, {
        resolveOptions: () => ({ ...f.options, skills: [explicit, { ...explicit, name: "formal", content: "显式重复规则" }], skillNames: [" formal ", "CUSTOM", "custom"], skillsDir: dir }),
      });
      assert.equal(report.records[0].error, undefined);
      configs.push(report.records[0].config.skills);
    }
    assert.equal(systems.length, 3);
    const injected = systems.map((system) => system.match(/<style_skills>[\s\S]*?<\/style_skills>/)?.[0]);
    assert.ok(injected[0]);
    assert.ok(injected.every((block) => block === injected[0]));
    assert.match(injected[0], /显式优先规则/);
    assert.match(injected[0], /自定义目录规则/);
    assert.doesNotMatch(injected[0], /磁盘重复规则|显式重复规则/);
    assert.equal((injected[0].match(/<skill /g) ?? []).length, 2);
    assert.deepEqual(configs[0], configs[1]);
    assert.deepEqual((configs[0] as { name: string }[]).map((skill) => skill.name), ["FORMAL", "custom"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("evaluation 两种mode的Skill解析失败均在模型请求前抛出", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-eval-invalid-skill-"));
  try {
    for (const mode of ["judge", "generate"] as const) {
      const f = fixture();
      await assert.rejects(evaluateDataset([example], { run: true, mode, variants: ["dual"] }, {
        resolveOptions: () => ({ ...f.options, skillNames: ["missing"], skillsDir: dir }),
      }), /未找到风格 Skill/);
      assert.equal(f.polish.state.callCount, 0);
      assert.equal(f.review.state.callCount, 0);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("evaluation judge已取消信号不发起模型请求", async () => {
  const f = fixture();
  f.review.setResponses([verdict(true)]);
  const controller = new AbortController();
  controller.abort();
  const report = await evaluateDataset([example], { run: true, mode: "judge", variants: ["dual"] }, {
    resolveOptions: () => ({ ...f.options, signal: controller.signal }),
  });
  assert.equal(f.polish.state.callCount, 0);
  assert.equal(f.review.state.callCount, 0);
  assert.equal(report.records[0].error?.name, "AbortError");
  assert.equal(report.records[0].requestCounts.total, 0);
});

test("evaluation boundary配置实际分块并保存边界评审", async () => {
  const f = fixture();
  f.polish.setResponses([fauxAssistantMessage([fauxText("甲负责接口。")]), fauxAssistantMessage([fauxText("乙负责日志。")])]);
  f.review.setResponses([verdict(true), verdict(true), verdict(true)]);
  const report = await evaluateDataset([{ ...example, originalText: "甲负责接口。\n\n乙负责日志。", chunkSize: 8 }], { run: true, variants: ["boundary"], maxAttempts: 1 }, { resolveOptions: () => f.options });
  assert.equal(report.records[0].error, undefined);
  assert.equal(f.polish.state.callCount, 2);
  assert.equal(f.review.state.callCount, 3);
  const saved = report.records[0].result as { boundaryReviews: unknown[]; regions: unknown[] };
  assert.equal(saved.boundaryReviews.length, 1);
  assert.equal(saved.regions.length, 2);
  assert.deepEqual(report.records[0].requestCounts, { polish: 2, review: 3, total: 5 });
  assert.equal(report.summary[0].unresolvedBoundaryReviews, 0);
  assert.deepEqual(report.summary[0].statusCounts, { passed: 1 });
  const historicalFailure = { ...report.records[0], result: { status: "passed", boundaryReviews: [{ review: { passed: false }, resolved: true }] } };
  assert.equal(summarizeEvaluation([historicalFailure])[0].unresolvedBoundaryReviews, 0);
});

test("evaluation 数据集术语样例四配置实际执行，缺少aliases提前失败", async () => {
  const dataset: unknown = JSON.parse(await readFile("evals/fidelity.json", "utf8"));
  validateDataset(dataset);
  const sample = dataset.find((row) => row.id === "term-03")!;
  const f = fixture();
  f.polish.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage([fauxText(sample.candidateDraft!)])));
  f.review.setResponses(Array.from({ length: 3 }, () => verdict(true)));
  const report = await evaluateDataset([sample], { run: true, maxAttempts: 1 }, { resolveOptions: () => f.options });
  assert.equal(report.records.length, 4);
  assert.ok(report.records.every((row) => !row.error));
  assert.equal(f.polish.state.callCount, 4);
  assert.equal(f.review.state.callCount, 3);
  assert.throws(() => validateDataset([{ ...sample, glossary: [{ term: "Agent" }] }]), /glossary/);
});

test("evaluation 保存单例异常并继续后续样例", async () => {
  const f = fixture();
  let calls = 0;
  const report = await evaluateDataset([example, { ...example, id: "next" }], { run: true, variants: ["single"] }, {
    resolveOptions: () => f.options,
    polish: async (text, options) => {
      if (++calls === 1) throw new Error("fixture failure");
      f.polish.setResponses([fauxAssistantMessage([fauxText(text)])]);
      const { polishText } = await import("./workflow.js");
      return polishText(text, options);
    },
  });
  assert.equal(report.records[0].error?.message, "fixture failure");
  assert.equal(report.records[1].error, undefined);
  assert.equal(report.summary[0].errors, 1);
});

test("evaluation CLI显式执行faux并离线合并人工标注，不重新解析模型", async () => {
  const f = fixture();
  f.polish.setResponses([fauxAssistantMessage([fauxText("测试未取消。")])]);
  const dir = await mkdtemp(join(tmpdir(), "pi-eval-label-"));
  try {
    const dataset = join(dir, "dataset.json"), output = join(dir, "run.json"), labels = join(dir, "labels.json"), final = join(dir, "final.json");
    await writeFile(dataset, JSON.stringify([example]));
    assert.equal(await runEvaluationCli(["--run", "--dataset", dataset, "--variants", "single", "--output", output], { resolveOptions: () => f.options }), 0);
    await writeFile(labels, JSON.stringify([{ caseId: example.id, variant: "single", draftText: "测试未取消。", passed: true, reviewer: "复核者", notes: "保留否定" }]));
    assert.equal(await runEvaluationCli(["--summarize", output, "--annotations", labels, "--output", final], { resolveOptions() { throw new Error("离线统计不解析模型"); } }), 0);
    const report = JSON.parse(await readFile(final, "utf8"));
    assert.equal(report.summary[0].humanPassRate, 1);
    assert.equal(report.summary[0].labeled, 0);
    assert.equal(report.records[0].human.reviewer, "复核者");
    assert.equal(f.polish.state.callCount, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("evaluation CLI输出路径禁止覆盖数据集、标注和原报告", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-eval-path-"));
  const deps = { resolveOptions() { throw new Error("路径错误不得解析模型"); } };
  try {
    const dataset = join(dir, "dataset.json"), labels = join(dir, "labels.json"), report = join(dir, "report.json");
    const original = JSON.stringify([example]);
    await writeFile(dataset, original);
    await writeFile(labels, "[]");
    await writeFile(report, "{}");
    await assert.rejects(runEvaluationCli(["--run", "--dataset", dataset, "--output", join(dir, "sub", "..", "dataset.json")], deps), /不得覆盖/);
    await assert.rejects(runEvaluationCli(["--dataset", dataset, "--annotations", labels, "--output", labels], deps), /不得覆盖/);
    await assert.rejects(runEvaluationCli(["--summarize", report, "--output", report], deps), /不得覆盖/);
    assert.equal(await readFile(dataset, "utf8"), original);
    assert.equal(await readFile(labels, "utf8"), "[]");
    assert.equal(await readFile(report, "utf8"), "{}");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("evaluation CLI默认离线写JSON，参数严格解析", async () => {
  assert.equal(parseEvaluationArgs([]).run, false);
  assert.throws(() => parseEvaluationArgs(["--run", "--validate-only"]), /互斥/);
  assert.throws(() => parseEvaluationArgs(["--typo", "1"]), /未知/);
  assert.throws(() => parseEvaluationArgs(["--limit", "0"]), /整数/);
  const dir = await mkdtemp(join(tmpdir(), "pi-eval-"));
  try {
    const output = join(dir, "report.json");
    assert.equal(await runEvaluationCli(["--output", output, "--limit", "2"], { resolveOptions() { throw new Error("离线不解析模型"); } }), 0);
    const report = JSON.parse(await readFile(output, "utf8"));
    assert.equal(report.execution, "validate-only");
    assert.equal(report.cases, 2);
    assert.equal(report.dataset.totalCases, 40);
    assert.match(report.dataset.sha256, /^[a-f0-9]{64}$/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
