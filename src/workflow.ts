import {
  Agent,
  type AgentLoopTurnUpdate,
  type FinishTurn,
  type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
  contentText,
  type Api,
  type Model,
  type Models,
} from "@earendil-works/pi-ai";
import { runAgentPrompt, throwIfAborted } from "./agent.js";
import {
  extractTailContext,
  splitTranscriptIntoChunks,
  type TextChunk,
} from "./chunker.js";
import {
  buildContinuationUserPrompt,
  buildPolishUserPrompt,
  buildRevisionUserPrompt,
  POLISHER_SYSTEM_PROMPT,
  type ReviewResult,
} from "./prompts.js";
import { reviewPolishDraft } from "./reviewer.js";

export type { ReviewResult } from "./prompts.js";
export { DEFAULT_CHUNK_SIZE, parseChunkSize } from "./chunker.js";

export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_MAX_CONTINUATIONS = 3;

export interface ChunkPolishResult {
  chunkIndex: number;
  originalText: string;
  polishedText: string;
  attempts: number;
  passed: boolean;
  review: ReviewResult;
}

export type PolishLoopEvent =
  | { type: "polish_start"; attempt: number; maxAttempts: number; chunkIndex: number; chunkCount: number }
  | { type: "continue_scheduled"; attempt: number; continuation: number; maxContinuations: number; chunkIndex: number; chunkCount: number }
  | { type: "review_start"; attempt: number; chunkIndex: number; chunkCount: number }
  | { type: "review_complete"; attempt: number; review: ReviewResult; chunkIndex: number; chunkCount: number }
  | { type: "retry_scheduled"; nextAttempt: number; maxAttempts: number; review: ReviewResult; chunkIndex: number; chunkCount: number };

export interface PolishTextOptions {
  models: Models;
  model: Model<Api>;
  thinkingLevel?: ThinkingLevel;
  chunkSize?: number;
  maxAttempts?: number;
  maxContinuations?: number;
  signal?: AbortSignal;
  onLoopEvent?: (event: PolishLoopEvent) => void;
}

export interface PolishResult {
  polishedText: string;
  passed: boolean;
  attempts: number;
  chunks: ChunkPolishResult[];
}

export function parseMaxAttempts(raw: number | string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_MAX_ATTEMPTS;
  const value = typeof raw === "number" ? raw : Number(raw.trim());
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`无效的最大轮次 "${raw}"，必须为大于等于 1 的整数。`);
  }
  return value;
}

export function stitchContinuation(accumulated: string, segment: string): string {
  if (!accumulated) return segment.trimStart();
  if (!segment) return accumulated;

  const cleanSeg = segment.replace(/^[ \t]+/, "");
  const maxOverlap = Math.min(60, accumulated.length, cleanSeg.length);
  for (let len = maxOverlap; len >= 4; len--) {
    if (accumulated.endsWith(cleanSeg.slice(0, len))) {
      return accumulated + cleanSeg.slice(len);
    }
  }

  const accTrim = accumulated.trimEnd();
  const segTrim = segment.trimStart();
  const maxTrimOverlap = Math.min(60, accTrim.length, segTrim.length);
  for (let len = maxTrimOverlap; len >= 4; len--) {
    if (accTrim.endsWith(segTrim.slice(0, len))) {
      return accTrim + segTrim.slice(len);
    }
  }

  return accumulated + segment;
}

export function parseMaxContinuations(raw: number | string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_MAX_CONTINUATIONS;
  const value = typeof raw === "number" ? raw : Number(raw.trim());
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`无效的最大续写次数 "${raw}"，必须为大于等于 0 的整数。`);
  }
  return value;
}

export async function polishText(
  inputText: string,
  options: PolishTextOptions,
): Promise<PolishResult> {
  throwIfAborted(options.signal, "润色");
  const trimmed = inputText.trim();
  if (!trimmed) throw new Error("输入文本不能为空。");

  const maxAttempts = parseMaxAttempts(options.maxAttempts);
  const maxContinuations = parseMaxContinuations(options.maxContinuations);
  const textChunks = splitTranscriptIntoChunks(trimmed, { maxChunkChars: options.chunkSize });

  const chunks: ChunkPolishResult[] = [];
  let previousContext: string | undefined;

  for (const chunk of textChunks) {
    const result = await polishSingleChunk(chunk, options, previousContext, maxAttempts, maxContinuations);
    chunks.push(result);
    previousContext = extractTailContext(result.passed ? result.polishedText : chunk.text);
  }

  return {
    polishedText: chunks.map((chunk) => chunk.polishedText).join("\n\n"),
    passed: chunks.every((chunk) => chunk.passed),
    attempts: chunks.reduce((sum, chunk) => sum + chunk.attempts, 0),
    chunks,
  };
}

type PendingTurn =
  | { type: "revision"; review: ReviewResult; attempt: number }
  | { type: "continue"; partialDraft: string };

async function polishSingleChunk(
  chunk: TextChunk,
  options: PolishTextOptions,
  previousContext: string | undefined,
  maxAttempts: number,
  maxContinuations: number,
): Promise<ChunkPolishResult> {
  const chunkMeta = { chunkIndex: chunk.index, chunkCount: chunk.total };
  let currentAttempt = 0;
  let isContinuationTurn = false;
  let accumulatedDraft = "";
  let continuationCount = 0;
  let lastDraft = "";
  let lastReview: ReviewResult | undefined;
  let pendingTurn: PendingTurn | undefined;
  let loopError: Error | undefined;

  const finishTurn: FinishTurn = async (turn, signal) => {
    const { stopReason } = turn.message;
    if (stopReason === "error" || stopReason === "aborted" || options.signal?.aborted) {
      return { action: "end" };
    }

    const attempt = currentAttempt || 1;
    const segmentText = contentText(turn.message.content);
    accumulatedDraft = stitchContinuation(accumulatedDraft, segmentText);

    if (stopReason === "length") {
      if (continuationCount >= maxContinuations) {
        return { action: "end" };
      }
      continuationCount += 1;
      isContinuationTurn = true;
      pendingTurn = { type: "continue", partialDraft: accumulatedDraft };
      options.onLoopEvent?.({
        type: "continue_scheduled",
        attempt,
        continuation: continuationCount,
        maxContinuations,
        ...chunkMeta,
      });
      return { action: "continue" };
    }

    const draftText = accumulatedDraft.trim();
    if (!draftText) {
      if (continuationCount < maxContinuations) {
        continuationCount += 1;
        isContinuationTurn = true;
        pendingTurn = { type: "continue", partialDraft: "" };
        options.onLoopEvent?.({
          type: "continue_scheduled",
          attempt,
          continuation: continuationCount,
          maxContinuations,
          ...chunkMeta,
        });
        return { action: "continue" };
      }
      loopError = new Error("模型返回内容为空，未生成润色文本。");
      return { action: "end" };
    }
    accumulatedDraft = "";
    continuationCount = 0;

    lastDraft = draftText;
    options.onLoopEvent?.({ type: "review_start", attempt, ...chunkMeta });

    try {
      const review = await reviewPolishDraft(chunk.text, draftText, {
        models: options.models,
        model: options.model,
        previousContext,
        previousReview: lastReview,
        chunkIndex: chunk.index,
        chunkCount: chunk.total,
        thinkingLevel: options.thinkingLevel,
        attempt,
        maxContinuations,
        signal: options.signal && signal ? AbortSignal.any([options.signal, signal]) : options.signal ?? signal,
      });
      lastReview = review;
      options.onLoopEvent?.({ type: "review_complete", attempt, review, ...chunkMeta });

      if (review.passed || attempt >= maxAttempts) {
        return { action: "end" };
      }

      pendingTurn = { type: "revision", review, attempt };
      options.onLoopEvent?.({ type: "retry_scheduled", nextAttempt: attempt + 1, maxAttempts, review, ...chunkMeta });
      return { action: "continue" };
    } catch (error) {
      loopError = error instanceof Error ? error : new Error(String(error));
      return { action: "end" };
    }
  };

  const prepareNextTurnWithContext = async (): Promise<AgentLoopTurnUpdate | undefined> => {
    if (!pendingTurn) return undefined;
    const next = pendingTurn;
    pendingTurn = undefined;
    if (next.type === "continue") {
      return {
        messages: [
          { role: "user", content: buildContinuationUserPrompt(next.partialDraft), timestamp: Date.now() },
        ],
      };
    }
    return {
      messages: [
        { role: "user", content: buildRevisionUserPrompt(next.review, next.attempt, chunk.text), timestamp: Date.now() },
      ],
    };
  };

  const agent = new Agent({
    initialState: {
      systemPrompt: POLISHER_SYSTEM_PROMPT,
      model: options.model,
      thinkingLevel: options.thinkingLevel ?? "off",
      tools: [],
    },
    streamFn: options.models.streamSimple.bind(options.models),
    finishTurn,
    prepareNextTurnWithContext,
  });

  agent.subscribe((event) => {
    if (event.type === "turn_start") {
      if (!isContinuationTurn) {
        currentAttempt += 1;
        options.onLoopEvent?.({ type: "polish_start", attempt: currentAttempt, maxAttempts, ...chunkMeta });
      }
      isContinuationTurn = false;
    }
  });

  await runAgentPrompt(
    agent,
    buildPolishUserPrompt(chunk.text, {
      previousContext,
      chunkIndex: chunk.index,
      chunkCount: chunk.total,
    }),
    {
      label: "润色",
      signal: options.signal,
      lengthHint: "请减小分块或提高输出上限后重试。",
    },
  );

  if (loopError) throw loopError;
  if (!lastDraft || !lastReview) {
    throw new Error("润色流程异常结束，缺少最终润色稿或评审结论。");
  }

  return {
    chunkIndex: chunk.index,
    originalText: chunk.text,
    polishedText: lastDraft,
    attempts: currentAttempt,
    passed: lastReview.passed,
    review: lastReview,
  };
}
