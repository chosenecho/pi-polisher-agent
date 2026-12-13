import type { ModelThinkingLevel as ThinkingLevel } from "@earendil-works/pi-ai";
import {
  createModels,
  createProvider,
  envApiKeyAuth,
  type Api,
  type Model,
  type Models,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";

export const VALID_THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export interface ModelConfigOptions {
  provider?: string;
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
}

export interface ResolvedModelConfig {
  models: Models;
  model: Model<Api>;
  thinkingLevel: ThinkingLevel;
}

export function parseThinkingLevel(
  raw: string | undefined,
  fallback: ThinkingLevel = "off",
): ThinkingLevel {
  if (!raw || !raw.trim()) return fallback;
  const normalized = raw.trim().toLowerCase() as ThinkingLevel;
  if (!VALID_THINKING_LEVELS.includes(normalized)) {
    throw new Error(`无效的思考强度 "${raw}"，可选值：${VALID_THINKING_LEVELS.join(", ")}`);
  }
  return normalized;
}

function parseTokenCount(raw: string | undefined, fallback: number, label: string): number {
  if (!raw || !raw.trim()) return fallback;
  const cleaned = raw.trim().toLowerCase().replaceAll("_", "").replaceAll(",", "");
  const match = cleaned.match(/^(\d+(?:\.\d+)?)([km])?$/);
  if (!match) {
    throw new Error(`无效的 ${label} 值 "${raw}"，示例：8192、64k、128k。`);
  }
  const multiplier = match[2] === "m" ? 1024 * 1024 : match[2] === "k" ? 1024 : 1;
  const value = Math.floor(Number(match[1]) * multiplier);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`无效的 ${label} 值 "${raw}"，必须大于 0。`);
  }
  return value;
}

function parseOptionalBoolean(raw: string | undefined): boolean | undefined {
  if (!raw || !raw.trim()) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new Error(`无效的布尔值 "${raw}"，请使用 true 或 false。`);
}

function createCustomOpenAIConfig(
  baseUrl: string,
  modelId: string,
  thinkingLevel: ThinkingLevel,
): ResolvedModelConfig {
  const providerId = "custom-openai";
  const contextWindow = parseTokenCount(process.env.CUSTOM_CONTEXT_WINDOW, 128000, "CUSTOM_CONTEXT_WINDOW");
  const maxTokens = parseTokenCount(process.env.CUSTOM_MAX_TOKENS, 8192, "CUSTOM_MAX_TOKENS");
  const reasoning = parseOptionalBoolean(process.env.CUSTOM_REASONING) ?? thinkingLevel !== "off";

  const model: Model<"openai-completions"> = {
    id: modelId,
    name: `${modelId} (Custom OpenAI-Compatible)`,
    api: "openai-completions",
    provider: providerId,
    baseUrl,
    reasoning,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens,
  };

  const provider = createProvider({
    id: providerId,
    name: "Custom OpenAI-Compatible",
    baseUrl,
    auth: {
      apiKey: envApiKeyAuth("Custom API Key", ["CUSTOM_API_KEY", "OPENAI_API_KEY"]),
    },
    models: [model],
    api: openAICompletionsApi(),
  });

  const models = createModels();
  models.setProvider(provider);
  return { models, model, thinkingLevel };
}

export async function resolveModelConfig(
  options: ModelConfigOptions = {},
): Promise<ResolvedModelConfig> {
  const thinkingLevel = parseThinkingLevel(
    options.thinkingLevel ?? process.env.PI_THINKING_LEVEL,
    "off",
  );

  const customBaseUrl = process.env.CUSTOM_BASE_URL;
  const requestedProvider = options.provider ?? process.env.PI_PROVIDER;
  const requestedModelId = options.modelId ?? process.env.PI_MODEL;

  if (customBaseUrl && !requestedProvider) {
    const customModelId = requestedModelId ?? process.env.CUSTOM_MODEL;
    if (!customModelId) {
      throw new Error("已设置 CUSTOM_BASE_URL，但缺少模型名称。请设置 CUSTOM_MODEL（或通过 --model 指定）。");
    }
    return createCustomOpenAIConfig(customBaseUrl, customModelId, thinkingLevel);
  }

  const models = builtinModels();

  if (requestedProvider) {
    const providerModels = models.getModels(requestedProvider);
    if (providerModels.length === 0) {
      throw new Error(`未找到 Provider "${requestedProvider}" 或该 Provider 下无可用模型。`);
    }
    const model = requestedModelId
      ? models.getModel(requestedProvider, requestedModelId)
      : providerModels[0];
    if (!model) {
      const sampleIds = providerModels.slice(0, 8).map((m) => m.id).join(", ");
      throw new Error(`在 Provider "${requestedProvider}" 下未找到模型 "${requestedModelId}"。可用示例：${sampleIds}`);
    }
    return { models, model, thinkingLevel };
  }

  const available = await models.getAvailable();
  if (available.length > 0) {
    const model = requestedModelId
      ? available.find((m) => m.id === requestedModelId)
      : available[0];
    if (model) return { models, model, thinkingLevel };
  }

  throw new Error(
    [
      "未检测到可用的模型鉴权配置。",
      "请复制 .env.example 为 .env，并配置以下任意一种方式：",
      "  1. 内置 Provider：OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY / DEEPSEEK_API_KEY / OPENROUTER_API_KEY",
      "  2. 自定义 OpenAI 兼容接口：CUSTOM_BASE_URL + CUSTOM_API_KEY + CUSTOM_MODEL",
    ].join("\n"),
  );
}
