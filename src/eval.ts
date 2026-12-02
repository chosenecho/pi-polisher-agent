import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  applyHumanAnnotations,
  evaluateDataset,
  summarizeEvaluation,
  validateDataset,
  type EvaluationDependencies,
  type EvaluationRecord,
  type EvaluationVariant,
} from "./evaluation.js";
import {
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MIN_REQUEST_INTERVAL_MS,
  parseMaxConcurrency,
  parseMinRequestIntervalMs,
} from "./limiter.js";

export function parseEvaluationArgs(argv: string[]) {
  const args = {
    run: false,
    help: false,
    dataset: "evals/fidelity.json",
    mode: "generate" as "generate" | "judge",
    output: undefined as string | undefined,
    annotations: undefined as string | undefined,
    summarize: undefined as string | undefined,
    variants: undefined as EvaluationVariant[] | undefined,
    limit: undefined as number | undefined,
    chunkSize: undefined as number | undefined,
    maxAttempts: undefined as number | undefined,
    maxConcurrency: undefined as number | undefined,
    minRequestIntervalMs: undefined as number | undefined,
    provider: undefined as string | undefined,
    model: undefined as string | undefined,
    reviewProvider: undefined as string | undefined,
    reviewModel: undefined as string | undefined,
  };
  let executionFlag: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--help" || flag === "-h") {
      args.help = true;
      continue;
    }
    if (flag === "--run" || flag === "--validate-only") {
      if (executionFlag && executionFlag !== flag) throw new Error("--run 与 --validate-only 互斥。");
      executionFlag = flag;
      args.run = flag === "--run";
      continue;
    }
    const value = argv[++i];
    if (!value || value.startsWith("--")) throw new Error(`选项 ${flag} 缺少值。`);
    switch (flag) {
      case "--dataset": args.dataset = value; break;
      case "--output": args.output = value; break;
      case "--annotations": args.annotations = value; break;
      case "--summarize": args.summarize = value; break;
      case "--provider": args.provider = value; break;
      case "--model": args.model = value; break;
      case "--review-provider": args.reviewProvider = value; break;
      case "--review-model": args.reviewModel = value; break;
      case "--mode":
        if (value !== "generate" && value !== "judge") throw new Error("--mode 必须是 generate 或 judge。");
        args.mode = value;
        break;
      case "--variants": args.variants = value.split(",") as EvaluationVariant[]; break;
      case "--limit":
      case "--chunk-size":
      case "--max-attempts": {
        const num = Number(value);
        if (!Number.isInteger(num) || num < (flag === "--chunk-size" ? 0 : 1)) {
          throw new Error(`${flag} 必须是有效整数。`);
        }
        if (flag === "--limit") args.limit = num;
        if (flag === "--chunk-size") args.chunkSize = num;
        if (flag === "--max-attempts") args.maxAttempts = num;
        break;
      }
      case "--max-concurrency":
        args.maxConcurrency = parseMaxConcurrency(value);
        break;
      case "--min-request-interval":
        args.minRequestIntervalMs = parseMinRequestIntervalMs(value);
        break;
      default: throw new Error(`未知评测选项 ${flag}。`);
    }
  }
  if (args.summarize && args.run) throw new Error("--summarize 为离线统计，与 --run 互斥。");
  return args;
}

const HELP = `语义保真评测（默认仅离线校验，不解析模型凭证）
用法：
  npm run eval -- [--validate-only] [--dataset evals/fidelity.json]
  npm run eval -- --run --mode generate --output evals/run.local.json
  npm run eval -- --run --mode judge --output evals/judge.local.json
  npm run eval -- --summarize evals/run.local.json --annotations evals/annotations.local.json --output evals/labeled.local.json
选项：
  --run                                 显式执行真实模型
  --validate-only                       仅校验数据集和配置（默认）
  --mode generate|judge                 生成对比或评审固定候选稿
  --variants single,dual,guarded        选择配置；judge 仅 dual/guarded
  --dataset <path>                      UTF-8 JSON 数据集
  --limit <n>                           仅选前 n 例
  --chunk-size <n>                      默认 2000
  --max-attempts <n>                    默认 3
  --max-concurrency <n>                 最大并发模型请求数（默认 ${DEFAULT_MAX_CONCURRENCY}）
  --min-request-interval <ms>           两次模型请求最小间隔毫秒（默认 ${DEFAULT_MIN_REQUEST_INTERVAL_MS}）
  --provider/--model <id>               润色模型
  --review-provider/--review-model <id> 评审模型
  --output <path>                       保存 JSON 报告
  --annotations <path>                  人工标注 JSON 数组
  --summarize <path>                    离线合并人工标注并统计`;

function normPath(p: string): string {
  const abs = resolve(p);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

export async function runEvaluationCli(argv: string[], dependencies?: EvaluationDependencies): Promise<number> {
  const args = parseEvaluationArgs(argv);
  if (args.help) {
    console.log(HELP);
    return 0;
  }
  if (args.output) {
    const dest = normPath(args.output);
    for (const src of [args.summarize ?? args.dataset, args.annotations]) {
      if (src && dest === normPath(src)) {
        throw new Error("--output 不得覆盖 dataset、annotations 或 summarize 输入文件。");
      }
    }
  }

  const annotations = args.annotations ? JSON.parse(await readFile(resolve(args.annotations), "utf8")) : [];
  let report: Record<string, unknown> & { records: EvaluationRecord[] };
  if (args.summarize) {
    const previous = JSON.parse(await readFile(resolve(args.summarize), "utf8"));
    if (previous.schemaVersion !== 1 || previous.execution !== "run" || !Array.isArray(previous.records)) {
      throw new Error("待统计文件必须是 schemaVersion:1 的执行报告。");
    }
    const records = applyHumanAnnotations(previous.records, annotations);
    report = { ...previous, records, summary: summarizeEvaluation(records), annotatedAt: new Date().toISOString() };
  } else {
    const raw = await readFile(resolve(args.dataset), "utf8");
    const dataset: unknown = JSON.parse(raw);
    validateDataset(dataset);
    const selected = args.limit ? dataset.slice(0, args.limit) : dataset;
    const result = await evaluateDataset(
      selected,
      {
        run: args.run,
        mode: args.mode,
        variants: args.variants,
        maxAttempts: args.maxAttempts,
        chunkSize: args.chunkSize,
        maxConcurrency: args.maxConcurrency,
        minRequestIntervalMs: args.minRequestIntervalMs,
        annotations,
      },
      dependencies ?? {
        resolveOptions: async () => {
          await import("dotenv/config");
          const { resolveModelConfig, parseThinkingLevel } = await import("./models.js");
          const polish = await resolveModelConfig({ provider: args.provider, modelId: args.model });
          const reviewProvider = args.reviewProvider ?? process.env.REVIEW_PROVIDER;
          const reviewModelId = args.reviewModel ?? process.env.REVIEW_MODEL;
          const reviewThinkingLevel = process.env.REVIEW_THINKING_LEVEL
            ? parseThinkingLevel(process.env.REVIEW_THINKING_LEVEL)
            : polish.thinkingLevel;
          const review =
            reviewProvider || reviewModelId
              ? await resolveModelConfig({ provider: reviewProvider, modelId: reviewModelId, thinkingLevel: reviewThinkingLevel })
              : polish;
          return { ...polish, reviewModels: review.models, reviewModel: review.model, reviewThinkingLevel };
        },
      },
    );
    report = { ...result, dataset: { path: resolve(args.dataset), totalCases: dataset.length, selectedCases: selected.length } };
  }

  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (args.output) await writeFile(resolve(args.output), json, "utf8");
  else process.stdout.write(json);
  return report.records.some((record) => record.error) ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runEvaluationCli(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
