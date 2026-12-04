import {
  contentText,
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Model,
  type Models,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";

const RETRYABLE_UPSTREAM_GLITCH_RE =
  /malformed server-sent event|error reading response|could not parse message into json|InferHub\.ModelArts|码道\s*CodeArts|content_filter/i;

const UPSTREAM_REFUSAL_TEXT_RE =
  /码道\s*CodeArts|作为\s*AI\s*编程助手.*(?:无法提供|代码编写|技术实现)|InferHub\.ModelArts|你好，这个问题我无法回答|这个问题我无法回答|您的问题我无法回答|很遗憾不能帮助你|抱歉，(?:这个问题未找到相关结果|没有找到相关的结果|我无法回答)/i;

const NON_RETRYABLE_ERROR_RE =
  /\b(400|401|403|404|422)\b|invalid[_\s-]?api[_\s-]?key|unauthorized|forbidden|context[_\s-]?length|maximum context|insufficient_balance/i;

const TRANSIENT_ERROR_RE =
  /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN|UND_ERR_|socket|connection lost|connection reset|connection closed|other side closed|unexpected EOF|stream ended without|fetch failed|network|timed?\s*out|bad gateway|service unavailable|gateway timeout|rate limit|too many|overloaded|temporarily unavailable|\b(429|500|502|503|504|520|521|522|523|524)\b/i;

export interface RetryStats {
  retries: number;
  inFlightCalls: number;
  peakInFlightCalls: number;
  totalCalls: number;
}

export interface WrapRetryOptions {
  maxRetries?: number;
  stats?: RetryStats;
  delayMs?: (retryCount: number, isRefusal: boolean) => number;
}

export function createRetryStats(): RetryStats {
  return { retries: 0, inFlightCalls: 0, peakInFlightCalls: 0, totalCalls: 0 };
}

export function isTransientErrorMessage(errorMessage?: string): boolean {
  if (!errorMessage) return false;
  if (RETRYABLE_UPSTREAM_GLITCH_RE.test(errorMessage)) return true;
  if (NON_RETRYABLE_ERROR_RE.test(errorMessage)) return false;
  return TRANSIENT_ERROR_RE.test(errorMessage);
}

export function isUpstreamRefusalText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && trimmed.length < 500 && UPSTREAM_REFUSAL_TEXT_RE.test(trimmed);
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function defaultDelayMs(retryCount: number, isRefusal: boolean): number {
  const jitter = Math.floor(Math.random() * 1500);
  const baseDelay = isRefusal ? 1500 : Math.min(15_000, 3000 * retryCount);
  return baseDelay + jitter;
}

function createSyntheticError(model: Model<Api>, errorMessage: string, aborted: boolean): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: aborted ? "aborted" : "error",
    errorMessage,
    timestamp: Date.now(),
  };
}

export function wrapModelsWithRetry(models: Models, options: WrapRetryOptions = {}): Models {
  const maxRetries = options.maxRetries ?? 8;
  const stats = options.stats ?? createRetryStats();
  const computeDelay = options.delayMs ?? defaultDelayMs;
  const baseStreamSimple = models.streamSimple.bind(models);

  return new Proxy(models, {
    get(target, prop) {
      if (prop !== "streamSimple") {
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      }

      return (model: Model<Api>, context: TranscriptContext, streamOptions?: SimpleStreamOptions) => {
        const outStream = createAssistantMessageEventStream();
        void (async () => {
          let retryCount = 0;
          while (true) {
            const buffered: AssistantMessageEvent[] = [];
            let terminalErrorEvent: Extract<AssistantMessageEvent, { type: "error" }> | undefined;
            let finalMessage: AssistantMessage | undefined;

            stats.totalCalls += 1;
            stats.inFlightCalls += 1;
            if (stats.inFlightCalls > stats.peakInFlightCalls) {
              stats.peakInFlightCalls = stats.inFlightCalls;
            }
            try {
              const inner = await baseStreamSimple(model, context, streamOptions);
              for await (const event of inner) {
                if (event.type === "error") {
                  terminalErrorEvent = event;
                  break;
                }
                buffered.push(event);
                if (event.type === "done") break;
              }
              finalMessage = await inner.result();
            } catch (thrown) {
              const errMsg = thrown instanceof Error ? thrown.message : String(thrown);
              const isAborted = Boolean(streamOptions?.signal?.aborted);
              const synthetic = createSyntheticError(model, errMsg, isAborted);
              terminalErrorEvent = { type: "error", reason: isAborted ? "aborted" : "error", error: synthetic };
              finalMessage = synthetic;
            } finally {
              stats.inFlightCalls -= 1;
            }

            const isError =
              Boolean(terminalErrorEvent) ||
              finalMessage?.stopReason === "error" ||
              finalMessage?.stopReason === "aborted";

            const hasToolCall = Boolean(finalMessage?.content.some((block) => block.type === "toolCall"));
            const finalText = finalMessage ? contentText(finalMessage.content).trim() : "";
            const isEmptyStop =
              !isError &&
              finalMessage?.stopReason === "stop" &&
              finalText.length === 0 &&
              !hasToolCall;
            const isMisroutedRefusal =
              !isError &&
              finalMessage?.stopReason === "stop" &&
              !hasToolCall &&
              isUpstreamRefusalText(finalText);

            if (!isError && !isEmptyStop && !isMisroutedRefusal) {
              for (const evt of buffered) outStream.push(evt);
              outStream.end(finalMessage);
              return;
            }

            const stopReason = terminalErrorEvent?.reason ?? finalMessage?.stopReason ?? "error";
            const errorMessage = terminalErrorEvent?.error.errorMessage ?? finalMessage?.errorMessage ?? "";
            const canRetry =
              !streamOptions?.signal?.aborted &&
              retryCount < maxRetries &&
              (isEmptyStop || isMisroutedRefusal || (stopReason === "error" && isTransientErrorMessage(errorMessage)));

            if (!canRetry) {
              for (const evt of buffered) outStream.push(evt);
              if (terminalErrorEvent) outStream.push(terminalErrorEvent);
              outStream.end(finalMessage);
              return;
            }

            retryCount += 1;
            stats.retries += 1;
            await sleep(computeDelay(retryCount, isMisroutedRefusal));
          }
        })();
        return outStream;
      };
    },
  });
}
