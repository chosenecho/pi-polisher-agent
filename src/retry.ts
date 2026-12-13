import { setTimeout as delay } from "node:timers/promises";
import {
  contentText,
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Model,
  type Models,
  type SimpleStreamOptions,
  type Context,
} from "@earendil-works/pi-ai";

const RETRYABLE_GLITCH_RE =
  /malformed server-sent event|error reading response|could not parse message into json|InferHub\.ModelArts|码道\s*CodeArts|content_filter/i;
const REFUSAL_TEXT_RE =
  /^(?:(?:你好，)?(?:这个问题我无法回答|您的问题我无法回答)(?:，很遗憾不能帮助你)?|很遗憾不能帮助你|你好，我无法给到相关内容|抱歉，(?:您的问题我无法识别|这个问题未找到相关结果|没有找到相关的结果|我无法回答(?:这个问题)?))[。.!！]?$/;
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

function gatewayError(message: string): string | undefined {
  // Providers can truncate the JSON envelope in the middle of an echoed prompt.
  const prefix = /^400:\s*\{\s*(?:"code"\s*:\s*(?:null|400)\s*,\s*)?"message"\s*:\s*"/;
  const reason = message.replace(prefix, "");
  return /^(?:(?:loomy|magpie): 400 Bad request syntax\b|loomy: (?:messages 不能为空|a web page, not an API reply))/i.exec(reason)?.[0];
}

export function isTransientErrorMessage(msg?: string): boolean {
  if (!msg) return false;
  if (/^(?:回答生成中断，请重试|Upstream request failed)$/.test(msg.trim())) return true;
  if (/^loomy: an empty reply \(the model answered nothing; try again\)/i.test(msg)) return true;
  if (gatewayError(msg)) return true;
  if (RETRYABLE_GLITCH_RE.test(msg)) return true;
  if (NON_RETRYABLE_RE.test(msg)) return false;
  return TRANSIENT_RE.test(msg);
}

export function isUpstreamRefusalText(text: string): boolean {
  return REFUSAL_TEXT_RE.test(text.trim());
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

      return (model: Model<Api>, context: Context, streamOptions?: SimpleStreamOptions) => {
        const outStream = createAssistantMessageEventStream();
        void (async () => {
          for (let retryCount = 0; ; retryCount++) {
            if (streamOptions?.signal?.aborted) {
              const error = syntheticError(model, "请求已取消", true);
              outStream.push({ type: "error", reason: "aborted", error });
              outStream.end(error);
              return;
            }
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
            const review = context.tools?.some(tool => tool.name === "submit_review");
            const isRefusal = !isError && finalMsg?.stopReason === "stop" && !hasToolCall &&
              isUpstreamRefusalText(text);

            if (!isError && !isEmpty && !isRefusal) {
              for (const evt of buffered) outStream.push(evt);
              outStream.end(finalMsg);
              return;
            }

            const stopReason = errorEvt?.reason ?? finalMsg?.stopReason ?? "error";
            const errorMessage = errorEvt?.error.errorMessage ?? finalMsg?.errorMessage ?? "";
            // An auto-routed request can land on a different backend on retry.
            // Don't reinterpret arbitrary HTTP 400 or credential failures as transient.
            const routeFailure = model.id.startsWith("auto/") &&
              /2chat: Invalid request or parameters\. \(HTTP 400, upstream_error|请求有误，请重试；若多次出现请更新应用版本/.test(errorMessage);
            const canRetry =
              !streamOptions?.signal?.aborted &&
              retryCount < maxRetries &&
              (isEmpty || (isRefusal && !review) || (stopReason === "error" && (routeFailure || isTransientErrorMessage(errorMessage))));

            if (!canRetry) {
              const protocolError = stopReason === "error" ? gatewayError(errorMessage) : undefined;
              if (isEmpty || isRefusal || protocolError) {
                // These errors may quote the entire request, including private transcript text.
                const reason = protocolError ?? (isEmpty ? "上游持续返回空响应" : review ? "上游拒绝审校，请人工核对。" : "上游持续拒答");
                const error = syntheticError(model, reason, false);
                outStream.push({ type: "error", reason: "error", error });
                outStream.end(error);
                return;
              }
              for (const evt of buffered) outStream.push(evt);
              if (errorEvt) outStream.push(errorEvt);
              outStream.end(finalMsg);
              return;
            }

            stats.retries += 1;
            const ms = computeDelay(retryCount + 1, isRefusal);
            if (ms > 0) await delay(ms, undefined, {signal: streamOptions?.signal}).catch(() => {});
          }
        })();
        return outStream;
      };
    },
  });
}
