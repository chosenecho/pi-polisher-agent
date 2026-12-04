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

const RETRYABLE_GLITCH_RE =
  /malformed server-sent event|error reading response|could not parse message into json|InferHub\.ModelArts|码道\s*CodeArts|content_filter/i;
const REFUSAL_TEXT_RE =
  /码道\s*CodeArts|作为\s*AI\s*编程助手.*(?:无法提供|代码编写|技术实现)|InferHub\.ModelArts|你好，这个问题我无法回答|这个问题我无法回答|您的问题我无法回答|很遗憾不能帮助你|抱歉，(?:这个问题未找到相关结果|没有找到相关的结果|我无法回答)/i;
const NON_RETRYABLE_RE =
  /\b(400|401|403|404|422)\b|invalid[_\s-]?api[_\s-]?key|unauthorized|forbidden|context[_\s-]?length|maximum context|insufficient_balance/i;
const TRANSIENT_RE =
  /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN|UND_ERR_|socket|connection (?:lost|reset|closed)|other side closed|unexpected EOF|stream ended without|fetch failed|network|timed?\s*out|bad gateway|service unavailable|gateway timeout|rate limit|too many|overloaded|temporarily unavailable|\b(429|500|502|503|504|520|521|522|523|524)\b/i;

export interface RetryStats {
  retries: number;
  totalCalls: number;
}

export interface WrapRetryOptions {
  maxRetries?: number;
  stats?: RetryStats;
  delayMs?: (retryCount: number, isRefusal: boolean) => number;
}

export function isTransientErrorMessage(msg?: string): boolean {
  if (!msg) return false;
  if (RETRYABLE_GLITCH_RE.test(msg)) return true;
  if (NON_RETRYABLE_RE.test(msg)) return false;
  return TRANSIENT_RE.test(msg);
}

export function isUpstreamRefusalText(text: string): boolean {
  const s = text.trim();
  return s.length > 0 && s.length < 500 && REFUSAL_TEXT_RE.test(s);
}

function defaultDelayMs(retryCount: number, isRefusal: boolean): number {
  const base = isRefusal ? 1500 : Math.min(15_000, 3000 * retryCount);
  return base + Math.floor(Math.random() * 1500);
}

function syntheticError(model: Model<Api>, errorMessage: string, aborted: boolean): AssistantMessage {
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
  const stats = options.stats ?? { retries: 0, totalCalls: 0 };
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
          for (let retryCount = 0; ; retryCount++) {
            const buffered: AssistantMessageEvent[] = [];
            let errorEvt: Extract<AssistantMessageEvent, { type: "error" }> | undefined;
            let finalMsg: AssistantMessage | undefined;

            stats.totalCalls += 1;
            try {
              const inner = await baseStreamSimple(model, context, streamOptions);
              for await (const event of inner) {
                if (event.type === "error") {
                  errorEvt = event;
                  break;
                }
                buffered.push(event);
                if (event.type === "done") break;
              }
              finalMsg = await inner.result();
            } catch (thrown) {
              const msg = thrown instanceof Error ? thrown.message : String(thrown);
              const aborted = Boolean(streamOptions?.signal?.aborted);
              finalMsg = syntheticError(model, msg, aborted);
              errorEvt = { type: "error", reason: aborted ? "aborted" : "error", error: finalMsg };
            }

            const isError =
              Boolean(errorEvt) || finalMsg?.stopReason === "error" || finalMsg?.stopReason === "aborted";
            const hasToolCall = Boolean(finalMsg?.content.some((b) => b.type === "toolCall"));
            const text = finalMsg ? contentText(finalMsg.content).trim() : "";
            const isEmpty = !isError && finalMsg?.stopReason === "stop" && !text && !hasToolCall;
            const isRefusal = !isError && finalMsg?.stopReason === "stop" && !hasToolCall && isUpstreamRefusalText(text);

            if (!isError && !isEmpty && !isRefusal) {
              for (const evt of buffered) outStream.push(evt);
              outStream.end(finalMsg);
              return;
            }

            const stopReason = errorEvt?.reason ?? finalMsg?.stopReason ?? "error";
            const errorMessage = errorEvt?.error.errorMessage ?? finalMsg?.errorMessage ?? "";
            const canRetry =
              !streamOptions?.signal?.aborted &&
              retryCount < maxRetries &&
              (isEmpty || isRefusal || (stopReason === "error" && isTransientErrorMessage(errorMessage)));

            if (!canRetry) {
              for (const evt of buffered) outStream.push(evt);
              if (errorEvt) outStream.push(errorEvt);
              outStream.end(finalMsg);
              return;
            }

            stats.retries += 1;
            const ms = computeDelay(retryCount + 1, isRefusal);
            if (ms > 0) await new Promise((r) => setTimeout(r, ms));
          }
        })();
        return outStream;
      };
    },
  });
}
