import "./cli.test.js";
import "./evaluation.test.js";
import "./limiter.test.js";
import assert from "node:assert/strict";
import test from "node:test";
import {
  contentText,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  getCurrentSystemPrompt,
} from "@earendil-works/pi-ai";
import { extractTailContext, splitTranscriptIntoChunks } from "./chunker.js";
import { parseGlossaryText } from "./glossary.js";
import { runFidelityChecks } from "./guardrails.js";
import { POLISHER_SYSTEM_PROMPT } from "./prompts.js";
import { parseReviewFromText, SUBMIT_REVIEW_TOOL_NAME } from "./reviewer.js";
import { polishText, TruncatedOutputError, type PolishLoopEvent } from "./workflow.js";

test("polishText single-pass streams text without review and injects skills + glossary", async () => {
  const faux = fauxProvider({ provider: "faux-polisher" });
  const models = createModels();
  models.setProvider(faux.provider);

  let systemPrompt = "";
  faux.setResponses([
    (ctx) => {
      systemPrompt = getCurrentSystemPrompt(ctx.messages) ?? "";
      return fauxAssistantMessage([fauxText("百炼平台接口超时问题已定位。")]);
    },
  ]);

  const deltas: string[] = [];
  const glossary = parseGlossaryText("白莲 -> 百炼 | 阿里云大模型平台");
  const result = await polishText("嗯那个白莲平台接口超时问题已经定位了。", {
    models,
    model: faux.getModel(),
    skillNames: ["formal"],
    glossary,
    review: false,
    onTextDelta: (d) => deltas.push(d),
  });

  assert.ok(systemPrompt.startsWith(POLISHER_SYSTEM_PROMPT));
  assert.match(systemPrompt, /<glossary>/);
  assert.match(systemPrompt, /<skill name="formal"/);
  assert.equal(result.status, "unreviewed");
  assert.equal(result.polishedText, "百炼平台接口超时问题已定位。");
  assert.equal(deltas.join(""), result.polishedText);
  assert.equal(faux.state.callCount, 1);
});

test("polishText dual-agent review loop retries on rejection and passes on revision", async () => {
  const polisher = fauxProvider({ provider: "faux-p" });
  const reviewer = fauxProvider({ provider: "faux-r" });
  const models = createModels();
  models.setProvider(polisher.provider);
  models.setProvider(reviewer.provider);

  polisher.setResponses([
    () => fauxAssistantMessage([fauxText("延迟降低了很多。")]),
    () => fauxAssistantMessage([fauxText("延迟降低了 30%。")]),
  ]);
  reviewer.setResponses([
    () =>
      fauxAssistantMessage([
        fauxToolCall(SUBMIT_REVIEW_TOOL_NAME, {
          passed: false,
          summary: "遗漏关键数值 30%",
          issues: ["原文中的 30% 未保留"],
          suggestions: ["补回 30%"],
        }),
      ]),
    () =>
      fauxAssistantMessage([
        fauxToolCall(SUBMIT_REVIEW_TOOL_NAME, {
          passed: true,
          summary: "语义与数值均已保真",
        }),
      ]),
  ]);

  const events: string[] = [];
  const result = await polishText("嗯，其实延迟降低了 30%。", {
    models,
    model: polisher.getModel(),
    reviewModels: models,
    reviewModel: reviewer.getModel(),
    maxAttempts: 3,
    onLoopEvent: (ev: PolishLoopEvent) => events.push(ev.type),
  });

  assert.equal(result.status, "passed");
  assert.equal(result.attempts, 2);
  assert.equal(result.polishedText, "延迟降低了 30%。");
  assert.ok(result.rounds[0].fidelityChecks?.missingNumbers.includes("30%"));
  assert.ok(events.includes("retry_scheduled"));
});

test("chunking splits long transcripts and passes sliding previous_context between chunks", async () => {
  const chunks = splitTranscriptIntoChunks("第一段内容比较长。\n\n第二段内容也很长。", { maxChunkChars: 12 });
  assert.equal(chunks.length, 2);
  assert.ok(extractTailContext("前文第一句。前文第二句。", 12).includes("前文第二句"));

  const polisher = fauxProvider({ provider: "faux-chunk" });
  const models = createModels();
  models.setProvider(polisher.provider);

  const userPrompts: string[] = [];
  polisher.setResponses([
    (ctx) => {
      userPrompts.push(contentText(ctx.messages.find((m) => m.role === "user")!.content));
      return fauxAssistantMessage([fauxText("第一段润色结果。")]);
    },
    (ctx) => {
      userPrompts.push(contentText(ctx.messages.find((m) => m.role === "user")!.content));
      return fauxAssistantMessage([fauxText("第二段润色结果。")]);
    },
  ]);

  const result = await polishText("第一段内容比较长。\n\n第二段内容也很长。", {
    models,
    model: polisher.getModel(),
    chunkSize: 12,
    review: false,
  });

  assert.equal(result.chunks.length, 2);
  assert.equal(result.polishedText, "第一段润色结果。\n\n第二段润色结果。");
  assert.match(userPrompts[1], /<previous_context>/);
});

test("guardrails detect missing numbers, missing terms, chatty preamble, and unfixed glossary aliases", () => {
  const report = runFidelityChecks(
    "我们在 Qwen3 上把延迟降到了 120ms，白莲平台稳定运行。",
    "好的，以下是润色后的文本：我们把延迟降到了很低，白莲平台稳定运行。",
    { glossary: [{ term: "百炼", aliases: ["白莲"] }] },
  );
  const codes = report.alerts.map((a) => a.code);
  assert.ok(codes.includes("missing_numbers"));
  assert.ok(codes.includes("missing_terms"));
  assert.ok(codes.includes("chatty_preamble"));
  assert.ok(codes.includes("unfixed_glossary_alias"));
});

test("reviewer JSON fallback parses fenced JSON and truncated polish throws TruncatedOutputError", async () => {
  const parsed = parseReviewFromText('```json\n{"passed": false, "summary": "漏字"}\n```');
  assert.equal(parsed.passed, false);
  assert.deepEqual(parsed.issues, ["漏字"]);

  const faux = fauxProvider({ provider: "faux-trunc" });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([
    () => fauxAssistantMessage([fauxText("半截文本")], { stopReason: "length" }),
  ]);

  await assert.rejects(
    polishText("测试截断", { models, model: faux.getModel(), review: false }),
    TruncatedOutputError,
  );
});
