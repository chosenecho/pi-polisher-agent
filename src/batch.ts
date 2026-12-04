import { config as loadDotenv } from "dotenv";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { stderr, stdout } from "node:process";
import { pathToFileURL } from "node:url";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  buildVideoMarkdownRelPath,
  normalizeBodyText,
  parseSourceFileName,
  parseVideoMarkdown,
  renderVideoMarkdown,
  sha256Text,
  type MarkdownPart,
} from "./markdown.js";
import { parseThinkingLevel, resolveModelConfig } from "./models.js";
import { createRetryStats, wrapModelsWithRetry } from "./retry.js";
import {
  loadCanonicalTitlesFromCatalog,
  migrateLegacyWorkspace,
  WorkspaceStore,
  writeFileAtomic,
  type VideoPartRow,
} from "./store.js";
import {
  DEFAULT_CHUNK_SIZE,
  DEFAULT_MAX_ATTEMPTS,
  parseChunkSize,
  parseMaxAttempts,
  polishText,
} from "./workflow.js";

const DEFAULT_DB_PATH = ".data/state.db";

interface BatchCliArgs {
  command: "run" | "status" | "migrate";
  dbPath: string;
  rootDir: string;
  inputDir?: string;
  groups: string[];
  catalogDir?: string;
  envFile?: string;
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
  legacyDb?: string;
  legacyOutputRoot?: string;
  help: boolean;
}

interface DiscoveredPartFile {
  sourceGroup: string;
  videoId: string;
  partIndex: number;
  sourceVideoId: string;
  partTitle: string | null;
  videoTitle: string;
  publishDate: string | null;
  sourceFile: string;
  absPath: string;
  sourceText: string;
  sourceSha256: string;
}

function requireValue(argv: string[], index: number, flag: string): string {
  const value = argv[index];
  if (!value) throw new Error(`选项 ${flag} 缺少参数值。`);
  return value;
}

function parsePositiveInt(raw: string, label: string): number {
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`无效的 ${label} "${raw}"，必须为大于等于 1 的整数。`);
  }
  return value;
}

function parseArgs(argv: string[]): BatchCliArgs {
  let start = 0;
  let command: BatchCliArgs["command"] = "run";
  if (argv[0] === "run" || argv[0] === "status" || argv[0] === "migrate") {
    command = argv[0];
    start = 1;
  }

  const args: BatchCliArgs = {
    command,
    dbPath: DEFAULT_DB_PATH,
    rootDir: ".",
    groups: [],
    concurrency: 4,
    maxAttempts: DEFAULT_MAX_ATTEMPTS,
    chunkSize: DEFAULT_CHUNK_SIZE,
    force: false,
    dryRun: false,
    help: false,
  };

  for (let i = start; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "-h":
      case "--help":
        args.help = true;
        break;
      case "--db":
        args.dbPath = requireValue(argv, ++i, arg);
        break;
      case "--root":
        args.rootDir = requireValue(argv, ++i, arg);
        break;
      case "--input":
        args.inputDir = requireValue(argv, ++i, arg);
        break;
      case "--group":
        args.groups.push(requireValue(argv, ++i, arg));
        break;
      case "--catalog-dir":
        args.catalogDir = requireValue(argv, ++i, arg);
        break;
      case "--env-file":
        args.envFile = requireValue(argv, ++i, arg);
        break;
      case "--concurrency":
        args.concurrency = parsePositiveInt(requireValue(argv, ++i, arg), "--concurrency");
        break;
      case "--max-attempts":
        args.maxAttempts = parseMaxAttempts(requireValue(argv, ++i, arg));
        break;
      case "--chunk-size":
        args.chunkSize = parseChunkSize(requireValue(argv, ++i, arg));
        break;
      case "-p":
      case "--provider":
        args.provider = requireValue(argv, ++i, arg);
        break;
      case "-m":
      case "--model":
        args.model = requireValue(argv, ++i, arg);
        break;
      case "-t":
      case "--thinking":
        args.thinking = parseThinkingLevel(requireValue(argv, ++i, arg));
        break;
      case "--limit":
        args.limit = parsePositiveInt(requireValue(argv, ++i, arg), "--limit");
        break;
      case "--video-id":
        args.videoId = requireValue(argv, ++i, arg);
        break;
      case "--force":
        args.force = true;
        break;
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--legacy-db":
        args.legacyDb = requireValue(argv, ++i, arg);
        break;
      case "--legacy-output-root":
        args.legacyOutputRoot = requireValue(argv, ++i, arg);
        break;
      default:
        throw new Error(`未知选项：${arg}`);
    }
  }
  return args;
}

function printHelp(): void {
  stdout.write(`Pi ASR 视频级增量批量润色与迁移工具

用法：
  npm run batch -- status [--db .data/state.db]
  npm run batch -- run --input <asr_transcripts_dir> [--concurrency 4] [--dry-run]
  npm run migrate -- --legacy-db <old_state.db> --legacy-output-root <old_root> [--catalog-dir <weimingzi_catalog>]

选项：
  --db <path>                 SQLite 索引库路径（默认 ${DEFAULT_DB_PATH}）
  --root <dir>                输出根目录（默认当前目录，写入 output/<group>/*.md）
  --input <dir>               源 ASR 转录根目录（内含 <source_group>/*.txt 子目录）
  --group <name>              仅处理指定分组（可重复传入）
  --catalog-dir <dir>         可选 weimingzi_archive/catalog 目录，用于对齐完整视频标题
  --video-id <id>             仅处理指定主 video_id（如 BV1aU4y1b7mX）
  --limit <n>                 最多处理 N 个待更新视频
  --concurrency <n>           视频级并发数（默认 4）
  --chunk-size <chars>        分块大小（默认 ${DEFAULT_CHUNK_SIZE}）
  --max-attempts <n>          单块最大轮次（默认 ${DEFAULT_MAX_ATTEMPTS}）
  -p, --provider <id>         模型 Provider
  -m, --model <id>            模型 ID
  -t, --thinking <level>      思考强度
  --env-file <path>           额外加载的 .env 文件
  --force                     忽略 source_sha256 缓存强制重跑
  --dry-run                   仅扫描统计待处理视频与分 P，不调用模型
  --legacy-db <path>          [migrate] 旧版 8 表 state.db 路径
  --legacy-output-root <dir>  [migrate] 旧版正文根目录（与旧库 output_path 拼接）
  -h, --help                  显示帮助
`);
}

async function discoverInputVideos(
  inputDir: string,
  groupsFilter: string[],
  catalogDir?: string,
): Promise<Map<string, DiscoveredPartFile[]>> {
  const canonical = loadCanonicalTitlesFromCatalog(catalogDir);
  const root = resolve(inputDir);
  const entries = await readdir(root, { withFileTypes: true });
  const groups = entries
    .filter((e) => e.isDirectory() && (groupsFilter.length === 0 || groupsFilter.includes(e.name)))
    .map((e) => e.name)
    .sort();

  const byVideo = new Map<string, DiscoveredPartFile[]>();
  for (const group of groups) {
    const groupDir = join(root, group);
    const files = (await readdir(groupDir, { withFileTypes: true }))
      .filter((f) => f.isFile() && f.name.toLowerCase().endsWith(".txt"))
      .map((f) => f.name)
      .sort();

    for (const fileName of files) {
      const absPath = join(groupDir, fileName);
      const sourceText = await readFile(absPath, "utf-8");
      const parsed = parseSourceFileName(fileName);
      const key = `${group}:${parsed.videoId}`;
      const meta = canonical.get(key);
      const list = byVideo.get(key) ?? [];
      list.push({
        sourceGroup: group,
        videoId: parsed.videoId,
        partIndex: parsed.partIndex,
        sourceVideoId: parsed.sourceVideoId ?? parsed.videoId,
        partTitle: parsed.partTitle,
        videoTitle: meta?.title || parsed.videoTitle,
        publishDate: meta?.uploadDate ?? parsed.publishDate,
        sourceFile: fileName,
        absPath,
        sourceText,
        sourceSha256: sha256Text(sourceText),
      });
      byVideo.set(key, list);
    }
  }

  for (const list of byVideo.values()) {
    list.sort((a, b) => a.partIndex - b.partIndex || a.sourceFile.localeCompare(b.sourceFile));
  }
  return byVideo;
}

function partNeedsWork(
  discovered: DiscoveredPartFile,
  existingPart: VideoPartRow | undefined,
  existingBodyAvailable: boolean,
  force: boolean,
): boolean {
  if (force) return true;
  if (!existingPart) return true;
  if (existingPart.status !== "completed") return true;
  if (existingPart.sourceSha256 !== discovered.sourceSha256) return true;
  if (!existingBodyAvailable) return true;
  return false;
}

async function runStatus(args: BatchCliArgs): Promise<number> {
  const store = new WorkspaceStore(resolve(args.rootDir, args.dbPath));
  try {
    const summary = store.getSummary();
    stdout.write(JSON.stringify(summary, null, 2) + "\n");
    return 0;
  } finally {
    store.close(false);
  }
}

async function runMigrate(args: BatchCliArgs): Promise<number> {
  if (!args.legacyDb) throw new Error("migrate 命令需要 --legacy-db <path>。");
  const legacyOutputRoot = args.legacyOutputRoot ?? resolve(args.rootDir);
  const report = await migrateLegacyWorkspace({
    legacyDbPath: resolve(args.legacyDb),
    legacyOutputRoot: resolve(legacyOutputRoot),
    targetDbPath: resolve(args.rootDir, args.dbPath),
    targetRoot: resolve(args.rootDir),
    catalogDir: args.catalogDir ? resolve(args.catalogDir) : undefined,
  });
  stdout.write(JSON.stringify(report, null, 2) + "\n");
  return 0;
}

async function runBatch(args: BatchCliArgs): Promise<number> {
  if (!args.inputDir) {
    throw new Error("batch run 需要 --input <asr_transcripts_dir>（查看状态请使用 batch status）。");
  }

  const rootDir = resolve(args.rootDir);
  const dbPath = resolve(rootDir, args.dbPath);
  const discoveredMap = await discoverInputVideos(args.inputDir, args.groups, args.catalogDir);
  const store = new WorkspaceStore(dbPath);

  interface VideoPlan {
    sourceGroup: string;
    videoId: string;
    title: string;
    publishDate: string | null;
    allParts: DiscoveredPartFile[];
    pendingParts: DiscoveredPartFile[];
    cachedBodies: Map<number, string>;
  }

  const plans: VideoPlan[] = [];
  let skippedVideos = 0;

  try {
    for (const [key, parts] of [...discoveredMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const sourceGroup = parts[0].sourceGroup;
      const videoId = parts[0].videoId;
      if (args.videoId && videoId !== args.videoId) continue;

      const existingVideo = store.getVideo(sourceGroup, videoId);
      const existingParts = new Map(store.getVideoParts(sourceGroup, videoId).map((p) => [p.partIndex, p]));
      const cachedBodies = new Map<number, string>();

      if (existingVideo?.outputPath) {
        const absOut = resolve(rootDir, existingVideo.outputPath);
        if (existsSync(absOut)) {
          try {
            const parsedMd = parseVideoMarkdown(await readFile(absOut, "utf-8"));
            for (const p of parsedMd.parts) {
              const norm = normalizeBodyText(p.body);
              if (norm) cachedBodies.set(p.partIndex, norm);
            }
          } catch {
            // Re-render / re-polish if existing file is corrupted
          }
        }
      }

      const pendingParts = parts.filter((part) =>
        partNeedsWork(part, existingParts.get(part.partIndex), cachedBodies.has(part.partIndex), args.force),
      );

      if (pendingParts.length === 0) {
        skippedVideos += 1;
        continue;
      }

      plans.push({
        sourceGroup,
        videoId,
        title: existingVideo?.title || parts[0].videoTitle,
        publishDate: existingVideo?.publishDate ?? parts.find((p) => p.publishDate)?.publishDate ?? null,
        allParts: parts,
        pendingParts,
        cachedBodies,
      });
    }

    const targets = args.limit ? plans.slice(0, args.limit) : plans;
    const totalPendingParts = targets.reduce((sum, v) => sum + v.pendingParts.length, 0);
    stderr.write(
      `[批量] 扫描视频 ${discoveredMap.size} 个：跳过已过 ${skippedVideos} 个，待处理 ${targets.length} 个视频（${totalPendingParts} 个分 P）\n`,
    );

    if (args.dryRun || targets.length === 0) {
      return 0;
    }

    if (args.envFile && existsSync(args.envFile)) {
      loadDotenv({ path: args.envFile, override: false });
    } else if (existsSync(".env")) {
      loadDotenv({ path: ".env", override: false });
    }

    const resolved = await resolveModelConfig({
      provider: args.provider,
      modelId: args.model,
      thinkingLevel: args.thinking,
    });
    const retryStats = createRetryStats();
    const retryingModels = wrapModelsWithRetry(resolved.models, { stats: retryStats, maxRetries: 8 });
    const fullModelId = `${resolved.model.provider}/${resolved.model.id}`;

    let cursor = 0;
    let completedVideos = 0;
    let failedVideos = 0;

    async function worker(): Promise<void> {
      while (true) {
        const idx = cursor++;
        if (idx >= targets.length) return;
        const plan = targets[idx];
        const startedAt = Date.now();
        const isMultiPart = plan.allParts.length > 1;
        const bodies = new Map(plan.cachedBodies);

        store.upsertVideoMetadata({
          sourceGroup: plan.sourceGroup,
          videoId: plan.videoId,
          publishDate: plan.publishDate,
          title: plan.title,
        });

        let partErrorCount = 0;
        for (const part of plan.pendingParts) {
          try {
            const result = await polishText(part.sourceText, {
              models: retryingModels,
              model: resolved.model,
              thinkingLevel: resolved.thinkingLevel,
              chunkSize: args.chunkSize,
              maxAttempts: args.maxAttempts,
            });
            const normalized = normalizeBodyText(result.polishedText);
            const completedChunks = result.chunks.filter((c) => c.passed).length;
            const partStatus = result.passed ? "completed" : "failed";
            if (normalized) bodies.set(part.partIndex, normalized);

            store.upsertPart({
              sourceGroup: plan.sourceGroup,
              videoId: plan.videoId,
              partIndex: part.partIndex,
              sourceVideoId: part.sourceVideoId,
              partTitle: isMultiPart ? part.partTitle : null,
              sourceFile: part.sourceFile,
              sourceSha256: part.sourceSha256,
              inputChars: part.sourceText.length,
              status: partStatus,
              modelId: fullModelId,
              chunkSize: args.chunkSize,
              totalChunks: result.chunks.length,
              completedChunks,
              attempts: result.attempts,
              outputChars: normalized.length,
              outputSha256: normalized ? sha256Text(normalized) : null,
              error: result.passed ? null : `${result.chunks.length - completedChunks}/${result.chunks.length} 个分块未通过审校`,
            });
            if (!result.passed) partErrorCount += 1;
          } catch (error) {
            partErrorCount += 1;
            const msg = error instanceof Error ? error.message : String(error);
            store.upsertPart({
              sourceGroup: plan.sourceGroup,
              videoId: plan.videoId,
              partIndex: part.partIndex,
              sourceVideoId: part.sourceVideoId,
              partTitle: isMultiPart ? part.partTitle : null,
              sourceFile: part.sourceFile,
              sourceSha256: part.sourceSha256,
              inputChars: part.sourceText.length,
              status: "failed",
              modelId: fullModelId,
              chunkSize: args.chunkSize,
              error: msg,
            });
          }
        }

        const mdParts: MarkdownPart[] = [];
        for (const part of plan.allParts) {
          const body = bodies.get(part.partIndex);
          if (body) {
            mdParts.push({
              partIndex: part.partIndex,
              partTitle: isMultiPart ? part.partTitle : null,
              body,
            });
          }
        }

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

        const updatedVideo = store.recomputeVideo(plan.sourceGroup, plan.videoId, {
          outputPath,
          outputChars,
          outputSha256,
          updatedAt: new Date().toISOString(),
        });

        const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
        if (updatedVideo.status === "completed") {
          completedVideos += 1;
          stderr.write(
            `[通过 ${idx + 1}/${targets.length}] ${plan.sourceGroup}/${plan.videoId} (${plan.allParts.length}P, ${elapsedSec}s) ${plan.title}\n`,
          );
        } else {
          failedVideos += 1;
          stderr.write(
            `[未全过 ${idx + 1}/${targets.length}] ${plan.sourceGroup}/${plan.videoId} (status=${updatedVideo.status}, errParts=${partErrorCount}, ${elapsedSec}s) ${plan.title}\n`,
          );
        }
      }
    }

    const workerCount = Math.min(args.concurrency, targets.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    stderr.write(
      `[汇总] 完成视频 ${completedVideos}/${targets.length}，未全过 ${failedVideos}，上游瞬时重试 ${retryStats.retries} 次。\n`,
    );
    return failedVideos === 0 ? 0 : 1;
  } finally {
    store.close(false);
  }
}

export async function runBatchCli(argv: string[]): Promise<number> {
  try {
    const args = parseArgs(argv);
    if (args.help) {
      printHelp();
      return 0;
    }
    if (args.command === "status") return await runStatus(args);
    if (args.command === "migrate") return await runMigrate(args);
    return await runBatch(args);
  } catch (error) {
    stderr.write(`错误：${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await runBatchCli(process.argv.slice(2));
}
