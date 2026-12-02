import {
  Agent,
  type AgentEvent,
  type AgentLoopTurnUpdate,
  type AgentMessage,
  type FinishTurn,
  type PrepareNextTurnContext,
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
import {
  DEFAULT_CHUNK_SIZE,
  extractTailContext,
  parseChunkSize,
  splitTranscriptIntoChunks,
  type TextChunk,
} from "./chunker.js";
import type { GlossaryEntry } from "./glossary.js";
import { runFidelityChecks, type FidelityCheckReport } from "./guardrails.js";
import {
  createRateLimitedStreamFn,
  resolveRequestLimiter,
  type RequestLimiter,
} from "./limiter.js";
import {
  buildPolishUserPrompt,
  buildRevisionUserPrompt,
  composePolisherSystemPrompt,
  POLISHER_SYSTEM_PROMPT,
} from "./prompts.js";
import { reviewPolishDraft, type ReviewResult } from "./reviewer.js";
import { resolveInjectedSkills, type PolishSkill } from "./skills.js";

export type { FidelityCheckReport } from "./guardrails.js";
export type { GlossaryEntry } from "./glossary.js";
export type { ReviewResult } from "./prompts.js";
export { DEFAULT_CHUNK_SIZE, parseChunkSize } from "./chunker.js";
export {
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MIN_REQUEST_INTERVAL_MS,
  getDefaultRequestLimiter,
  parseMaxConcurrency,
  parseMinRequestIntervalMs,
  RequestLimiter,
  resetDefaultRequestLimiter,
  resolveRequestLimiter,
  type RequestLimiterOptions,
  type RequestLimiterStats,
} from "./limiter.js";

export const DEFAULT_MAX_ATTEMPTS = 3;

export class TruncatedOutputError extends Error {
  constructor(readonly stage: "polish" | "review", readonly chunkIndex?: number, readonly attempt?: number) {
    super(`${stage === "polish" ? "润色" : "评审"}输出被截断 (length)。请减小分块或提高输出上限后重试。`);
    this.name = "TruncatedOutputError";
  }
}

export interface PolisherAgentOptions {
  models: Models;
  model: Model<Api>;
  skills?: readonly PolishSkill[];
  glossary?: readonly GlossaryEntry[];
  systemPrompt?: string;
  thinkingLevel?: ThinkingLevel;
  limiter?: RequestLimiter;
  maxConcurrency?: number;
  minRequestIntervalMs?: number;
  finishTurn?: FinishTurn;
  prepareNextTurnWithContext?: (
    context: PrepareNextTurnContext,
    signal?: AbortSignal,
  ) => Promise<AgentLoopTurnUpdate | undefined> | AgentLoopTurnUpdate | undefined;
  onTextDelta?: (delta: string) => void;
  onEvent?: (event: AgentEvent) => void;
}

export interface PolishRound {
  attempt: number;
  draftText: string;
  usage?: Usage;
  fidelityChecks?: FidelityCheckReport;
  review?: ReviewResult;
  reviewUsage?: Usage;
}

export interface ChunkPolishResult {
  chunkIndex: number;
  originalText: string;
  polishedText: string;
  attempts: number;
  passed: boolean;
  review?: ReviewResult;
  rounds: PolishRound[];
  usage?: Usage;
  messages: AgentMessage[];
}

export type PolishLoopEvent =
  | { type: "polish_start"; attempt: number; maxAttempts: number; chunkIndex?: number; chunkCount?: number }
  | { type: "polish_complete"; attempt: number; draftText: string; chunkIndex?: number; chunkCount?: number }
  | { type: "review_start"; attempt: number; fidelityChecks?: FidelityCheckReport; chunkIndex?: number; chunkCount?: number }
  | { type: "review_complete"; attempt: number; review: ReviewResult; chunkIndex?: number; chunkCount?: number }
  | { type: "retry_scheduled"; nextAttempt: number; maxAttempts: number; review: ReviewResult; chunkIndex?: number; chunkCount?: number };

export interface PolishTextOptions extends Omit<PolisherAgentOptions, "finishTurn" | "prepareNextTurnWithContext"> {
  skillNames?: readonly string[];
  skillsDir?: string;
  chunkSize?: number;
  enableGuardrails?: boolean;
  review?: boolean;
  signal?: AbortSignal;
  maxAttempts?: number;
  reviewModels?: Models;
  reviewModel?: Model<Api>;
  reviewThinkingLevel?: ThinkingLevel;
  reviewSystemPrompt?: string;
  onReviewEvent?: (event: AgentEvent) => void;
  onLoopEvent?: (event: PolishLoopEvent) => void;
}

export type PolishStatus = "passed" | "needs_review" | "unreviewed";

export interface PolishResult {
  status: PolishStatus;
  originalText: string;
  polishedText: string;
  provider: string;
  modelId: string;
  appliedSkills: string[];
  glossaryCount: number;
  attempts: number;
  reviewEnabled: boolean;
  passed: boolean;
  review?: ReviewResult;
  chunks: ChunkPolishResult[];
  failedChunks: ChunkPolishResult[];
  rounds: PolishRound[];
  usage?: Usage;
  messages: AgentMessage[];
}

export function parseMaxAttempts(raw: number | string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_MAX_ATTEMPTS;
  const value = typeof raw === "number" ? raw : Number(raw.trim());
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`无效的最大轮次 "${raw}"，必须为大于等于 1 的整数。`);
  }
  return value;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const error = new Error("润色任务已取消。", { cause: signal.reason });
    error.name = "AbortError";
    throw error;
  }
}

function assertCompleteOutput(message: AssistantMessage, chunkIndex?: number, attempt?: number): void {
  if (message.stopReason === "length") throw new TruncatedOutputError("polish", chunkIndex, attempt);
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    throw new Error(message.errorMessage ?? `润色任务异常终止 (${message.stopReason})`);
  }
}

export function createPolisherAgent(options: PolisherAgentOptions): Agent {
  const limiter = resolveRequestLimiter({
    limiter: options.limiter,
    maxConcurrency: options.maxConcurrency,
    minRequestIntervalMs: options.minRequestIntervalMs,
  });

  const agent = new Agent({
    initialState: {
      systemPrompt: composePolisherSystemPrompt(
        options.skills ?? [],
        options.systemPrompt ?? POLISHER_SYSTEM_PROMPT,
        options.glossary ?? [],
      ),
      model: options.model,
      thinkingLevel: options.thinkingLevel ?? "off",
      tools: [],
    },
    streamFn: createRateLimitedStreamFn(options.models.streamSimple.bind(options.models), limiter),
    finishTurn: options.finishTurn,
    prepareNextTurnWithContext: options.prepareNextTurnWithContext,
  });

  if (options.onTextDelta || options.onEvent) {
    agent.subscribe((event) => {
      options.onEvent?.(event);
      if (
        options.onTextDelta &&
        event.type === "message_update" &&
        event.assistantMessageEvent.type === "text_delta"
      ) {
        options.onTextDelta(event.assistantMessageEvent.delta);
      }
    });
  }
  return agent;
}

export async function polishText(
  inputText: string,
  options: PolishTextOptions,
): Promise<PolishResult> {
  throwIfAborted(options.signal);
  const trimmed = inputText.trim();
  if (!trimmed) throw new Error("输入文本不能为空。");

  const reviewEnabled = options.review ?? true;
  const enableGuardrails = options.enableGuardrails ?? true;
  const maxAttempts = reviewEnabled ? parseMaxAttempts(options.maxAttempts) : 1;
  const chunkSize = parseChunkSize(options.chunkSize ?? DEFAULT_CHUNK_SIZE);
  const resolvedSkills = await resolveInjectedSkills(options);
  const glossary = options.glossary ?? [];
  const limiter = resolveRequestLimiter({
    limiter: options.limiter,
    maxConcurrency: options.maxConcurrency,
    minRequestIntervalMs: options.minRequestIntervalMs,
  });

  const textChunks = splitTranscriptIntoChunks(trimmed, { maxChunkChars: chunkSize });
  const chunkResults: ChunkPolishResult[] = [];
  let previousContext: string | undefined;

  for (let i = 0; i < textChunks.length; i++) {
    throwIfAborted(options.signal);
    const chunk = textChunks[i];
    if (!reviewEnabled && i > 0 && options.onTextDelta) {
      options.onTextDelta("\n\n");
    }

    const chunkResult = await polishSingleChunk(chunk, {
      options,
      resolvedSkills,
      glossary,
      limiter,
      previousContext: i > 0 ? previousContext : undefined,
      reviewEnabled,
      enableGuardrails,
      maxAttempts,
    });
    chunkResults.push(chunkResult);
    previousContext = extractTailContext(
      reviewEnabled && chunkResult.passed ? chunkResult.polishedText : chunkResult.originalText,
    );
  }

  const allRounds = chunkResults.flatMap((chunk) => chunk.rounds);
  const failedChunks = chunkResults.filter((chunk) => !chunk.passed);
  const passed = reviewEnabled ? failedChunks.length === 0 : true;
  const lastChunk = chunkResults.at(-1);

  return {
    originalText: trimmed,
    polishedText: chunkResults.map((chunk) => chunk.polishedText).join("\n\n"),
    provider: options.model.provider,
    modelId: options.model.id,
    appliedSkills: resolvedSkills.map((skill) => skill.name),
    glossaryCount: glossary.length,
    attempts: allRounds.length,
    reviewEnabled,
    status: !reviewEnabled ? "unreviewed" : passed ? "passed" : "needs_review",
    passed,
    review: lastChunk?.review,
    chunks: chunkResults,
    failedChunks,
    rounds: allRounds,
    usage: lastChunk?.usage,
    messages: chunkResults.flatMap((chunk) => chunk.messages),
  };
}

interface SingleChunkParams {
  options: PolishTextOptions;
  resolvedSkills: readonly PolishSkill[];
  glossary: readonly GlossaryEntry[];
  limiter: RequestLimiter;
  previousContext?: string;
  reviewEnabled: boolean;
  enableGuardrails: boolean;
  maxAttempts: number;
}

async function polishSingleChunk(chunk: TextChunk, params: SingleChunkParams): Promise<ChunkPolishResult> {
  const { options, resolvedSkills, glossary, limiter, previousContext, reviewEnabled, enableGuardrails, maxAttempts } = params;
  const chunkMeta = { chunkIndex: chunk.index, chunkCount: chunk.total };
  const rounds: PolishRound[] = [];
  let currentAttempt = 0;
  let pendingRevision: { review: ReviewResult; attempt: number } | undefined;
  let loopError: Error | undefined;

  const finishTurn: FinishTurn | undefined = reviewEnabled
    ? async (turn, signal) => {
        if (turn.message.stopReason === "error" || turn.message.stopReason === "aborted") return;
        const attempt = currentAttempt || rounds.length + 1;
        try {
          assertCompleteOutput(turn.message, chunk.index, attempt);
          throwIfAborted(options.signal);
        } catch (error) {
          loopError = error instanceof Error ? error : new Error(String(error));
          return { action: "end" };
        }
        const draftText = contentText(turn.message.content).trim();
        if (!draftText) {
          loopError = new Error("模型返回内容为空，未生成润色文本。");
          return { action: "end" };
        }

        options.onLoopEvent?.({ type: "polish_complete", attempt, draftText, ...chunkMeta });
        const fidelityChecks = enableGuardrails
          ? runFidelityChecks(chunk.text, draftText, { previousContext, glossary })
          : undefined;
        const round: PolishRound = { attempt, draftText, usage: turn.message.usage, fidelityChecks };
        rounds.push(round);
        options.onLoopEvent?.({ type: "review_start", attempt, fidelityChecks, ...chunkMeta });

        try {
          const { review, usage: reviewUsage } = await reviewPolishDraft(chunk.text, draftText, {
            models: options.reviewModels ?? options.models,
            model: options.reviewModel ?? options.model,
            skills: resolvedSkills,
            glossary,
            previousContext,
            fidelityChecks,
            chunkIndex: chunk.index,
            chunkCount: chunk.total,
            systemPrompt: options.reviewSystemPrompt,
            thinkingLevel: options.reviewThinkingLevel ?? options.thinkingLevel,
            attempt,
            limiter,
            signal: options.signal && signal ? AbortSignal.any([options.signal, signal]) : options.signal ?? signal,
            onEvent: options.onReviewEvent,
          });
          round.review = review;
          round.reviewUsage = reviewUsage;
          options.onLoopEvent?.({ type: "review_complete", attempt, review, ...chunkMeta });
          if (review.passed || attempt >= maxAttempts) return { action: "end" };
          pendingRevision = { review, attempt };
          options.onLoopEvent?.({ type: "retry_scheduled", nextAttempt: attempt + 1, maxAttempts, review, ...chunkMeta });
          return { action: "continue" };
        } catch (error) {
          loopError = error instanceof Error ? error : new Error(String(error));
          return { action: "end" };
        }
      }
    : undefined;

  const prepareNextTurnWithContext = reviewEnabled
    ? async (): Promise<AgentLoopTurnUpdate | undefined> => {
        if (!pendingRevision) return undefined;
        const { review, attempt } = pendingRevision;
        pendingRevision = undefined;
        return {
          messages: [{ role: "user", content: buildRevisionUserPrompt(review, attempt, chunk.text), timestamp: Date.now() }],
        };
      }
    : undefined;

  const agent = createPolisherAgent({
    models: options.models,
    model: options.model,
    skills: resolvedSkills,
    glossary,
    systemPrompt: options.systemPrompt,
    thinkingLevel: options.thinkingLevel,
    limiter,
    finishTurn,
    prepareNextTurnWithContext,
    onTextDelta: options.onTextDelta,
    onEvent: (event) => {
      if (event.type === "turn_start") {
        currentAttempt += 1;
        options.onLoopEvent?.({ type: "polish_start", attempt: currentAttempt, maxAttempts, ...chunkMeta });
      }
      options.onEvent?.(event);
    },
  });

  const onAbort = () => agent.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await agent.prompt(
      buildPolishUserPrompt(chunk.text, {
        previousContext,
        chunkIndex: chunk.index,
        chunkCount: chunk.total,
      }),
    );
    throwIfAborted(options.signal);
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
  }

  if (loopError) throw loopError;

  const assistantMessage = [...agent.state.messages]
    .reverse()
    .find((msg): msg is AssistantMessage => msg.role === "assistant");
  if (!assistantMessage) throw new Error(agent.state.errorMessage ?? "模型未返回任何响应。");
  assertCompleteOutput(assistantMessage, chunk.index, currentAttempt || 1);

  const polishedText = contentText(assistantMessage.content).trim();
  if (!polishedText) throw new Error("模型返回内容为空，未生成润色文本。");

  if (!reviewEnabled) {
    options.onLoopEvent?.({ type: "polish_complete", attempt: 1, draftText: polishedText, ...chunkMeta });
    rounds.push({ attempt: 1, draftText: polishedText, usage: assistantMessage.usage });
  }

  const finalReview = rounds.at(-1)?.review;
  return {
    chunkIndex: chunk.index,
    originalText: chunk.text,
    polishedText,
    attempts: rounds.length,
    passed: reviewEnabled ? Boolean(finalReview?.passed) : true,
    review: finalReview,
    rounds,
    usage: assistantMessage.usage,
    messages: [...agent.state.messages],
  };
}
