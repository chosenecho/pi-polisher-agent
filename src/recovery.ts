import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { sha256Text, writeFileAtomic } from "./store.js";
import { isTransientErrorMessage } from "./retry.js";
import type { ChunkPolishResult, PolishResult, PolishTextOptions } from "./workflow.js";

export async function checkpoint(path: string, key: string, force: boolean) {
  let prefix: ChunkPolishResult[] = [];
  if (force) await rm(path, { force: true });
  else if (existsSync(path)) {
    const raw = await readFile(path, "utf8");
    try {
      const saved = JSON.parse(raw);
      if (Array.isArray(saved?.chunks) && saved.digest === sha256Text(key + JSON.stringify(saved.chunks))) {
        prefix = saved.chunks;
      }
    } catch {
      // A partial or corrupt checkpoint is never a reason to skip work.
    }
  }
  return {
    prefix,
    save: (chunks: ChunkPolishResult[]) => writeFileAtomic(path, JSON.stringify({
      chunks, digest: sha256Text(key + JSON.stringify(chunks)),
    })),
  };
}

type Resume = NonNullable<PolishTextOptions["checkpoint"]>;

export async function recoverPart(
  path: string, key: string, signal: AbortSignal,
  generate: (progress: Resume, round: number) => Promise<PolishResult>,
  onRestart: (info: { round: number; approved: number }) => void,
  force = false,
) {
  for (let round = 1; ; round++) {
    signal.throwIfAborted();
    const progress = await checkpoint(path, key, force && round === 1);
    signal.throwIfAborted();
    if (round > 1) onRestart({ round, approved: progress.prefix.length });
    try {
      return await generate(progress, round);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const retryable = isTransientErrorMessage(message) || /^(润色|评审)输出被截断/.test(message);
      if (!retryable || round >= 3 || signal.aborted) throw error;
    }
  }
}
