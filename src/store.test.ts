import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type Models,
} from "@earendil-works/pi-ai";
import {
  buildVideoMarkdownRelPath,
  parseSourceFileName,
  parseSourceVideoId,
  parseVideoMarkdown,
  renderVideoMarkdown,
  sha256Text,
} from "./markdown.js";
import { createRetryStats, wrapModelsWithRetry } from "./retry.js";
import { migrateLegacyWorkspace, WorkspaceStore } from "./store.js";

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

test("markdown utilities parse multi-part video IDs and roundtrip single/multi-part markdown", () => {
  const multiId = parseSourceVideoId("BV1aU4y1b7mX_p12");
  assert.equal(multiId.videoId, "BV1aU4y1b7mX");
  assert.equal(multiId.partIndex, 12);
  assert.equal(multiId.isMultiPartId, true);

  const parsedFile = parseSourceFileName(
    "2021-04-21 - 【经典译读】康德《纯粹理性批判》（连载中） p01 A版序 [BV1aU4y1b7mX_p1].txt",
  );
  assert.equal(parsedFile.publishDate, "2021-04-21");
  assert.equal(parsedFile.videoId, "BV1aU4y1b7mX");
  assert.equal(parsedFile.partIndex, 1);
  assert.equal(parsedFile.videoTitle, "【经典译读】康德《纯粹理性批判》（连载中）");
  assert.equal(parsedFile.partTitle, "A版序");

  const singleMd = renderVideoMarkdown("单P测试视频", [{ partIndex: 1, body: "这是第一段。\n\n这是第二段。" }]);
  assert.equal(singleMd, "# 单P测试视频\n\n这是第一段。\n\n这是第二段。\n");
  const singleBack = parseVideoMarkdown(singleMd);
  assert.equal(singleBack.title, "单P测试视频");
  assert.equal(singleBack.parts.length, 1);
  assert.equal(singleBack.parts[0].body, "这是第一段。\n\n这是第二段。");

  const multiMd = renderVideoMarkdown("康德《纯粹理性批判》", [
    { partIndex: 2, partTitle: "B版序", body: "第二分P正文。" },
    { partIndex: 1, partTitle: "A版序", body: "第一分P正文。" },
  ]);
  assert.match(multiMd, /^# 康德《纯粹理性批判》\n\n## P01 A版序\n\n第一分P正文。\n\n## P02 B版序\n\n第二分P正文。\n$/);
  const multiBack = parseVideoMarkdown(multiMd);
  assert.equal(multiBack.title, "康德《纯粹理性批判》");
  assert.deepEqual(
    multiBack.parts.map((p) => ({ partIndex: p.partIndex, partTitle: p.partTitle, body: p.body })),
    [
      { partIndex: 1, partTitle: "A版序", body: "第一分P正文。" },
      { partIndex: 2, partTitle: "B版序", body: "第二分P正文。" },
    ],
  );

  const relPath = buildVideoMarkdownRelPath("bili_23191782", "BV1test", 'A:B/C*?"<>|...', "2026-01-05");
  assert.equal(relPath, "output/bili_23191782/2026-01-05 - A B C [BV1test].md");
});

test("WorkspaceStore tracks video and part statuses cleanly", async () => {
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
      partTitle: "第一讲",
      sourceFile: "2026-01-05 - 多P课程 p01 第一讲 [BV1multi_p1].txt",
      sourceSha256: "sha1",
      inputChars: 100,
      status: "completed",
      modelId: "deepseek/deepseek-flash",
      outputChars: 90,
      outputSha256: "osha1",
    });
    store.upsertPart({
      sourceGroup: "bili_23191782",
      videoId: "BV1multi",
      partIndex: 2,
      sourceVideoId: "BV1multi_p2",
      partTitle: "第二讲",
      sourceFile: "2026-01-05 - 多P课程 p02 第二讲 [BV1multi_p2].txt",
      sourceSha256: "sha2",
      inputChars: 120,
      status: "failed",
      error: "timeout",
    });

    const partial = store.recomputeVideo("bili_23191782", "BV1multi");
    assert.equal(partial.status, "partial");
    assert.equal(partial.partCount, 2);
    assert.equal(partial.inputChars, 220);

    store.upsertPart({
      sourceGroup: "bili_23191782",
      videoId: "BV1multi",
      partIndex: 2,
      sourceVideoId: "BV1multi_p2",
      partTitle: "第二讲",
      sourceFile: "2026-01-05 - 多P课程 p02 第二讲 [BV1multi_p2].txt",
      sourceSha256: "sha2",
      inputChars: 120,
      status: "completed",
      modelId: "deepseek/deepseek-flash",
      outputChars: 110,
      outputSha256: "osha2",
    });

    const done = store.recomputeVideo("bili_23191782", "BV1multi", {
      outputPath: "output/bili_23191782/2026-01-05 - 多P课程 [BV1multi].md",
      outputChars: 215,
      outputSha256: "fullsha",
    });
    assert.equal(done.status, "completed");
    assert.equal(done.outputChars, 215);

    const summary = store.getSummary();
    assert.equal(summary.totalVideos, 1);
    assert.equal(summary.completedVideos, 1);
    assert.equal(summary.totalParts, 2);
    assert.equal(summary.completedParts, 2);
    store.close(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("migrateLegacyWorkspace consolidates multi-part legacy state.db losslessly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-polisher-migrate-"));
  try {
    const legacyRoot = join(dir, "legacy");
    const targetRoot = join(dir, "target");
    const catalogDir = join(dir, "catalog");
    await mkdir(join(legacyRoot, ".data"), { recursive: true });
    await mkdir(join(legacyRoot, "output", "asr-polish", "bili_23191782"), { recursive: true });
    await mkdir(catalogDir, { recursive: true });

    await writeFile(
      join(catalogDir, "videos_bili_23191782.csv"),
      'video_id,upload_date,title\nBV1multi,2021-04-21,"完整视频标题，带逗号"\nBV1single,2021-05-01,单P标题\n',
      "utf-8",
    );

    const p1Text = "这是第一分P的润色正文。\n\n包含两段内容。";
    const p2Text = "这是第二分P的润色正文。";
    const singleText = "这是单P视频的完整正文。";

    await writeFile(join(legacyRoot, "output/asr-polish/bili_23191782/p1.txt"), p1Text, "utf-8");
    await writeFile(join(legacyRoot, "output/asr-polish/bili_23191782/p2.txt"), p2Text, "utf-8");
    await writeFile(join(legacyRoot, "output/asr-polish/bili_23191782/single.txt"), singleText, "utf-8");

    const legacyDbPath = join(legacyRoot, ".data", "state.db");
    const legacyDb = new DatabaseSync(legacyDbPath);
    legacyDb.exec(`
      CREATE TABLE jobs (
        id TEXT PRIMARY KEY,
        model_id TEXT,
        chunk_size INTEGER,
        total_chunks INTEGER,
        completed_chunks INTEGER
      );
      CREATE TABLE documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_group TEXT,
        file_name TEXT,
        video_id TEXT,
        publish_date TEXT,
        title TEXT,
        char_count INTEGER,
        sha256 TEXT,
        status TEXT,
        job_id TEXT,
        output_path TEXT,
        updated_at TEXT
      );
    `);
    legacyDb.prepare("INSERT INTO jobs VALUES (?, ?, ?, ?, ?)").run("j1", "auto/deepseek-v4.1-flash", 2000, 2, 2);
    legacyDb.prepare("INSERT INTO jobs VALUES (?, ?, ?, ?, ?)").run("j2", "deepseek/deepseek-flash", 2000, 3, 3);
    legacyDb.prepare("INSERT INTO jobs VALUES (?, ?, ?, ?, ?)").run("j3", "auto/deepseek-v4.1-flash", 2000, 1, 1);

    const insDoc = legacyDb.prepare(
      "INSERT INTO documents (source_group, file_name, video_id, publish_date, title, char_count, sha256, status, job_id, output_path, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    insDoc.run(
      "bili_23191782",
      "2021-04-21 - 完整视频标题 p01 第一节 [BV1multi_p1].txt",
      "BV1multi_p1",
      "2021-04-21",
      "完整视频标题 p01 第一节",
      200,
      "srcsha1",
      "completed",
      "j1",
      "output/asr-polish/bili_23191782/p1.txt",
      "2026-12-03T10:00:00Z",
    );
    insDoc.run(
      "bili_23191782",
      "2021-04-21 - 完整视频标题 p02 第二节 [BV1multi_p2].txt",
      "BV1multi_p2",
      "2021-04-21",
      "完整视频标题 p02 第二节",
      250,
      "srcsha2",
      "completed",
      "j2",
      "output/asr-polish/bili_23191782/p2.txt",
      "2026-12-04T03:00:00Z",
    );
    insDoc.run(
      "bili_23191782",
      "2021-05-01 - 单P标题 [BV1single].txt",
      "BV1single",
      "2021-05-01",
      "单P标题",
      150,
      "srcsha3",
      "completed",
      "j3",
      "output/asr-polish/bili_23191782/single.txt",
      "2026-12-03T11:00:00Z",
    );
    legacyDb.close();

    const targetDbPath = join(targetRoot, ".data", "state.db");
    const report = await migrateLegacyWorkspace({
      legacyDbPath,
      legacyOutputRoot: legacyRoot,
      targetDbPath,
      targetRoot,
      catalogDir,
    });

    assert.equal(report.videos, 2);
    assert.equal(report.multiPartVideos, 1);
    assert.equal(report.parts, 3);
    assert.equal(report.completedVideos, 2);
    assert.equal(report.verifiedParts, 3);

    const store = new WorkspaceStore(targetDbPath);
    const multiVideo = store.getVideo("bili_23191782", "BV1multi");
    assert.ok(multiVideo);
    assert.equal(multiVideo.title, "完整视频标题，带逗号");
    assert.equal(multiVideo.partCount, 2);
    assert.equal(multiVideo.modelId, "auto/deepseek-v4.1-flash,deepseek/deepseek-flash");
    assert.ok(multiVideo.outputPath);

    const mdContent = await readFile(join(targetRoot, multiVideo.outputPath), "utf-8");
    const parsed = parseVideoMarkdown(mdContent);
    assert.equal(parsed.title, "完整视频标题，带逗号");
    assert.equal(parsed.parts.length, 2);
    assert.equal(sha256Text(parsed.parts[0].body), sha256Text(p1Text));
    assert.equal(sha256Text(parsed.parts[1].body), sha256Text(p2Text));
    assert.equal(parsed.parts[0].partTitle, "第一节");
    assert.equal(parsed.parts[1].partTitle, "第二节");
    store.close(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("wrapModelsWithRetry retries empty stops, Chinese refusal templates, and transient errors", async () => {
  const responses: AssistantMessage[] = [
    makeAssistant("", "stop"),
    makeAssistant("你好，这个问题我无法回答，很遗憾不能帮助你。", "stop"),
    makeAssistant("", "error", "502 Bad Gateway"),
    makeAssistant("最终正常润色输出。", "stop"),
  ];
  let callIndex = 0;

  const baseModels = {
    streamSimple: () => {
      const msg = responses[callIndex++];
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        if (msg.stopReason === "error") {
          stream.push({ type: "error", reason: "error", error: msg });
        } else {
          stream.push({ type: "done", reason: "stop", message: msg });
        }
        stream.end(msg);
      });
      return stream;
    },
  } as unknown as Models;

  const stats = createRetryStats();
  const wrapped = wrapModelsWithRetry(baseModels, {
    maxRetries: 5,
    stats,
    delayMs: () => 0,
  });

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

  const stream = await wrapped.streamSimple(dummyModel, { messages: [] });
  const final = await stream.result();
  assert.equal(final.stopReason, "stop");
  assert.equal(final.content[0]?.type === "text" ? final.content[0].text : "", "最终正常润色输出。");
  assert.equal(stats.retries, 3);
  assert.equal(stats.totalCalls, 4);
});
