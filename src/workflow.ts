import type { ModelThinkingLevel as ThinkingLevel } from "@earendil-works/pi-ai";
import {
  contentText,
  type Api,
  type Model,
  type Models,
} from "@earendil-works/pi-ai";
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
import { reviewPolishDraft, conversation, throwIfAborted } from "./reviewer.js";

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
  polisherPrompt?: string;
  reviewerPrompt?: string;
  /** Only a contiguous, previously approved prefix can supply context after interruption. */
  checkpoint?: {
    prefix: ChunkPolishResult[];
    save: (approved: ChunkPolishResult[]) => Promise<void>;
  };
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

  const prefix = options.checkpoint?.prefix ?? [];
  const chunks = prefix.every((c, i) => c?.passed === true && c.review?.passed === true &&
    c.chunkIndex === i + 1 && c.originalText === textChunks[i]?.text && typeof c.polishedText === "string" &&
    c.polishedText.trim() && Number.isSafeInteger(c.attempts) && c.attempts > 0 && c.attempts <= maxAttempts)
    ? [...prefix] : [];
  let previousContext = chunks.length ? extractTailContext(chunks[chunks.length - 1].polishedText) : undefined;
  let contiguous = true;

  for (const chunk of textChunks.slice(chunks.length)) {
    throwIfAborted(options.signal, "润色");
    const result = await polishSingleChunk(chunk, options, previousContext, maxAttempts, maxContinuations);
    chunks.push(result);
    contiguous &&= result.passed;
    if (contiguous && options.checkpoint) await options.checkpoint.save(chunks);
    previousContext = extractTailContext(result.passed ? result.polishedText : chunk.text);
  }

  return {
    polishedText: chunks.map((chunk) => chunk.polishedText).join("\n\n"),
    passed: chunks.every((chunk) => chunk.passed),
    attempts: chunks.reduce((sum, chunk) => sum + chunk.attempts, 0),
    chunks,
  };
}

async function polishSingleChunk(
  chunk: TextChunk,
  options: PolishTextOptions,
  previousContext: string | undefined,
  maxAttempts: number,
  maxContinuations: number,
): Promise<ChunkPolishResult> {
  const chunkMeta = { chunkIndex: chunk.index, chunkCount: chunk.total };
  const ask = conversation(options, "润色", options.polisherPrompt ?? POLISHER_SYSTEM_PROMPT);
  let prompt = buildPolishUserPrompt(chunk.text, { previousContext, ...chunkMeta });
  let previousReview: ReviewResult | undefined;
  for (let attempt = 1; ; attempt++) {
    const emit = options.onLoopEvent;
    emit?.({ type: "polish_start", attempt, maxAttempts, ...chunkMeta });
    let draft = "";
    for (let continuation = 0; ; continuation++) {
      const message = await ask(prompt);
      const segment = contentText(message.content);
      draft = stitchContinuation(draft, segment);
      if (message.stopReason !== "length" && segment.trim()) break;
      if (continuation >= maxContinuations) {
        throw new Error(message.stopReason === "length"
          ? "润色输出被截断 (length)。请减小分块或提高输出上限后重试。"
          : "模型返回内容为空，未生成润色文本。");
      }
      emit?.({ type: "continue_scheduled", attempt, continuation: continuation + 1, maxContinuations, ...chunkMeta });
      prompt = buildContinuationUserPrompt(draft);
    }
    const polishedText = draft.trim();
    emit?.({ type: "review_start", attempt, ...chunkMeta });
    const review = await reviewPolishDraft(chunk.text, polishedText, {
      ...options, previousContext, previousReview, ...chunkMeta, attempt, maxContinuations,
    });
    emit?.({ type: "review_complete", attempt, review, ...chunkMeta });
    if (review.passed || attempt >= maxAttempts) {
      return { chunkIndex: chunk.index, originalText: chunk.text, polishedText, attempts: attempt, passed: review.passed, review };
    }
    emit?.({ type: "retry_scheduled", nextAttempt: attempt + 1, maxAttempts, review, ...chunkMeta });
    previousReview = review;
    prompt = buildRevisionUserPrompt(review, attempt, chunk.text);
  }
}
