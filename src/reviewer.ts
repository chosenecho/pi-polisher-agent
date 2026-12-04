import {
  Agent,
  type AgentLoopTurnUpdate,
  type AgentTool,
  type FinishTurn,
  type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
  contentText,
  type Api,
  type AssistantMessage,
  type Model,
  type Models,
} from "@earendil-works/pi-ai";
import {
  buildReviewContinuationPrompt,
  buildReviewFormatRetryPrompt,
  buildReviewUserPrompt,
  REVIEWER_SYSTEM_PROMPT,
  type ReviewResult,
} from "./prompts.js";

export type { ReviewResult } from "./prompts.js";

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
      if (message.stopReason === "length") {
        throw new Error(lengthHint ? `${label}输出被截断 (length)。${lengthHint}` : `${label}输出被截断 (length)。`);
      }
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        throw new Error(message.errorMessage ?? `${label}任务异常终止 (${message.stopReason})`);
      }
      return message;
    }
  }
  throw new Error(agent.state.errorMessage ?? `${label} Agent 未返回任何响应。`);
}

export const SUBMIT_REVIEW_TOOL_NAME = "submit_review";
export const DEFAULT_REVIEW_MAX_CONTINUATIONS = 3;

export interface ReviewPolishOptions {
  models: Models;
  model: Model<Api>;
  previousContext?: string;
  previousReview?: ReviewResult;
  chunkIndex?: number;
  chunkCount?: number;
  thinkingLevel?: ThinkingLevel;
  attempt?: number;
  maxContinuations?: number;
  signal?: AbortSignal;
}

interface RawReviewPayload {
  passed?: unknown;
  summary?: unknown;
  issues?: unknown;
  suggestions?: unknown;
}

const SUBMIT_REVIEW_SCHEMA = {
  type: "object",
  properties: {
    passed: { type: "boolean", description: "是否通过审校（true 表示达标，false 表示需返工）" },
    summary: { type: "string", description: "一句话审校结论" },
    issues: { type: "array", items: { type: "string" }, description: "未通过时的具体问题清单" },
    suggestions: { type: "array", items: { type: "string" }, description: "给润色员的定点修改建议" },
  },
  required: ["passed", "summary"],
} as const;

function sanitizeStringList(value: unknown): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseOptionalBool(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
  }
  return undefined;
}

export function normalizeReviewResult(raw: RawReviewPayload): ReviewResult {
  const passed = parseOptionalBool(raw.passed);
  if (passed === undefined) {
    throw new Error("评审结果缺少有效的布尔字段 passed。");
  }
  const rawSummary = typeof raw.summary === "string" ? raw.summary.trim() : "";
  const summary = rawSummary || (passed ? "润色质量达标，评审通过。" : "润色质量未达标，需打回修订。");
  const issues = passed ? [] : sanitizeStringList(raw.issues);
  const suggestions = passed ? [] : sanitizeStringList(raw.suggestions);
  if (!passed && issues.length === 0 && suggestions.length === 0) {
    issues.push(summary);
  }
  return { passed, summary, issues, suggestions };
}

export function parseReviewFromText(text: string): ReviewResult {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(`评审 Agent 未调用 ${SUBMIT_REVIEW_TOOL_NAME}，且回复不包含有效 JSON。`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1));
  } catch (error) {
    throw new Error(`评审 Agent 返回的 JSON 无法解析：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("评审 Agent 返回的 JSON 必须是对象结构。");
  }
  return normalizeReviewResult(parsed as RawReviewPayload);
}

function createSubmitReviewTool(
  onSubmit: (review: ReviewResult) => void,
): AgentTool<typeof SUBMIT_REVIEW_SCHEMA, ReviewResult> {
  return {
    name: SUBMIT_REVIEW_TOOL_NAME,
    label: "提交评审结论",
    description: "提交对当前润色稿的评审结论及定点修改建议。",
    parameters: SUBMIT_REVIEW_SCHEMA,
    async execute(_toolCallId, params) {
      const normalized = normalizeReviewResult(params as RawReviewPayload);
      onSubmit(normalized);
      return {
        content: [{ type: "text", text: `评审已提交：${normalized.passed ? "通过" : "不通过"}（${normalized.summary}）` }],
        details: normalized,
        terminate: true,
      };
    },
  };
}

function trySalvageFromToolCalls(content: Array<{ type: string; name?: string; arguments?: unknown }>): ReviewResult | undefined {
  for (const block of content) {
    if (block.type === "toolCall" && block.name === SUBMIT_REVIEW_TOOL_NAME && block.arguments && typeof block.arguments === "object") {
      try {
        return normalizeReviewResult(block.arguments as RawReviewPayload);
      } catch {
        // continue trying
      }
    }
  }
  return undefined;
}

function summarizeAssistantFailure(message: { stopReason: string; content: Array<{ type: string; name?: string; text?: string; arguments?: unknown }> }): string {
  const blockTypes = message.content.map((b) => b.type).join(",") || "empty";
  const textSnippet = contentText(message.content as never).trim().slice(0, 180).replace(/\s+/g, " ");
  const toolSnippet = message.content
    .filter((b) => b.type === "toolCall")
    .map((b) => `${b.name}(${JSON.stringify(b.arguments ?? {}).slice(0, 120)})`)
    .join("; ");
  const parts = [`stopReason=${message.stopReason}`, `blocks=[${blockTypes}]`];
  if (toolSnippet) parts.push(`tools=${toolSnippet}`);
  if (textSnippet) parts.push(`text="${textSnippet}"`);
  return parts.join(", ");
}

export async function reviewPolishDraft(
  originalText: string,
  draftText: string,
  options: ReviewPolishOptions,
): Promise<ReviewResult> {
  const maxContinuations = Math.max(0, options.maxContinuations ?? DEFAULT_REVIEW_MAX_CONTINUATIONS);
  let submittedReview: ReviewResult | undefined;
  let retryCount = 0;
  let pendingPrompt: string | undefined;

  const finishTurn: FinishTurn = async (turn) => {
    if (submittedReview) return { action: "end" };
    const { stopReason } = turn.message;
    if (stopReason === "error" || stopReason === "aborted" || options.signal?.aborted) {
      return { action: "end" };
    }
    const salvaged = trySalvageFromToolCalls(turn.message.content as Array<{ type: string; name?: string; arguments?: unknown }>);
    if (salvaged) {
      submittedReview = salvaged;
      return { action: "end" };
    }
    if (stopReason === "length") {
      if (retryCount >= maxContinuations) {
        return { action: "end" };
      }
      retryCount += 1;
      // If truncated tool calls already injected tool error results, AgentLoop continues automatically.
      if (turn.toolResults.length === 0) {
        pendingPrompt = buildReviewContinuationPrompt();
        return { action: "continue" };
      }
      return undefined;
    }
    if (turn.toolResults.length > 0) {
      if (retryCount >= maxContinuations) {
        return { action: "end" };
      }
      retryCount += 1;
      return undefined;
    }
    try {
      submittedReview = parseReviewFromText(contentText(turn.message.content));
      return { action: "end" };
    } catch {
      if (retryCount >= maxContinuations) {
        return { action: "end" };
      }
      retryCount += 1;
      pendingPrompt = buildReviewFormatRetryPrompt();
      return { action: "continue" };
    }
  };

  const prepareNextTurnWithContext = async (): Promise<AgentLoopTurnUpdate | undefined> => {
    if (!pendingPrompt) return undefined;
    const content = pendingPrompt;
    pendingPrompt = undefined;
    return {
      messages: [
        { role: "user", content, timestamp: Date.now() },
      ],
    };
  };

  const reviewerAgent = new Agent({
    initialState: {
      systemPrompt: REVIEWER_SYSTEM_PROMPT,
      model: options.model,
      thinkingLevel: options.thinkingLevel ?? "off",
      tools: [createSubmitReviewTool((review) => { submittedReview = review; })],
    },
    streamFn: options.models.streamSimple.bind(options.models),
    finishTurn,
    prepareNextTurnWithContext,
  });

  const lastAssistant = await runAgentPrompt(
    reviewerAgent,
    buildReviewUserPrompt(originalText, draftText, options.attempt ?? 1, {
      previousContext: options.previousContext,
      previousReview: options.previousReview,
      chunkIndex: options.chunkIndex,
      chunkCount: options.chunkCount,
    }),
    { label: "评审", signal: options.signal },
  );

  if (submittedReview) return submittedReview;
  try {
    return parseReviewFromText(contentText(lastAssistant.content));
  } catch (error) {
    const base = error instanceof Error ? error.message : String(error);
    const diag = summarizeAssistantFailure(lastAssistant as never);
    throw new Error(`${base} [${diag}]`);
  }
}
