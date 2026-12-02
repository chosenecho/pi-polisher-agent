import assert from "node:assert/strict";
import test from "node:test";
import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  fauxAssistantMessage,
  fauxText,
  type Model,
} from "@earendil-works/pi-ai";
import {
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MIN_REQUEST_INTERVAL_MS,
  parseMaxConcurrency,
  parseMinRequestIntervalMs,
  RequestLimiter,
  resolveLimiterOptionsFromEnv,
} from "./limiter.js";
import { polishText } from "./workflow.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("limiter config parsers validate bounds and read env overrides", () => {
  assert.equal(parseMaxConcurrency(undefined), DEFAULT_MAX_CONCURRENCY);
  assert.equal(parseMaxConcurrency("3"), 3);
  assert.throws(() => parseMaxConcurrency("0"));
  assert.throws(() => parseMaxConcurrency("-1"));
  assert.throws(() => parseMaxConcurrency("1.5"));

  assert.equal(parseMinRequestIntervalMs(undefined), DEFAULT_MIN_REQUEST_INTERVAL_MS);
  assert.equal(parseMinRequestIntervalMs("0"), 0);
  assert.equal(parseMinRequestIntervalMs("150"), 150);
  assert.throws(() => parseMinRequestIntervalMs("-10"));
  assert.throws(() => parseMinRequestIntervalMs("abc"));

  assert.deepEqual(
    resolveLimiterOptionsFromEnv({}, { PI_MAX_CONCURRENCY: "4", PI_MIN_REQUEST_INTERVAL_MS: "50" }),
    { maxConcurrency: 4, minRequestIntervalMs: 50 },
  );
  assert.deepEqual(
    resolveLimiterOptionsFromEnv(
      { maxConcurrency: 1 },
      { PI_MAX_CONCURRENCY: "4", PI_MIN_REQUEST_INTERVAL_MS: "50" },
    ),
    { maxConcurrency: 1, minRequestIntervalMs: 50 },
  );
});

test("RequestLimiter enforces maxConcurrency and minRequestIntervalMs under burst calls", async () => {
  const limiter = new RequestLimiter({ maxConcurrency: 2, minRequestIntervalMs: 25 });
  let inFlight = 0;
  let maxInFlight = 0;
  const dispatchTimes: number[] = [];

  await Promise.all(
    Array.from({ length: 6 }, () =>
      limiter.run(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        dispatchTimes.push(performance.now());
        await sleep(30);
        inFlight -= 1;
      }),
    ),
  );

  assert.equal(maxInFlight, 2);
  assert.equal(dispatchTimes.length, 6);
  for (let i = 1; i < dispatchTimes.length; i++) {
    assert.ok(
      dispatchTimes[i] - dispatchTimes[i - 1] >= 20,
      `dispatch gap too small: ${dispatchTimes[i] - dispatchTimes[i - 1]}ms`,
    );
  }
  assert.deepEqual(limiter.getStats(), {
    maxConcurrency: 2,
    minRequestIntervalMs: 25,
    inFlight: 0,
    queued: 0,
  });
});

test("RequestLimiter aborts queued waiters promptly without leaking slots", async () => {
  const limiter = new RequestLimiter({ maxConcurrency: 1, minRequestIntervalMs: 0 });
  const releaseFirst = await limiter.acquire();

  const controller = new AbortController();
  const queuedPromise = limiter.acquire(controller.signal);
  const thirdPromise = limiter.acquire();

  assert.equal(limiter.getStats().inFlight, 1);
  assert.equal(limiter.getStats().queued, 2);

  controller.abort("cancelled-by-test");
  await assert.rejects(queuedPromise, { name: "AbortError" });
  assert.equal(limiter.getStats().queued, 1);

  releaseFirst();
  const releaseThird = await thirdPromise;
  assert.equal(limiter.getStats().inFlight, 1);
  assert.equal(limiter.getStats().queued, 0);
  releaseThird();
  assert.equal(limiter.getStats().inFlight, 0);
});

test("concurrent polishText calls respect shared RequestLimiter concurrency, pacing, and queue abort", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  let totalCalls = 0;
  const dispatchTimes: number[] = [];

  const model: Model<"openai-completions"> = {
    id: "slow-test-model",
    name: "Slow Test Model",
    api: "openai-completions",
    provider: "slow-test",
    baseUrl: "http://127.0.0.1:0",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
  };

  const makeStream = () => {
    inFlight += 1;
    totalCalls += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    dispatchTimes.push(performance.now());

    const stream = createAssistantMessageEventStream();
    setTimeout(() => {
      inFlight -= 1;
      const msg = fauxAssistantMessage([fauxText("润色完成。")]);
      stream.push({ type: "done", reason: "stop", message: msg });
      stream.end(msg);
    }, 30);
    return stream;
  };

  const provider = createProvider({
    id: "slow-test",
    name: "Slow Test",
    auth: {
      apiKey: {
        name: "Test Key",
        resolve: async () => ({ auth: { apiKey: "test-key" } }),
      },
    },
    models: [model],
    api: {
      stream: makeStream,
      streamSimple: makeStream,
    },
  });

  const models = createModels();
  models.setProvider(provider);

  const limiter = new RequestLimiter({ maxConcurrency: 2, minRequestIntervalMs: 25 });
  const results = await Promise.all(
    Array.from({ length: 5 }, (_, idx) =>
      polishText(`测试文本 ${idx + 1}`, {
        models,
        model,
        review: false,
        limiter,
      }),
    ),
  );

  assert.equal(results.length, 5);
  assert.equal(totalCalls, 5);
  assert.equal(maxInFlight, 2);
  for (let i = 1; i < dispatchTimes.length; i++) {
    assert.ok(
      dispatchTimes[i] - dispatchTimes[i - 1] >= 20,
      `polishText dispatch gap too small: ${dispatchTimes[i] - dispatchTimes[i - 1]}ms`,
    );
  }
  assert.equal(limiter.getStats().inFlight, 0);

  // Verify a request aborted while waiting in queue never invokes the provider
  const singleLimiter = new RequestLimiter({ maxConcurrency: 1, minRequestIntervalMs: 0 });
  const holdSlot = await singleLimiter.acquire();
  const abortController = new AbortController();
  const pendingPolish = polishText("会被取消的请求", {
    models,
    model,
    review: false,
    limiter: singleLimiter,
    signal: abortController.signal,
  });
  await sleep(10);
  abortController.abort("cancel-queued-polish");
  await assert.rejects(pendingPolish, { name: "AbortError" });
  holdSlot();
  assert.equal(totalCalls, 5);
  assert.equal(singleLimiter.getStats().inFlight, 0);
});
