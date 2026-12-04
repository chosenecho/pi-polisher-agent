import type { Agent } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";

export interface RunAgentPromptOptions {
  label: string;
  signal?: AbortSignal;
  lengthHint?: string;
}

export function throwIfAborted(signal: AbortSignal | undefined, label: string): void {
  if (signal?.aborted) {
    const error = new Error(`${label}任务已取消。`, { cause: signal.reason });
    error.name = "AbortError";
    throw error;
  }
}

function assertCompleteOutput(message: AssistantMessage, label: string, lengthHint?: string): void {
  if (message.stopReason === "length") {
    throw new Error(lengthHint ? `${label}输出被截断 (length)。${lengthHint}` : `${label}输出被截断 (length)。`);
  }
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    throw new Error(message.errorMessage ?? `${label}任务异常终止 (${message.stopReason})`);
  }
}

export async function runAgentPrompt(
  agent: Agent,
  prompt: string,
  options: RunAgentPromptOptions,
): Promise<AssistantMessage> {
  const { label, signal, lengthHint } = options;
  throwIfAborted(signal, label);

  const onAbort = () => agent.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await agent.prompt(prompt);
    throwIfAborted(signal, label);
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }

  for (let i = agent.state.messages.length - 1; i >= 0; i--) {
    const message = agent.state.messages[i];
    if (message.role === "assistant") {
      assertCompleteOutput(message, label, lengthHint);
      return message;
    }
  }
  throw new Error(agent.state.errorMessage ?? `${label} Agent 未返回任何响应。`);
}
