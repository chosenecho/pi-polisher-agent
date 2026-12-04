import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  contentText,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { extractTailContext, splitTranscriptIntoChunks } from "./chunker.js";
import { runCli } from "./index.js";
import { parseReviewFromText, SUBMIT_REVIEW_TOOL_NAME } from "./reviewer.js";
import { polishText, stitchContinuation, type PolishLoopEvent } from "./workflow.js";

test("dual-agent loop retries on rejection and passes on revision", async () => {
  const faux = fauxProvider({ provider: "faux" });
  const models = createModels();
  models.setProvider(faux.provider);

  const prompts: string[] = [];
  const reviewPrompts: string[] = [];
  faux.setResponses([
    // Round 1 polish
    (ctx) => {
      prompts.push(contentText(ctx.messages.at(-1)!.content));
      return fauxAssistantMessage([fauxText("我们已经取消测试了。")]);
    },
    // Round 1 review -> reject
    (ctx) => {
      reviewPrompts.push(contentText(ctx.messages.at(-1)!.content));
      return fauxAssistantMessage([
        fauxToolCall(SUBMIT_REVIEW_TOOL_NAME, {
          passed: false,
          summary: "否定逻辑被反转",
          issues: ["原文为“没有取消测试”，润色稿写成了“已经取消测试”"],
          suggestions: ["改回“我们没有取消测试，只是今天暂停运行。”"],
        }),
      ]);
    },
    // Round 2 polish (revision)
    (ctx) => {
      prompts.push(contentText(ctx.messages.at(-1)!.content));
      return fauxAssistantMessage([fauxText("我们没有取消测试，只是今天暂不运行。")]);
    },
    // Round 2 review -> pass
    (ctx) => {
      reviewPrompts.push(contentText(ctx.messages.at(-1)!.content));
      return fauxAssistantMessage([
        fauxToolCall(SUBMIT_REVIEW_TOOL_NAME, {
          passed: true,
          summary: "语义准确，书面化自然",
          issues: [],
          suggestions: [],
        }),
      ]);
    },
  ]);

  const events: PolishLoopEvent["type"][] = [];
  const result = await polishText("嗯我们没有取消测试，只是今天先不跑。", {
    models,
    model: faux.getModel(),
    maxAttempts: 3,
    onLoopEvent: (event) => events.push(event.type),
  });

  assert.equal(result.passed, true);
  assert.equal(result.attempts, 2);
  assert.equal(result.polishedText, "我们没有取消测试，只是今天暂不运行。");
  assert.match(prompts[1], /否定逻辑被反转/);
  assert.doesNotMatch(reviewPrompts[0], /<previous_review>/);
  assert.match(reviewPrompts[1], /<previous_review>[\s\S]*否定逻辑被反转/);
  assert.deepEqual(events, [
    "polish_start",
    "review_start",
    "review_complete",
    "retry_scheduled",
    "polish_start",
    "review_start",
    "review_complete",
  ]);
});

test("chunking passes polished previous_context on pass and falls back to original on fail", async () => {
  const raw = "第一段口语原文，甲组负责前期调研。\n\n第二段口语原文，他们下周提交报告。\n\n第三段口语原文，结论待评审。";
  const chunks = splitTranscriptIntoChunks(raw, { maxChunkChars: 24 });
  assert.equal(chunks.length, 3);

  const faux = fauxProvider({ provider: "faux" });
  const models = createModels();
  models.setProvider(faux.provider);

  const polishPrompts: string[] = [];
  faux.setResponses([
    // Chunk 1 polish + pass
    (ctx) => {
      polishPrompts.push(contentText(ctx.messages.at(-1)!.content));
      return fauxAssistantMessage([fauxText("第一段润色定稿：甲组负责前期调研。")]);
    },
    () => fauxAssistantMessage([fauxToolCall(SUBMIT_REVIEW_TOOL_NAME, { passed: true, summary: "通过" })]),
    // Chunk 2 polish + fail (maxAttempts = 1)
    (ctx) => {
      polishPrompts.push(contentText(ctx.messages.at(-1)!.content));
      return fauxAssistantMessage([fauxText("第二段错误润色：乙组下周提交报告。")]);
    },
    () => fauxAssistantMessage([fauxToolCall(SUBMIT_REVIEW_TOOL_NAME, { passed: false, summary: "主体错误" })]),
    // Chunk 3 polish + pass
    (ctx) => {
      polishPrompts.push(contentText(ctx.messages.at(-1)!.content));
      return fauxAssistantMessage([fauxText("第三段润色定稿：结论待评审。")]);
    },
    () => fauxAssistantMessage([fauxToolCall(SUBMIT_REVIEW_TOOL_NAME, { passed: true, summary: "通过" })]),
  ]);

  const result = await polishText(raw, {
    models,
    model: faux.getModel(),
    chunkSize: 24,
    maxAttempts: 1,
  });

  assert.equal(result.passed, false);
  assert.equal(result.chunks.length, 3);
  assert.ok(polishPrompts[1].includes(extractTailContext("第一段润色定稿：甲组负责前期调研。")));
  assert.ok(polishPrompts[2].includes(extractTailContext(chunks[1].text)));
  assert.ok(!polishPrompts[2].includes("第二段错误润色"));
});

test("reviewer JSON fallback works and truncated polish output throws", async () => {
  const parsed = parseReviewFromText('```json\n{"passed": false, "summary": "漏掉数字"}\n```');
  assert.equal(parsed.passed, false);
  assert.deepEqual(parsed.issues, ["漏掉数字"]);

  const faux = fauxProvider({ provider: "faux" });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([
    () => fauxAssistantMessage([fauxText("被截断的正文")], { stopReason: "length" }),
  ]);

  await assert.rejects(
    () => polishText("一段待润色文本", { models, model: faux.getModel(), maxContinuations: 0 }),
    /截断/,
  );

  const aborted = new AbortController();
  aborted.abort("user cancel");
  await assert.rejects(
    () => polishText("一段待润色文本", { models, model: faux.getModel(), signal: aborted.signal }),
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );
});

test("length truncation continues seamlessly for both polisher and reviewer", async () => {
  assert.equal(stitchContinuation("前半句已经写到这里，", "已经写到这里，后半句继续写完。"), "前半句已经写到这里，后半句继续写完。");

  const faux = fauxProvider({ provider: "faux" });
  const models = createModels();
  models.setProvider(faux.provider);

  const reviewDrafts: string[] = [];
  faux.setResponses([
    // Turn 1: thinking burned token budget -> empty text + length
    () => fauxAssistantMessage([], { stopReason: "length" }),
    // Turn 2: partial text + length
    () => fauxAssistantMessage([fauxText("第一部分已经写到这里，")], { stopReason: "length" }),
    // Turn 3: continuation with slight overlap -> stop
    () => fauxAssistantMessage([fauxText("已经写到这里，第二部分顺利收尾。")], { stopReason: "stop" }),
    // Review turn 1: truncated before tool call -> length
    (ctx) => {
      reviewDrafts.push(contentText(ctx.messages.at(-1)!.content));
      return fauxAssistantMessage([], { stopReason: "length" });
    },
    // Review turn 2: prose without tool call or JSON -> auto-nudge
    () => fauxAssistantMessage([fauxText("我已完成审校，结论是通过。")], { stopReason: "stop" }),
    // Review turn 3: submits review
    () =>
      fauxAssistantMessage([
        fauxToolCall(SUBMIT_REVIEW_TOOL_NAME, {
          passed: true,
          summary: "续写拼接完整，语义保真",
        }),
      ]),
  ]);

  const events: PolishLoopEvent["type"][] = [];
  const result = await polishText("一段很长的原始文本。", {
    models,
    model: faux.getModel(),
    maxAttempts: 2,
    maxContinuations: 3,
    onLoopEvent: (event) => events.push(event.type),
  });

  assert.equal(result.passed, true);
  assert.equal(result.attempts, 1);
  assert.equal(result.polishedText, "第一部分已经写到这里，第二部分顺利收尾。");
  assert.match(reviewDrafts[0], /第一部分已经写到这里，第二部分顺利收尾。/);
  assert.deepEqual(events, [
    "polish_start",
    "continue_scheduled",
    "continue_scheduled",
    "review_start",
    "review_complete",
  ]);
});

test("CLI reads --file and writes --output", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-polisher-cli-"));
  try {
    const inFile = join(dir, "raw.txt");
    const outFile = join(dir, "polished.txt");
    await writeFile(inFile, "嗯这个接口延迟降了一半。", "utf-8");

    const faux = fauxProvider({ provider: "faux" });
    const models = createModels();
    models.setProvider(faux.provider);

    const code = await runCli(["--file", inFile, "--output", outFile], {
      resolveModelConfig: async () => ({ models, model: faux.getModel(), thinkingLevel: "off" }),
      polishText: async () => ({
        polishedText: "该接口延迟降低了一半。",
        passed: true,
        attempts: 1,
        chunks: [],
      }),
    });

    assert.equal(code, 0);
    assert.equal((await readFile(outFile, "utf-8")).trim(), "该接口延迟降低了一半。");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
