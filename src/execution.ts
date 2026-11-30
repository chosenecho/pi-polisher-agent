import type { Agent } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";

/** 模型截断属于执行失败，不是语义评审不通过。 */
export class TruncatedOutputError extends Error {
  constructor(readonly stage: "polish" | "review", readonly chunkIndex?: number, readonly attempt?: number) {
    super(`${stage === "polish" ? "润色" : "评审"}输出被截断 (length)${chunkIndex ? `，分块 ${chunkIndex}` : ""}${attempt ? `，第 ${attempt} 轮` : ""}。请减小分块或提高模型输出上限后重试。`);
    this.name = "TruncatedOutputError";
  }
}

export function assertCompleteOutput(
  message: AssistantMessage,
  stage: "polish" | "review",
  chunkIndex?: number,
  attempt?: number,
): void {
  if (message.stopReason === "length") throw new TruncatedOutputError(stage, chunkIndex, attempt);
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    throw new Error(message.errorMessage ?? `${stage === "polish" ? "润色" : "评审"}任务异常终止 (${message.stopReason})`);
  }
  if (message.stopReason === "pending" || message.stopReason === "deferred") {
    throw new Error(`模型尚未完成输出 (${message.stopReason})。`);
  }
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const error = new Error("润色任务已取消。", { cause: signal.reason });
    error.name = "AbortError";
    throw error;
  }
}

/** 绑定一次 prompt 的生命周期；完成和异常路径都移除监听。 */
export async function promptWithSignal(agent: Agent, prompt: string, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  const onAbort = () => agent.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await agent.prompt(prompt);
    throwIfAborted(signal);
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}
