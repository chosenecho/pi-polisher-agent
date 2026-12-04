import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type Models,
} from "@earendil-works/pi-ai";
import { wrapModelsWithRetry } from "./retry.js";
import {
  buildVideoMarkdownRelPath,
  parseSourceFileName,
  parseVideoMarkdown,
  renderVideoMarkdown,
  sha256Text,
  WorkspaceStore,
} from "./store.js";

function makeAssistant(
  text: string,
  stopReason: AssistantMessage["stopReason"] = "stop",
  errorMessage?: string,
): AssistantMessage {
  return {
    role: "assistant",
    content: text ? [{ type: "text", text }] : [],
    api: "openai-completions",
    provider: "custom-openai",
    model: "test-model",
    usage: {
      input: 10,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    errorMessage,
    timestamp: Date.now(),
  };
}

test("video markdown helpers parse multi-part filenames and roundtrip single/multi-part docs", () => {
  const parsed = parseSourceFileName(
    "2021-04-21 - 【经典译读】康德《纯粹理性批判》（连载中） p01 A版序 [BV1aU4y1b7mX_p1].txt",
  );
  assert.equal(parsed.publishDate, "2021-04-21");
  assert.equal(parsed.videoId, "BV1aU4y1b7mX");
  assert.equal(parsed.partIndex, 1);
  assert.equal(parsed.videoTitle, "【经典译读】康德《纯粹理性批判》（连载中）");
  assert.equal(parsed.partTitle, "A版序");

  const singleMd = renderVideoMarkdown("单P测试视频", [{ partIndex: 1, body: "第一段。\n\n第二段。" }]);
  assert.equal(singleMd, "# 单P测试视频\n\n第一段。\n\n第二段。\n");
  assert.equal(parseVideoMarkdown(singleMd).parts[0].body, "第一段。\n\n第二段。");

  const multiMd = renderVideoMarkdown("康德《纯粹理性批判》", [
    { partIndex: 2, partTitle: "B版序", body: "第二分P正文。" },
    { partIndex: 1, partTitle: "A版序", body: "第一分P正文。" },
  ]);
  assert.equal(
    multiMd,
    "# 康德《纯粹理性批判》\n\n## P01 A版序\n\n第一分P正文。\n\n## P02 B版序\n\n第二分P正文。\n",
  );
  assert.deepEqual(
    parseVideoMarkdown(multiMd).parts.map((p) => ({ partIndex: p.partIndex, partTitle: p.partTitle, body: p.body })),
    [
      { partIndex: 1, partTitle: "A版序", body: "第一分P正文。" },
      { partIndex: 2, partTitle: "B版序", body: "第二分P正文。" },
    ],
  );

  assert.equal(
    buildVideoMarkdownRelPath("bili_23191782", "BV1test", 'A:B/C*?"<>|...', "2026-01-05"),
    "output/bili_23191782/2026-01-05 - A B C [BV1test].md",
  );
});

test("WorkspaceStore tracks video and multi-part statuses cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-polisher-store-"));
  try {
    const store = new WorkspaceStore(join(dir, ".data", "state.db"));
    store.upsertVideoMetadata({
      sourceGroup: "bili_23191782",
      videoId: "BV1multi",
      publishDate: "2026-01-05",
      title: "多P课程",
    });
    store.upsertPart({
      sourceGroup: "bili_23191782",
      videoId: "BV1multi",
      partIndex: 1,
      sourceVideoId: "BV1multi_p1",
      partTitle: "第一节",
      sourceFile: "p1.txt",
      sourceSha256: sha256Text("raw1"),
      inputChars: 100,
      status: "completed",
      modelId: "m1",
      outputChars: 90,
      outputSha256: sha256Text("out1"),
    });
    store.upsertPart({
      sourceGroup: "bili_23191782",
      videoId: "BV1multi",
      partIndex: 2,
      sourceVideoId: "BV1multi_p2",
      partTitle: "第二节",
      sourceFile: "p2.txt",
      sourceSha256: sha256Text("raw2"),
      inputChars: 120,
      status: "failed",
      modelId: "m1",
      error: "boom",
    });

    const partial = store.recomputeVideo("bili_23191782", "BV1multi", {
      outputPath: "output/bili_23191782/2026-01-05 - 多P课程 [BV1multi].md",
      outputChars: 90,
      outputSha256: sha256Text("md"),
    });
    assert.equal(partial.status, "partial");
    assert.equal(partial.partCount, 2);

    store.upsertPart({
      sourceGroup: "bili_23191782",
      videoId: "BV1multi",
      partIndex: 2,
      sourceVideoId: "BV1multi_p2",
      partTitle: "第二节",
      sourceFile: "p2.txt",
      sourceSha256: sha256Text("raw2"),
      inputChars: 120,
      status: "completed",
      modelId: "m2",
      outputChars: 110,
      outputSha256: sha256Text("out2"),
    });
    const done = store.recomputeVideo("bili_23191782", "BV1multi", {
      outputPath: "output/bili_23191782/2026-01-05 - 多P课程 [BV1multi].md",
      outputChars: 200,
      outputSha256: sha256Text("md2"),
    });
    assert.equal(done.status, "completed");
    assert.equal(done.modelId, "m1,m2");
    assert.equal(store.getSummary().completedVideos, 1);
    assert.equal(store.getSummary().completedParts, 2);
    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("wrapModelsWithRetry retries empty stops, Chinese refusals, and transient errors", async () => {
  const responses: AssistantMessage[] = [
    makeAssistant("", "stop"),
    makeAssistant("你好，这个问题我无法回答，很遗憾不能帮助你。", "stop"),
    makeAssistant("", "error", "502 Bad Gateway"),
    makeAssistant("最终正常润色输出。", "stop"),
  ];
  let idx = 0;

  const baseModels = {
    streamSimple: () => {
      const msg = responses[idx++];
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        if (msg.stopReason === "error") stream.push({ type: "error", reason: "error", error: msg });
        else stream.push({ type: "done", reason: "stop", message: msg });
        stream.end(msg);
      });
      return stream;
    },
  } as unknown as Models;

  const stats = { retries: 0, totalCalls: 0 };
  const wrapped = wrapModelsWithRetry(baseModels, { maxRetries: 5, stats, delayMs: () => 0 });
  const dummyModel = {
    id: "test-model",
    name: "test-model",
    api: "openai-completions",
    provider: "custom-openai",
    baseUrl: "http://127.0.0.1:1234/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
  } as Model<Api>;

  const final = await (await wrapped.streamSimple(dummyModel, { messages: [] })).result();
  assert.equal(final.stopReason, "stop");
  assert.equal(final.content[0]?.type === "text" ? final.content[0].text : "", "最终正常润色输出。");
  assert.equal(stats.retries, 3);
  assert.equal(stats.totalCalls, 4);
});
