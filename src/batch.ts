import { config as loadDotenv } from "dotenv";
import { existsSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { stderr, stdout } from "node:process";
import { pathToFileURL } from "node:url";
import { parseBatchArgs } from "./args.js";
import { resolveModelConfig } from "./models.js";
import { checkpoint, recoverPart } from "./recovery.js";
import { wrapModelsWithRetry } from "./retry.js";
import { POLISHER_SYSTEM_PROMPT, REVIEWER_SYSTEM_PROMPT } from "./prompts.js";
import {
  archiveDraft,
  buildVideoMarkdownRelPath,
  normalizeBodyText,
  parseSourceFileName,
  parseVideoMarkdown,
  renderVideoMarkdown,
  sanitizeFileName,
  sha256Text,
  WorkspaceStore,
  writeFileAtomic,
  type MarkdownPart,
  type VideoPartRow,
  type ParsedSourceFile,
} from "./store.js";
import {
  DEFAULT_CHUNK_SIZE,
  DEFAULT_MAX_ATTEMPTS,
  polishText,
  type PolishTextOptions,
} from "./workflow.js";

type BatchArgs = ReturnType<typeof parseBatchArgs>;

interface DiscoveredPart extends ParsedSourceFile {
  sourceGroup: string;
  sourceFile: string;
  sourceSha256: string;
}

function checkpointPath(dbPath: string, part: DiscoveredPart): string {
  const id = sha256Text(JSON.stringify([part.sourceGroup, part.videoId, part.partIndex]));
  return join(resolve(dbPath) + ".chunks", id + ".json");
}

function rejectedDraftName(part: DiscoveredPart, body: string): string {
  const { sourceGroup, videoId, partIndex, sourceSha256 } = part;
  const digest = sha256Text(JSON.stringify([sourceGroup, videoId, partIndex, sourceSha256, sha256Text(body)]));
  return `${sanitizeFileName(sourceGroup, 24)}-${sanitizeFileName(videoId, 24)}-P${partIndex}-${digest}.txt`;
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
  --faithful            使用侧重人物归属、术语和改口证据的提示词
  --max-attempts <n>    每块最大润色审校轮次（默认 ${DEFAULT_MAX_ATTEMPTS}）
  -p, --provider <id>   模型 provider
  -m, --model <id>      模型 ID
  -t, --thinking <lvl>  思考强度
  --limit <n>           最多处理前 N 个待润色视频
  --force               每个待处理分 P 开始前删除旧分块断点，从头重跑
  --approved-only       仅将审校通过的分 P 写入 Markdown，失败稿另存 .data/rejected
  --resume-chunks       中断后从连续通过审校的分块继续，可与 --force 合用保存新进度
  --recover             保存断点，遇可恢复错误从通过处自动重启至多两次，每分 P 限四小时
  --dry-run             仅统计待处理视频与分 P
`);
}

async function discoverVideos(inputDir: string, groups: string[], videoFilter?: string) {
  const dirs = groups.length
    ? groups
    : (await readdir(inputDir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort();

  const byVideo = new Map<string, DiscoveredPart[]>();
  for (const group of new Set(dirs)) {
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
      if (list.some(p => p.partIndex === parsed.partIndex)) throw new Error(`重复分 P：${key} P${parsed.partIndex}`);
      list.push({ ...parsed, sourceGroup: group, sourceFile: file, sourceSha256: sha256Text(sourceText) });
      byVideo.set(key, list);
    }
  }
  for (const list of byVideo.values()) list.sort((a, b) => a.partIndex - b.partIndex);
  return byVideo;
}

async function verifiedBodies(path: string | null | undefined, parts: VideoPartRow[]) {
  const bodies = new Map<number, string>();
  if (!path || !existsSync(path)) return bodies;
  const md = await readFile(path, "utf8");
  const hashes = new Map(parts.map(p => [p.partIndex, p.outputSha256]));
  try {
    for (const { partIndex, body } of parseVideoMarkdown(md).parts) {
      if (body && sha256Text(body) === hashes.get(partIndex)) bodies.set(partIndex, body);
    }
  } catch {
    // Invalid Markdown must never satisfy a checkpoint.
  }
  return bodies;
}

export interface BatchDependencies {
  rootDir?: string;
  resolveModelConfig?: typeof resolveModelConfig;
  polishText?: typeof polishText;
  writeFile?: typeof writeFileAtomic;
}

async function runBatch(args: BatchArgs, deps: BatchDependencies): Promise<number> {
  if (!args.inputDir) throw new Error("请通过 --input 指定 ASR 转录目录。");
  loadDotenv({ quiet: true });

  const rootDir = resolve(deps.rootDir ?? ".");
  const inputDir = resolve(args.inputDir);
  const store = new WorkspaceStore(resolve(args.dbPath));
  try {
    const discovered = await discoverVideos(inputDir, args.groups, args.videoId);
    const plans: Array<{
      sourceGroup: string;
      videoId: string;
      title: string;
      publishDate: string | null;
      allParts: DiscoveredPart[];
      pendingParts: DiscoveredPart[];
      existingPath?: string;
    }> = [];

    for (const parts of discovered.values()) {
      const { sourceGroup, videoId } = parts[0];
      const existingVideo = store.getVideo(sourceGroup, videoId);
      const stored = store.getVideoParts(sourceGroup, videoId);
      const existingPath = existingVideo?.outputPath ? resolve(rootDir, existingVideo.outputPath) : undefined;
      const bodies = await verifiedBodies(existingPath, stored);
      const pendingParts = parts.filter(p => {
        const old = stored.find(row => row.partIndex === p.partIndex);
        return args.force || old?.status !== "completed" || old.sourceSha256 !== p.sourceSha256 || !bodies.has(p.partIndex);
      });
      if (!pendingParts.length && existingVideo?.status === "completed") continue;

      plans.push({
        sourceGroup,
        videoId,
        title: existingVideo?.title || parts[0].videoTitle,
        publishDate: existingVideo?.publishDate || parts.find((p) => p.publishDate)?.publishDate || null,
        allParts: parts,
        pendingParts,
        existingPath,
      });
    }

    const targets = args.limit ? plans.slice(0, args.limit) : plans;
    const totalPending = targets.reduce((s, p) => s + p.pendingParts.length, 0);
    stderr.write(`[扫描] 发现视频 ${discovered.size} 条，待处理 ${targets.length} 条（${totalPending} 个分 P）。\n`);
    if (args.dryRun || targets.length === 0) return 0;

    const resolved = await (deps.resolveModelConfig ?? resolveModelConfig)({
      provider: args.provider,
      modelId: args.model,
      thinkingLevel: args.thinking,
    });
    const retryStats = { retries: 0, totalCalls: 0 };
    const models = wrapModelsWithRetry(resolved.models, { stats: retryStats });
    const fullModelId = `${resolved.model.provider}/${resolved.model.id}`;
    const configKey = sha256Text(JSON.stringify([
      "v5", fullModelId, resolved.model.baseUrl, resolved.model.maxTokens, resolved.model.reasoning, resolved.thinkingLevel,
      args.chunkSize, args.maxAttempts, args.profile?.polisherPrompt ?? POLISHER_SYSTEM_PROMPT,
      args.profile?.reviewerPrompt ?? REVIEWER_SYSTEM_PROMPT,
    ]));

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
        const bodies = await verifiedBodies(plan.existingPath, store.getVideoParts(plan.sourceGroup, plan.videoId));
        const pending = new Set(plan.pendingParts.map(p => p.partIndex));
        if (plan.allParts.some(p => !pending.has(p.partIndex) && !bodies.has(p.partIndex))) {
          throw new Error(`扫描后已有正文已变化：${plan.videoId}`);
        }
        let errParts = 0;
        // A retry after an interrupted index update may only need to republish verified parts.
        const completedCheckpoints = plan.allParts
          .filter(part => !pending.has(part.partIndex))
          .map(part => checkpointPath(args.dbPath, part));

        store.upsertVideoMetadata({
          sourceGroup: plan.sourceGroup,
          videoId: plan.videoId,
          publishDate: plan.publishDate,
          title: plan.title,
        });

        for (const part of plan.pendingParts) {
          const sourceText = normalizeBodyText(await readFile(join(inputDir, plan.sourceGroup, part.sourceFile), "utf8"));
          if (sha256Text(sourceText) !== part.sourceSha256) throw new Error(`扫描后原文已变化：${part.sourceFile}`);
          const metadata = {
            sourceGroup: plan.sourceGroup, videoId: plan.videoId, partIndex: part.partIndex,
            sourceVideoId: part.sourceVideoId, partTitle: isMulti ? part.partTitle : null,
            sourceFile: part.sourceFile, sourceSha256: part.sourceSha256, inputChars: sourceText.length,
            modelId: fullModelId, chunkSize: args.chunkSize,
          };
          bodies.delete(part.partIndex);
          try {
            const path = checkpointPath(args.dbPath, part);
            const key = configKey + part.sourceSha256;
            if (args.force) await rm(path, { force: true });
            const signal = args.recover ? AbortSignal.timeout(4 * 3600000) : undefined;
            const generate = (progress?: PolishTextOptions["checkpoint"]) => (deps.polishText ?? polishText)(sourceText, {
              checkpoint: progress, signal,
              models,
              model: resolved.model,
              thinkingLevel: resolved.thinkingLevel,
              chunkSize: args.chunkSize,
              maxAttempts: args.maxAttempts,
              ...args.profile,
            });
            const res = signal
              ? await recoverPart(path, key, signal, generate, info => {
                  stderr.write(`[恢复] ${plan.videoId} P${part.partIndex} 第 ${info.round} 次运行，复用 ${info.approved} 块。\n`);
                })
              : await generate(args.resumeChunks ? await checkpoint(path, key) : undefined);
            const body = normalizeBodyText(res.polishedText);
            if (!body) throw new Error("润色结果为空");
            if (res.passed || !args.approvedOnly) bodies.set(part.partIndex, body);
            else {
              const draft = resolve(rootDir, ".data/rejected", rejectedDraftName(part, body));
              await archiveDraft(draft, body);
              stderr.write(`[拒稿] ${draft}\n`);
            }
            const doneChunks = res.chunks.filter((c) => c.passed).length;
            store.upsertPart({
              ...metadata,
              status: res.passed ? "completed" : "failed",
              totalChunks: res.chunks.length,
              completedChunks: doneChunks,
              attempts: res.attempts,
              outputChars: body.length,
              outputSha256: body ? sha256Text(body) : null,
              error: res.passed ? null : `${res.chunks.length - doneChunks}/${res.chunks.length} 个分块未通过审校`,
            });
            if (!res.passed) errParts += 1;
            else completedCheckpoints.push(path);
          } catch (err) {
            errParts += 1;
            store.upsertPart({
              ...metadata,
              status: "failed",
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
          await (deps.writeFile ?? writeFileAtomic)(resolve(rootDir, outputPath), rendered);
          outputChars = rendered.trim().length;
          outputSha256 = sha256Text(rendered);
        }

        const video = store.recomputeVideo(plan.sourceGroup, plan.videoId, { outputPath, outputChars, outputSha256 });
        for (const path of completedCheckpoints) {
          try {
            await rm(path, { force: true });
          } catch (error) {
            stderr.write(`[警告] 已发布，但无法清理断点 ${path}：${error}\n`);
          }
        }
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

    const workers = await Promise.allSettled(Array.from({ length: Math.min(args.concurrency, targets.length) }, () => worker()));
    for (const w of workers) if (w.status === "rejected") throw w.reason;
    stderr.write(`[汇总] 完成 ${passedVideos}/${targets.length}，未全过 ${failedVideos}，瞬时重试 ${retryStats.retries} 次。\n`);
    return failedVideos === 0 ? 0 : 1;
  } finally {
    store.close();
  }
}

export async function runBatchCli(argv: string[], deps: BatchDependencies = {}): Promise<number> {
  try {
    const args = parseBatchArgs(argv);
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
    return await runBatch(args, deps);
  } catch (err) {
    stderr.write(`错误：${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await runBatchCli(process.argv.slice(2));
}
