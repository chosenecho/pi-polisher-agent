import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { stdin as input, stdout as output, stderr } from "node:process";
import { pathToFileURL } from "node:url";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { parseThinkingLevel, resolveModelConfig } from "./models.js";
import { wrapModelsWithRetry } from "./retry.js";
import {
  DEFAULT_CHUNK_SIZE,
  DEFAULT_MAX_ATTEMPTS,
  parseChunkSize,
  parseMaxAttempts,
  polishText,
  type PolishLoopEvent,
} from "./workflow.js";

interface CliArgs {
  text?: string;
  file?: string;
  output?: string;
  provider?: string;
  model?: string;
  thinking?: ThinkingLevel;
  maxAttempts: number;
  chunkSize: number;
  help: boolean;
}

export interface CliDependencies {
  resolveModelConfig?: typeof resolveModelConfig;
  polishText?: typeof polishText;
}

function requireValue(argv: string[], index: number, flag: string): string {
  const value = argv[index];
  if (!value) throw new Error(`选项 ${flag} 缺少参数值。`);
  return value;
}

function parseArgs(argv: string[]): CliArgs {
  const result: CliArgs = {
    maxAttempts: DEFAULT_MAX_ATTEMPTS,
    chunkSize: DEFAULT_CHUNK_SIZE,
    help: false,
  };
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "-h":
      case "--help":
        result.help = true;
        break;
      case "-f":
      case "--file":
        result.file = requireValue(argv, ++i, arg);
        break;
      case "-o":
      case "--output":
        result.output = requireValue(argv, ++i, arg);
        break;
      case "-p":
      case "--provider":
        result.provider = requireValue(argv, ++i, arg);
        break;
      case "-m":
      case "--model":
        result.model = requireValue(argv, ++i, arg);
        break;
      case "-t":
      case "--thinking":
        result.thinking = parseThinkingLevel(requireValue(argv, ++i, arg));
        break;
      case "--max-attempts":
        result.maxAttempts = parseMaxAttempts(requireValue(argv, ++i, arg));
        break;
      case "--chunk-size":
        result.chunkSize = parseChunkSize(requireValue(argv, ++i, arg));
        break;
      default:
        if (arg.startsWith("-")) throw new Error(`未知选项：${arg}`);
        positional.push(arg);
        break;
    }
  }

  if (positional.length > 0) {
    result.text = positional.join(" ");
  }
  return result;
}

function printHelp(): void {
  console.log(`Pi ASR 转录稿润色 Agent（双角色 AgentLoop）

用法：
  npm run polish -- "嗯就是说，延迟从两百毫秒降到了一百毫秒。"
  npm run polish -- --file raw_asr.txt --output polished.txt
  cat raw_asr.txt | npm run polish > polished.txt

选项：
  -f, --file <path>          读取待润色 ASR 转录稿文件
  -o, --output <path>        将润色结果写入指定文件
      --chunk-size <chars>   长文语义分块大小（默认 ${DEFAULT_CHUNK_SIZE}，0 表示关闭分块）
      --max-attempts <n>     单块最大润色轮次（默认 ${DEFAULT_MAX_ATTEMPTS}）
  -p, --provider <id>        指定 Pi Provider
  -m, --model <id>           指定模型 ID
  -t, --thinking <level>     思考强度（off | minimal | low | medium | high | xhigh | max）
  -h, --help                 显示帮助`);
}

function createLoopLogger(event: PolishLoopEvent): void {
  const prefix = event.chunkCount > 1 ? `[块 ${event.chunkIndex}/${event.chunkCount}] ` : "";
  switch (event.type) {
    case "polish_start":
      stderr.write(`${prefix}[润色 ${event.attempt}/${event.maxAttempts}] 处理中...\n`);
      break;
    case "continue_scheduled":
      stderr.write(`${prefix}[续写 ${event.continuation}/${event.maxContinuations}] 触发长度上限，正在接续输出...\n`);
      break;
    case "review_start":
      stderr.write(`${prefix}[审校 ${event.attempt}] 核对中...\n`);
      break;
    case "review_complete":
      stderr.write(`${prefix}[审校 ${event.attempt}] ${event.review.passed ? "通过" : "打回"}：${event.review.summary}\n`);
      break;
    case "retry_scheduled":
      stderr.write(`${prefix}[返工] 进入第 ${event.nextAttempt}/${event.maxAttempts} 轮修订...\n`);
      break;
  }
}

async function readStdinAll(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf-8");
}

export async function runCli(argv: string[], deps: CliDependencies = {}): Promise<number> {
  try {
    const args = parseArgs(argv);
    if (args.help) {
      printHelp();
      return 0;
    }

    let rawText: string | undefined;
    if (args.file) {
      rawText = await readFile(args.file, "utf-8");
    } else if (args.text) {
      rawText = args.text;
    } else if (!input.isTTY) {
      rawText = await readStdinAll();
    } else {
      printHelp();
      return 1;
    }

    const resolveConfig = deps.resolveModelConfig ?? resolveModelConfig;
    const polish = deps.polishText ?? polishText;
    const resolved = await resolveConfig({
      provider: args.provider,
      modelId: args.model,
      thinkingLevel: args.thinking,
    });

    stderr.write(
      `[Pi ASR 润色] 模型：${resolved.model.provider}/${resolved.model.id}，分块：${args.chunkSize === 0 ? "关闭" : `${args.chunkSize}字`}，最大轮次：${args.maxAttempts}\n`,
    );

    const result = await polish(rawText, {
      models: wrapModelsWithRetry(resolved.models),
      model: resolved.model,
      thinkingLevel: resolved.thinkingLevel,
      chunkSize: args.chunkSize,
      maxAttempts: args.maxAttempts,
      onLoopEvent: createLoopLogger,
    });

    if (!result.passed) {
      const failed = result.chunks.filter((chunk) => !chunk.passed);
      stderr.write(`[提示] 有 ${failed.length}/${result.chunks.length} 个分块达最大轮次仍未通过审校，建议人工复核。\n`);
    }

    output.write(`${result.polishedText}\n`);
    if (args.output) {
      await writeFile(args.output, `${result.polishedText}\n`, "utf-8");
      stderr.write(`[完成] 已保存至 ${args.output}\n`);
    }
    return 0;
  } catch (error) {
    stderr.write(`错误：${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await import("dotenv/config");
  process.exitCode = await runCli(process.argv.slice(2));
}
