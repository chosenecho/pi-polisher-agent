import { config as loadDotenv } from "dotenv";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { stderr, stdout } from "node:process";
import { pathToFileURL } from "node:url";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { parseThinkingLevel, resolveModelConfig } from "./models.js";
import { wrapModelsWithRetry } from "./retry.js";
import {
  buildVideoMarkdownRelPath,
  normalizeBodyText,
  parseSourceFileName,
  parseVideoMarkdown,
  renderVideoMarkdown,
  sha256Text,
  WorkspaceStore,
  writeFileAtomic,
  type MarkdownPart,
  type VideoPartRow,
} from "./store.js";
import {
  DEFAULT_CHUNK_SIZE,
  DEFAULT_MAX_ATTEMPTS,
  parseChunkSize,
  parseMaxAttempts,
  polishText,
} from "./workflow.js";

interface BatchArgs {
  command: "run" | "status";
  dbPath: string;
  inputDir?: string;
  groups: string[];
  concurrency: number;
  maxAttempts: number;
  chunkSize: number;
  provider?: string;
  model?: string;
  thinking?: ThinkingLevel;
  limit?: number;
  videoId?: string;
  force: boolean;
  dryRun: boolean;
  help: boolean;
}

interface DiscoveredPart {
  sourceGroup: string;
  videoId: string;
  partIndex: number;
  sourceVideoId: string;
  partTitle: string | null;
  videoTitle: string;
  publishDate: string | null;
  sourceFile: string;
  sourceText: string;
  sourceSha256: string;
}

function nextArg(argv: string[], i: number, flag: string): string {
  const val = argv[i];
  if (!val) throw new Error(`选项 ${flag} 缺少参数值。`);
  return val;
}

function parsePositiveInt(raw: string, flag: string): number {
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 1) throw new Error(`无效的 ${flag} "${raw}"，必须为正整数。`);
  return n;
}

function parseArgs(argv: string[]): BatchArgs {
  const command = argv[0] === "status" ? "status" : "run";
  const start = argv[0] === "run" || argv[0] === "status" ? 1 : 0;
  const args: BatchArgs = {
    command,
    dbPath: ".data/state.db",
    groups: [],
    concurrency: 4,
    maxAttempts: DEFAULT_MAX_ATTEMPTS,
    chunkSize: DEFAULT_CHUNK_SIZE,
    force: false,
    dryRun: false,
    help: false,
  };

  for (let i = start; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") args.help = true;
    else if (a === "--db") args.dbPath = nextArg(argv, ++i, a);
    else if (a === "--input") args.inputDir = nextArg(argv, ++i, a);
    else if (a === "--group") args.groups.push(nextArg(argv, ++i, a));
    else if (a === "--concurrency") args.concurrency = parsePositiveInt(nextArg(argv, ++i, a), a);
    else if (a === "--max-attempts") args.maxAttempts = parseMaxAttempts(nextArg(argv, ++i, a));
    else if (a === "--chunk-size") args.chunkSize = parseChunkSize(nextArg(argv, ++i, a));
    else if (a === "-p" || a === "--provider") args.provider = nextArg(argv, ++i, a);
    else if (a === "-m" || a === "--model") args.model = nextArg(argv, ++i, a);
    else if (a === "-t" || a === "--thinking") args.thinking = parseThinkingLevel(nextArg(argv, ++i, a));
    else if (a === "--limit") args.limit = parsePositiveInt(nextArg(argv, ++i, a), a);
    else if (a === "--video-id") args.videoId = nextArg(argv, ++i, a);
    else if (a === "--force") args.force = true;
    else if (a === "--dry-run") args.dryRun = true;
    else throw new Error(`未知参数: ${a}`);
  }
  return args;
}

function printHelp(): void {
  stdout.write(`用法:
  npm run batch -- status [--db <path>]
  npm run batch -- run --input <transcripts_dir> [选项]

选项:
  --db <path>           SQLite 索引路径（默认 .data/state.db）
  --input <dir>         ASR 转录根目录（子目录名为分组，如 bili_23191782）
  --group <name>        仅处理指定分组（可重复）
  --video-id <id>       仅处理指定视频 ID
  --concurrency <n>     视频级并发数（默认 4）
  --chunk-size <n>      分块字数上限（默认 ${DEFAULT_CHUNK_SIZE}）
  --max-attempts <n>    每块最大润色审校轮次（默认 ${DEFAULT_MAX_ATTEMPTS}）
  -p, --provider <id>   模型 provider
  -m, --model <id>      模型 ID
  -t, --thinking <lvl>  思考强度
  --limit <n>           最多处理前 N 个待润色视频
  --force               强制重跑已通过分 P
  --dry-run             仅统计待处理视频与分 P
`);
}

async function discoverVideos(inputDir: string, groups: string[], videoFilter?: string) {
  const dirs = groups.length
    ? groups
    : (await readdir(inputDir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort();

  const byVideo = new Map<string, DiscoveredPart[]>();
  for (const group of dirs) {
    const groupDir = join(inputDir, group);
    if (!existsSync(groupDir)) continue;
    const files = (await readdir(groupDir)).filter((f) => f.toLowerCase().endsWith(".txt")).sort();
    for (const file of files) {
      const parsed = parseSourceFileName(file);
      if (videoFilter && parsed.videoId !== videoFilter) continue;
      const sourceText = normalizeBodyText(await readFile(join(groupDir, file), "utf-8"));
      if (!sourceText) continue;
      const key = `${group}::${parsed.videoId}`;
      const list = byVideo.get(key) ?? [];
      list.push({
        sourceGroup: group,
        videoId: parsed.videoId,
        partIndex: parsed.partIndex,
        sourceVideoId: parsed.sourceVideoId,
        partTitle: parsed.partTitle,
        videoTitle: parsed.videoTitle,
        publishDate: parsed.publishDate,
        sourceFile: file,
        sourceText,
        sourceSha256: sha256Text(sourceText),
      });
      byVideo.set(key, list);
    }
  }
  for (const list of byVideo.values()) list.sort((a, b) => a.partIndex - b.partIndex);
  return byVideo;
}

function needsPolish(part: DiscoveredPart, existing: VideoPartRow | undefined, hasBody: boolean, force: boolean): boolean {
  if (force || !existing || existing.status !== "completed" || existing.sourceSha256 !== part.sourceSha256) return true;
  return !hasBody;
}

async function runBatch(args: BatchArgs): Promise<number> {
  if (!args.inputDir) throw new Error("请通过 --input 指定 ASR 转录目录。");
  loadDotenv({ quiet: true });

  const rootDir = resolve(".");
  const store = new WorkspaceStore(resolve(args.dbPath));
  try {
    const discovered = await discoverVideos(resolve(args.inputDir), args.groups, args.videoId);
    const plans: Array<{
      sourceGroup: string;
      videoId: string;
      title: string;
      publishDate: string | null;
      allParts: DiscoveredPart[];
      pendingParts: DiscoveredPart[];
      existingBodies: Map<number, string>;
    }> = [];

    for (const parts of discovered.values()) {
      const { sourceGroup, videoId } = parts[0];
      const existingVideo = store.getVideo(sourceGroup, videoId);
      const existingParts = new Map(store.getVideoParts(sourceGroup, videoId).map((p) => [p.partIndex, p]));
      const existingBodies = new Map<number, string>();

      if (existingVideo?.outputPath) {
        const mdAbs = resolve(rootDir, existingVideo.outputPath);
        if (existsSync(mdAbs)) {
          try {
            const parsed = parseVideoMarkdown(await readFile(mdAbs, "utf-8"));
            for (const p of parsed.parts) if (p.body) existingBodies.set(p.partIndex, p.body);
          } catch {
            // Re-render cleanly if existing markdown is corrupted.
          }
        }
      }

      const pendingParts = parts.filter((p) =>
        needsPolish(p, existingParts.get(p.partIndex), existingBodies.has(p.partIndex), args.force),
      );
      if (pendingParts.length === 0 && existingVideo?.status === "completed") continue;

      plans.push({
        sourceGroup,
        videoId,
        title: existingVideo?.title || parts[0].videoTitle,
        publishDate: existingVideo?.publishDate || parts.find((p) => p.publishDate)?.publishDate || null,
        allParts: parts,
        pendingParts,
        existingBodies,
      });
    }

    const targets = args.limit ? plans.slice(0, args.limit) : plans;
    const totalPending = targets.reduce((s, p) => s + p.pendingParts.length, 0);
    stderr.write(`[扫描] 发现视频 ${discovered.size} 条，待处理 ${targets.length} 条（${totalPending} 个分 P）。\n`);
    if (args.dryRun || targets.length === 0) return 0;

    const resolved = await resolveModelConfig({
      provider: args.provider,
      modelId: args.model,
      thinkingLevel: args.thinking,
    });
    const retryStats = { retries: 0, totalCalls: 0 };
    const models = wrapModelsWithRetry(resolved.models, { stats: retryStats });
    const fullModelId = `${resolved.model.provider}/${resolved.model.id}`;

    let nextIdx = 0;
    let passedVideos = 0;
    let failedVideos = 0;

    async function worker(): Promise<void> {
      while (true) {
        const idx = nextIdx++;
        if (idx >= targets.length) return;
        const plan = targets[idx];
        const t0 = Date.now();
        const isMulti = plan.allParts.length > 1 || plan.allParts[0].partIndex > 1;
        const bodies = new Map(plan.existingBodies);
        let errParts = 0;

        store.upsertVideoMetadata({
          sourceGroup: plan.sourceGroup,
          videoId: plan.videoId,
          publishDate: plan.publishDate,
          title: plan.title,
        });

        for (const part of plan.pendingParts) {
          try {
            const res = await polishText(part.sourceText, {
              models,
              model: resolved.model,
              thinkingLevel: resolved.thinkingLevel,
              chunkSize: args.chunkSize,
              maxAttempts: args.maxAttempts,
            });
            const body = normalizeBodyText(res.polishedText);
            if (body) bodies.set(part.partIndex, body);
            const doneChunks = res.chunks.filter((c) => c.passed).length;
            store.upsertPart({
              sourceGroup: plan.sourceGroup,
              videoId: plan.videoId,
              partIndex: part.partIndex,
              sourceVideoId: part.sourceVideoId,
              partTitle: isMulti ? part.partTitle : null,
              sourceFile: part.sourceFile,
              sourceSha256: part.sourceSha256,
              inputChars: part.sourceText.length,
              status: res.passed ? "completed" : "failed",
              modelId: fullModelId,
              chunkSize: args.chunkSize,
              totalChunks: res.chunks.length,
              completedChunks: doneChunks,
              attempts: res.attempts,
              outputChars: body.length,
              outputSha256: body ? sha256Text(body) : null,
              error: res.passed ? null : `${res.chunks.length - doneChunks}/${res.chunks.length} 个分块未通过审校`,
            });
            if (!res.passed) errParts += 1;
          } catch (err) {
            errParts += 1;
            store.upsertPart({
              sourceGroup: plan.sourceGroup,
              videoId: plan.videoId,
              partIndex: part.partIndex,
              sourceVideoId: part.sourceVideoId,
              partTitle: isMulti ? part.partTitle : null,
              sourceFile: part.sourceFile,
              sourceSha256: part.sourceSha256,
              inputChars: part.sourceText.length,
              status: "failed",
              modelId: fullModelId,
              chunkSize: args.chunkSize,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        const mdParts: MarkdownPart[] = plan.allParts
          .filter((p) => bodies.has(p.partIndex))
          .map((p) => ({ partIndex: p.partIndex, partTitle: isMulti ? p.partTitle : null, body: bodies.get(p.partIndex)! }));

        let outputPath: string | null = null;
        let outputChars = 0;
        let outputSha256: string | null = null;
        if (mdParts.length > 0) {
          outputPath = buildVideoMarkdownRelPath(plan.sourceGroup, plan.videoId, plan.title, plan.publishDate);
          const rendered = renderVideoMarkdown(plan.title, mdParts);
          await writeFileAtomic(resolve(rootDir, outputPath), rendered);
          outputChars = rendered.trim().length;
          outputSha256 = sha256Text(rendered);
        }

        const video = store.recomputeVideo(plan.sourceGroup, plan.videoId, { outputPath, outputChars, outputSha256 });
        const sec = ((Date.now() - t0) / 1000).toFixed(1);
        if (video.status === "completed") {
          passedVideos += 1;
          stderr.write(`[通过 ${idx + 1}/${targets.length}] ${plan.sourceGroup}/${plan.videoId} (${plan.allParts.length}P, ${sec}s) ${plan.title}\n`);
        } else {
          failedVideos += 1;
          stderr.write(`[未全过 ${idx + 1}/${targets.length}] ${plan.sourceGroup}/${plan.videoId} (status=${video.status}, errParts=${errParts}, ${sec}s)\n`);
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(args.concurrency, targets.length) }, () => worker()));
    stderr.write(`[汇总] 完成 ${passedVideos}/${targets.length}，未全过 ${failedVideos}，瞬时重试 ${retryStats.retries} 次。\n`);
    return failedVideos === 0 ? 0 : 1;
  } finally {
    store.close();
  }
}

export async function runBatchCli(argv: string[]): Promise<number> {
  try {
    const args = parseArgs(argv);
    if (args.help) {
      printHelp();
      return 0;
    }
    if (args.command === "status") {
      const store = new WorkspaceStore(resolve(args.dbPath));
      try {
        stdout.write(`${JSON.stringify(store.getSummary(), null, 2)}\n`);
        return 0;
      } finally {
        store.close();
      }
    }
    return await runBatch(args);
  } catch (err) {
    stderr.write(`错误：${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await runBatchCli(process.argv.slice(2));
}
