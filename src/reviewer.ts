import type { ModelThinkingLevel as ThinkingLevel } from "@earendil-works/pi-ai";
import { contentText, type Api, type AssistantMessage, type Context, type Model, type Models } from "@earendil-works/pi-ai";
import {
  buildReviewContinuationPrompt,
  buildReviewFormatRetryPrompt,
  buildReviewUserPrompt,
  REVIEWER_SYSTEM_PROMPT,
  type ReviewResult,
} from "./prompts.js";

export type { ReviewResult } from "./prompts.js";

export function throwIfAborted(signal: AbortSignal | undefined, label: string): void {
  if (signal?.aborted) {
    const error = new Error(`${label}任务已取消。`, { cause: signal.reason });
    error.name = "AbortError";
    throw error;
  }
}

type SessionOptions = Pick<ReviewPolishOptions, "model" | "models" | "signal" | "thinkingLevel">;

export function conversation(options: SessionOptions, label: string, systemPrompt: string, tools?: Context["tools"]) {
  const { models, model, signal, thinkingLevel } = options;
  const messages: Context["messages"] = [];
  return async (prompt: string): Promise<AssistantMessage> => {
    throwIfAborted(signal, label);
    messages.push({ role: "user", content: prompt, timestamp: Date.now() });
    const stream = models.streamSimple(model, { systemPrompt, messages: [...messages], tools }, {
      signal, reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
    });
    const message = await stream.result();
    throwIfAborted(signal, label);
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      throw new Error(message.errorMessage || label + "任务异常终止");
    }
    if (!tools && (message.stopReason === "toolUse" || message.content.some(b => b.type === "toolCall"))) {
      throw new Error(label + "收到未请求的工具调用。");
    }
    if (/Inappropriate input\/output rejected for security reasons[.。]?\s*$/i.test(contentText(message.content))) {
      throw new Error(label + "响应被上游拒绝，未完成的内容已隔离，请人工核对。");
    }
    messages.push(message);
    // Every tool invocation needs a matching response before a follow-up turn.
    for (const block of message.content) {
      if (block.type === "toolCall") messages.push({
        role: "toolResult", toolCallId: block.id, toolName: block.name, timestamp: Date.now(),
        content: [{ type: "text", text: "请按要求重新提交。" }],
        isError: true,
      });
    }
    return message;
  };
}

export const SUBMIT_REVIEW_TOOL_NAME = "submit_review";
export const DEFAULT_REVIEW_MAX_CONTINUATIONS = 3;

export interface ReviewPolishOptions {
  reviewerPrompt?: string;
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

const submitReview = {
  name: SUBMIT_REVIEW_TOOL_NAME,
  description: "提交对当前润色稿的审校结论及定点修改建议。",
  parameters: SUBMIT_REVIEW_SCHEMA,
};

export async function reviewPolishDraft(
  originalText: string, draftText: string, options: ReviewPolishOptions,
): Promise<ReviewResult> {
  const ask = conversation(options, "评审", options.reviewerPrompt ?? REVIEWER_SYSTEM_PROMPT, [submitReview]);
  const limit = Math.max(0, options.maxContinuations ?? DEFAULT_REVIEW_MAX_CONTINUATIONS);
  let prompt = buildReviewUserPrompt(originalText, draftText, options.attempt, options);
  for (let n = 0; ; n++) {
    const message = await ask(prompt);
    if (message.stopReason === "length") {
      if (n >= limit) throw new Error("评审输出被截断 (length)。");
      prompt = buildReviewContinuationPrompt();
      continue;
    }
    try {
      const calls = message.content.filter(b => b.type === "toolCall");
      if (calls.length && (calls.length !== 1 || calls[0].name !== SUBMIT_REVIEW_TOOL_NAME)) throw new Error("评审工具调用无效或重复。");
      return calls.length ? normalizeReviewResult(calls[0].arguments) : parseReviewFromText(contentText(message.content));
    } catch (error) {
      if (n >= limit) throw error;
      prompt = buildReviewFormatRetryPrompt();
    }
  }
}
