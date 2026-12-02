import {
  Agent,
  type AgentEvent,
  type AgentMessage,
  type AgentTool,
  type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
  contentText,
  type Api,
  type AssistantMessage,
  type Model,
  type Models,
  type Usage,
} from "@earendil-works/pi-ai";
import type { GlossaryEntry } from "./glossary.js";
import type { FidelityCheckReport } from "./guardrails.js";
import {
  createRateLimitedStreamFn,
  resolveRequestLimiter,
  type RequestLimiter,
} from "./limiter.js";
import {
  buildReviewUserPrompt,
  composeReviewerSystemPrompt,
  REVIEWER_SYSTEM_PROMPT,
  type ReviewResult,
} from "./prompts.js";
import type { PolishSkill } from "./skills.js";

export type { ReviewResult } from "./prompts.js";

export const SUBMIT_REVIEW_TOOL_NAME = "submit_review";

export interface ReviewPolishOptions {
  models: Models;
  model: Model<Api>;
  skills?: readonly PolishSkill[];
  glossary?: readonly GlossaryEntry[];
  previousContext?: string;
  fidelityChecks?: FidelityCheckReport;
  chunkIndex?: number;
  chunkCount?: number;
  systemPrompt?: string;
  thinkingLevel?: ThinkingLevel;
  attempt?: number;
  limiter?: RequestLimiter;
  maxConcurrency?: number;
  minRequestIntervalMs?: number;
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
}

export interface ReviewPolishOutput {
  review: ReviewResult;
  usage?: Usage;
  messages: AgentMessage[];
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
    passed: { type: "boolean", description: "评审是否通过" },
    summary: { type: "string", description: "一句话审校结论" },
    issues: { type: "array", items: { type: "string" }, description: "未通过时的具体问题清单" },
    suggestions: { type: "array", items: { type: "string" }, description: "给润色员的定点修改建议" },
  },
  required: ["passed", "summary"],
  additionalProperties: false,
} as const;

function sanitizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function normalizeReviewResult(raw: RawReviewPayload): ReviewResult {
  if (typeof raw.passed !== "boolean") {
    throw new Error("评审结果缺少有效的布尔字段 passed。");
  }
  const passed = raw.passed;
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

export function createSubmitReviewTool(
  onSubmit: (review: ReviewResult) => void,
): AgentTool<typeof SUBMIT_REVIEW_SCHEMA, ReviewResult> {
  return {
    name: SUBMIT_REVIEW_TOOL_NAME,
    label: "提交评审结论",
    description: "提交对当前润色稿的二元评审结论（通过或不通过）及定点返工意见。",
    parameters: SUBMIT_REVIEW_SCHEMA,
    async execute(_toolCallId, params) {
      const normalized = normalizeReviewResult(params as RawReviewPayload);
      onSubmit(normalized);
      return {
        content: [
          {
            type: "text",
            text: normalized.passed
              ? `评审已提交：通过（${normalized.summary}）`
              : `评审已提交：不通过（${normalized.summary}）`,
          },
        ],
        details: normalized,
        terminate: true,
      };
    },
  };
}

export async function reviewPolishDraft(
  originalText: string,
  draftText: string,
  options: ReviewPolishOptions,
): Promise<ReviewPolishOutput> {
  if (options.signal?.aborted) {
    const error = new Error("评审任务已取消。", { cause: options.signal.reason });
    error.name = "AbortError";
    throw error;
  }

  let submittedReview: ReviewResult | undefined;
  const submitReviewTool = createSubmitReviewTool((review) => {
    submittedReview = review;
  });

  const limiter = resolveRequestLimiter({
    limiter: options.limiter,
    maxConcurrency: options.maxConcurrency,
    minRequestIntervalMs: options.minRequestIntervalMs,
  });

  const reviewerAgent = new Agent({
    initialState: {
      systemPrompt: composeReviewerSystemPrompt(
        options.skills ?? [],
        options.systemPrompt ?? REVIEWER_SYSTEM_PROMPT,
        options.glossary ?? [],
      ),
      model: options.model,
      thinkingLevel: options.thinkingLevel ?? "off",
      tools: [submitReviewTool],
    },
    streamFn: createRateLimitedStreamFn(options.models.streamSimple.bind(options.models), limiter),
  });

  if (options.onEvent) {
    reviewerAgent.subscribe((event) => options.onEvent?.(event));
  }

  const onAbort = () => reviewerAgent.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await reviewerAgent.prompt(
      buildReviewUserPrompt(originalText, draftText, options.attempt ?? 1, {
        previousContext: options.previousContext,
        fidelityChecks: options.fidelityChecks,
        chunkIndex: options.chunkIndex,
        chunkCount: options.chunkCount,
      }),
    );
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
  }

  const lastAssistant = [...reviewerAgent.state.messages]
    .reverse()
    .find((msg): msg is AssistantMessage => msg.role === "assistant");
  if (!lastAssistant) {
    throw new Error(reviewerAgent.state.errorMessage ?? "评审 Agent 未返回任何响应。");
  }
  if (lastAssistant.stopReason === "length") {
    throw new Error("评审输出被截断 (length)。");
  }
  if (lastAssistant.stopReason === "error" || lastAssistant.stopReason === "aborted") {
    throw new Error(lastAssistant.errorMessage ?? `评审任务异常终止 (${lastAssistant.stopReason})`);
  }

  const review = submittedReview ?? parseReviewFromText(contentText(lastAssistant.content));
  return {
    review,
    usage: lastAssistant.usage,
    messages: [...reviewerAgent.state.messages],
  };
}
