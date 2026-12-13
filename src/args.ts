import { parseArgs } from "node:util";
import { faithfulOptions } from "./prompts.js";
import { parseThinkingLevel } from "./models.js";
import { parseChunkSize, parseMaxAttempts } from "./workflow.js";

function positiveInt(value: string | undefined, flag: string) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`无效的 ${flag} "${value}"，必须为正整数。`);
  return n;
}

const string = { type: "string" } as const;
const flag = { type: "boolean", default: false } as const;
const common = {
  faithful: flag,
  help: { ...flag, short: "h" },
  model: { ...string, short: "m" },
  provider: { ...string, short: "p" },
  thinking: { ...string, short: "t" },
  "max-attempts": string, "chunk-size": string,
} as const;

function settings(values: {faithful:boolean; thinking?:string; "max-attempts"?:string; "chunk-size"?:string}) {
  return {
    profile: values.faithful ? faithfulOptions : undefined,
    thinking: values.thinking === undefined ? undefined : parseThinkingLevel(values.thinking),
    maxAttempts: parseMaxAttempts(values["max-attempts"]),
    chunkSize: parseChunkSize(values["chunk-size"]),
  };
}

export function parseSingleArgs(args: string[]) {
  const {values,positionals} = parseArgs({args,allowPositionals:true,options:{
    ...common, file: {...string,short:"f"}, output: {...string,short:"o"},
  }});
  return {...values,...settings(values),text:positionals.join(" ")};
}

export function parseBatchArgs(argv: string[]) {
  const command = argv[0] === "status" ? "status" : "run";
  const args = argv[0] === command ? argv.slice(1) : argv;
  const {values} = parseArgs({args,options:{
    ...common, db: string, input: string, group: {...string,multiple:true},
    concurrency: string, limit: string, "video-id": string, force: flag,
    "dry-run": flag, "approved-only": flag, "resume-chunks": flag, recover: flag,
  }});
  return {
    ...values, ...settings(values), command, dbPath: values.db ?? ".data/state.db",
    inputDir: values.input, groups: values.group ?? [], videoId: values["video-id"],
    dryRun: values["dry-run"], approvedOnly: values["approved-only"],
    resumeChunks: values.recover || values["resume-chunks"],
    concurrency: positiveInt(values.concurrency, "--concurrency") ?? 4,
    limit: positiveInt(values.limit, "--limit"),
  };
}
