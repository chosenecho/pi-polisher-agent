import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
} from "@earendil-works/pi-ai";

export const DEFAULT_MAX_CONCURRENCY = 2;
export const DEFAULT_MIN_REQUEST_INTERVAL_MS = 200;

export interface RequestLimiterOptions {
  /** 最大并发在途模型请求数（默认 2，必须为 >= 1 的整数） */
  maxConcurrency?: number;
  /** 两次模型请求发起之间的最小间隔毫秒数（默认 200，0 表示不限间隔） */
  minRequestIntervalMs?: number;
  /** 可选单调时钟（默认 performance.now） */
  now?: () => number;
}

export interface ResolvedRequestLimiterConfig {
  maxConcurrency: number;
  minRequestIntervalMs: number;
}

export interface RequestLimiterStats extends ResolvedRequestLimiterConfig {
  inFlight: number;
  queued: number;
}

interface QueuedWaiter {
  cancelled: boolean;
  grant: () => void;
}

function createAbortError(signal: AbortSignal): Error {
  const error = new Error("模型请求在等待限流队列时已取消。", { cause: signal.reason });
  error.name = "AbortError";
  return error;
}

export function parseMaxConcurrency(raw: number | string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_MAX_CONCURRENCY;
  const value = typeof raw === "number" ? raw : Number(raw.trim());
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`无效的最大并发数 "${raw}"，必须为大于等于 1 的整数。`);
  }
  return value;
}

export function parseMinRequestIntervalMs(raw: number | string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_MIN_REQUEST_INTERVAL_MS;
  const value = typeof raw === "number" ? raw : Number(raw.trim());
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`无效的最小请求间隔 "${raw}"，必须为大于等于 0 的整数（毫秒）。`);
  }
  return value;
}

export function resolveLimiterOptionsFromEnv(
  overrides: Pick<RequestLimiterOptions, "maxConcurrency" | "minRequestIntervalMs"> = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolvedRequestLimiterConfig {
  return {
    maxConcurrency: parseMaxConcurrency(overrides.maxConcurrency ?? env.PI_MAX_CONCURRENCY),
    minRequestIntervalMs: parseMinRequestIntervalMs(
      overrides.minRequestIntervalMs ?? env.PI_MIN_REQUEST_INTERVAL_MS,
    ),
  };
}

/**
 * 进程内统一模型请求限流器：
 * 1. 通过并发信号量限制同时在途的流式请求数量（maxConcurrency）
 * 2. 通过最小发起间隔平滑打散突发请求（minRequestIntervalMs）
 * 3. 排队阶段支持 AbortSignal 立即退出，不占用并发槽位也不发起底层请求
 */
export class RequestLimiter {
  readonly maxConcurrency: number;
  readonly minRequestIntervalMs: number;

  private readonly now: () => number;
  private readonly queue: QueuedWaiter[] = [];
  private inFlight = 0;
  private lastDispatchAt = -Infinity;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: RequestLimiterOptions = {}) {
    this.maxConcurrency = parseMaxConcurrency(options.maxConcurrency);
    this.minRequestIntervalMs = parseMinRequestIntervalMs(options.minRequestIntervalMs);
    this.now = options.now ?? (() => performance.now());
  }

  getStats(): RequestLimiterStats {
    return {
      maxConcurrency: this.maxConcurrency,
      minRequestIntervalMs: this.minRequestIntervalMs,
      inFlight: this.inFlight,
      queued: this.queue.length,
    };
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal));
    }

    return new Promise<() => void>((resolve, reject) => {
      let settled = false;

      const onAbort = () => {
        if (settled) return;
        settled = true;
        waiter.cancelled = true;
        const index = this.queue.indexOf(waiter);
        if (index !== -1) this.queue.splice(index, 1);
        if (this.queue.length === 0 && this.timer) {
          clearTimeout(this.timer);
          this.timer = undefined;
        }
        reject(createAbortError(signal!));
      };

      const waiter: QueuedWaiter = {
        cancelled: false,
        grant: () => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);

          let released = false;
          const release = () => {
            if (released) return;
            released = true;
            this.inFlight = Math.max(0, this.inFlight - 1);
            this.pump();
          };
          resolve(release);
        },
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(waiter);
      this.pump();
    });
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private pump(): void {
    while (this.inFlight < this.maxConcurrency && this.queue.length > 0) {
      const head = this.queue[0];
      if (head.cancelled) {
        this.queue.shift();
        continue;
      }

      const now = this.now();
      const waitMs =
        this.minRequestIntervalMs > 0
          ? Math.max(0, this.lastDispatchAt + this.minRequestIntervalMs - now)
          : 0;

      if (waitMs > 0) {
        if (!this.timer) {
          this.timer = setTimeout(() => {
            this.timer = undefined;
            this.pump();
          }, Math.ceil(waitMs));
          this.timer.unref?.();
        }
        return;
      }

      this.queue.shift();
      this.inFlight += 1;
      this.lastDispatchAt = now;
      head.grant();
    }

    if (this.queue.length === 0 && this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}

let defaultLimiter: RequestLimiter | undefined;
let defaultLimiterKey: string | undefined;

export function getDefaultRequestLimiter(): RequestLimiter {
  const resolved = resolveLimiterOptionsFromEnv();
  const key = `${resolved.maxConcurrency}:${resolved.minRequestIntervalMs}`;
  if (!defaultLimiter || (defaultLimiterKey !== key && defaultLimiter.getStats().inFlight === 0 && defaultLimiter.getStats().queued === 0)) {
    defaultLimiter = new RequestLimiter(resolved);
    defaultLimiterKey = key;
  }
  return defaultLimiter;
}

export function resetDefaultRequestLimiter(): void {
  defaultLimiter = undefined;
  defaultLimiterKey = undefined;
}

export function resolveRequestLimiter(options: {
  limiter?: RequestLimiter;
  maxConcurrency?: number;
  minRequestIntervalMs?: number;
} = {}): RequestLimiter {
  if (options.limiter) return options.limiter;
  if (options.maxConcurrency !== undefined || options.minRequestIntervalMs !== undefined) {
    return new RequestLimiter(
      resolveLimiterOptionsFromEnv({
        maxConcurrency: options.maxConcurrency,
        minRequestIntervalMs: options.minRequestIntervalMs,
      }),
    );
  }
  return getDefaultRequestLimiter();
}

function createStreamErrorMessage(
  model: Model<Api>,
  error: unknown,
  timestamp: number,
  stopReason: "error" | "aborted",
): AssistantMessage {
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
    stopReason,
    errorMessage: error instanceof Error ? error.message : String(error),
    timestamp,
  };
}

/**
 * 将底层 StreamFn 包装为受限流器保护的 StreamFn：
 * 在真正发起流式请求前先获取并发槽位并满足最小间隔，流结束/报错/取消后自动释放槽位。
 */
export function createRateLimitedStreamFn(
  baseStreamFn: StreamFn,
  limiter: RequestLimiter = getDefaultRequestLimiter(),
): StreamFn {
  return (model, context, options) => {
    const startedAt = Date.now();
    const outer = createAssistantMessageEventStream();

    void (async () => {
      let release: (() => void) | undefined;
      try {
        release = await limiter.acquire(options?.signal);
        const inner = await baseStreamFn(model, context, options);
        let finalResult: AssistantMessage | undefined;
        for await (const event of inner) {
          outer.push(event);
          if (event.type === "done") finalResult = event.message;
          else if (event.type === "error") finalResult = event.error;
        }
        if (typeof inner.result === "function") {
          finalResult = await inner.result();
        }
        outer.end(finalResult);
      } catch (error) {
        const reason: "aborted" | "error" = options?.signal?.aborted ? "aborted" : "error";
        const message = createStreamErrorMessage(model, error, startedAt, reason);
        outer.push({ type: "error", reason, error: message });
        outer.end(message);
      } finally {
        release?.();
      }
    })();

    return outer;
  };
}
