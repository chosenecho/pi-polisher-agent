import type { Api, Model } from "@earendil-works/pi-ai";
import type { GlossaryEntry } from "./glossary.js";
import { runFidelityChecks } from "./guardrails.js";
import { polishText, type PolishTextOptions } from "./workflow.js";
import { reviewPolishDraft } from "./reviewer.js";
import { sumUsage } from "./usage.js";
import { resolveInjectedSkills } from "./skills.js";

export const EVALUATION_VARIANTS = ["single", "dual", "guarded", "boundary"] as const;
export type EvaluationVariant = typeof EVALUATION_VARIANTS[number];
export interface EvaluationCase {
  id: string;
  category: string;
  originalText: string;
  mustPreserve: string[];
  allowedEdits: string[];
  candidateDraft?: string;
  expectedPassed?: boolean;
  glossary?: GlossaryEntry[];
  chunkSize?: number;
}
export interface HumanAnnotation {
  caseId: string;
  variant: EvaluationVariant;
  /** 精确绑定被标注的文本，避免把旧稿标注用于新运行。 */
  draftText: string;
  passed: boolean;
  reviewer: string;
  notes: string;
}
export interface EvaluationOptions {
  run?: boolean;
  mode?: "generate" | "judge";
  variants?: EvaluationVariant[];
  maxAttempts?: number;
  chunkSize?: number;
  annotations?: HumanAnnotation[];
}
export interface EvaluationDependencies {
  /** 只在 run:true 且数据集和选项均校验成功后调用。 */
  resolveOptions: () => Promise<PolishTextOptions> | PolishTextOptions;
  polish?: typeof polishText;
  judge?: typeof reviewPolishDraft;
  now?: () => number;
}
export interface EvaluationRecord {
  caseId: string;
  category: string;
  variant: EvaluationVariant;
  mode: "generate" | "judge";
  originalText: string;
  mustPreserve: string[];
  allowedEdits: string[];
  candidateDraft?: string;
  expectedPassed?: boolean;
  config: Record<string, unknown>;
  models: Record<string, unknown>;
  elapsedMs: number;
  requestCounts: { polish: number; review: number; total: number };
  draftText?: string;
  predictedPassed?: boolean;
  result?: unknown;
  error?: { name: string; message: string };
  human: { passed: boolean | null; reviewer: string; notes: string };
}

export function validateDataset(input: unknown): asserts input is EvaluationCase[] {
  if (!Array.isArray(input) || input.length === 0) throw new Error("数据集必须是非空数组。");
  const ids = new Set<string>();
  for (const [index, item] of input.entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`样例 ${index} 必须是对象。`);
    for (const key of ["id", "category", "originalText"]) {
      if (typeof item[key] !== "string" || !item[key].trim()) throw new Error(`样例 ${index} 缺少 ${key}。`);
    }
    if (ids.has(item.id)) throw new Error(`重复样例 id: ${item.id}`);
    ids.add(item.id);
    for (const key of ["mustPreserve", "allowedEdits"]) {
      if (!Array.isArray(item[key]) || item[key].length === 0 || item[key].some((v: unknown) => typeof v !== "string" || !v.trim())) {
        throw new Error(`样例 ${item.id} 的 ${key} 必须是非空字符串数组。`);
      }
    }
    if (item.candidateDraft !== undefined && (typeof item.candidateDraft !== "string" || !item.candidateDraft.trim())) throw new Error(`样例 ${item.id} 的 candidateDraft 无效。`);
    if (item.expectedPassed !== undefined && (typeof item.expectedPassed !== "boolean" || item.candidateDraft === undefined)) throw new Error(`样例 ${item.id} 的 expectedPassed 必须是布尔值且绑定 candidateDraft。`);
    if (item.chunkSize !== undefined && (!Number.isInteger(item.chunkSize) || item.chunkSize < 0)) throw new Error(`样例 ${item.id} 的 chunkSize 无效。`);
    if (item.glossary !== undefined && (!Array.isArray(item.glossary) || item.glossary.some((entry: GlossaryEntry) => !entry || typeof entry.term !== "string" || !entry.term.trim() || (!Array.isArray(entry.aliases) || entry.aliases.some((alias) => typeof alias !== "string"))))) throw new Error(`样例 ${item.id} 的 glossary 无效。`);
  }
}

function modelMetadata(model: Model<Api>) {
  return { provider: model.provider, id: model.id, api: model.api, reasoning: model.reasoning, contextWindow: model.contextWindow, maxTokens: model.maxTokens };
}
/** 仅丢弃大体积对话；不丢失逐轮草稿、审校、用量与边界证据。 */
function withoutMessages(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutMessages);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "messages").map(([key, item]) => [key, withoutMessages(item)]));
  return value;
}

export function summarizeEvaluation(records: readonly EvaluationRecord[]) {
  return EVALUATION_VARIANTS.map((variant) => {
    const rows = records.filter((row) => row.variant === variant);
    let labeled = 0, acceptedCorrect = 0, rejectedIncorrect = 0, falseAccept = 0, falseReject = 0;
    let positiveLabels = 0, negativeLabels = 0;
    let humanLabeled = 0, humanPassed = 0, unresolvedBoundaryReviews = 0;
    const statusCounts: Record<string, number> = {};
    for (const row of rows) {
      if (row.result && typeof row.result === "object") {
        const saved = row.result as { status?: string; boundaryReviews?: { resolved: boolean }[] };
        if (saved.status) statusCounts[saved.status] = (statusCounts[saved.status] ?? 0) + 1;
        unresolvedBoundaryReviews += saved.boundaryReviews?.filter((review) => !review.resolved).length ?? 0;
      }
      if (row.error) continue;
      if (typeof row.human.passed === "boolean") {
        humanLabeled++;
        if (row.human.passed) humanPassed++;
      }
      const truth = row.mode === "judge" ? row.expectedPassed : row.human.passed;
      if (typeof truth !== "boolean" || typeof row.predictedPassed !== "boolean") continue;
      labeled++;
      if (truth) positiveLabels++; else negativeLabels++;
      if (truth && row.predictedPassed) acceptedCorrect++;
      if (!truth && !row.predictedPassed) rejectedIncorrect++;
      if (!truth && row.predictedPassed) falseAccept++;
      if (truth && !row.predictedPassed) falseReject++;
    }
    return { variant, records: rows.length, errors: rows.filter((row) => row.error).length, labeled,
      acceptedCorrect, rejectedIncorrect, falseAccept, falseReject, positiveLabels, negativeLabels,
      falseAcceptRate: negativeLabels ? falseAccept / negativeLabels : null,
      falseRejectRate: positiveLabels ? falseReject / positiveLabels : null,
      humanLabeled, humanPassed, humanPassRate: humanLabeled ? humanPassed / humanLabeled : null,
      statusCounts, unresolvedBoundaryReviews };
  }).filter((row) => row.records > 0);
}

export function validateAnnotations(input: unknown): asserts input is HumanAnnotation[] {
  if (!Array.isArray(input)) throw new Error("人工标注必须是数组。");
  const keys = new Set<string>();
  for (const row of input) {
    if (!row || typeof row !== "object" || typeof row.caseId !== "string" || !EVALUATION_VARIANTS.includes(row.variant) || typeof row.draftText !== "string" || typeof row.passed !== "boolean" || typeof row.reviewer !== "string" || !row.reviewer.trim() || typeof row.notes !== "string") throw new Error("人工标注字段无效；必须包括 caseId/variant/draftText/passed/reviewer/notes。");
    const key = JSON.stringify([row.caseId, row.variant, row.draftText]);
    if (keys.has(key)) throw new Error("人工标注包含重复记录。");
    keys.add(key);
  }
}

export function applyHumanAnnotations(records: readonly EvaluationRecord[], annotations: HumanAnnotation[]): EvaluationRecord[] {
  validateAnnotations(annotations);
  for (const annotation of annotations) {
    if (!records.some((row) => !row.error && row.mode === "generate" && row.caseId === annotation.caseId && row.variant === annotation.variant && row.draftText === annotation.draftText)) throw new Error(`人工标注未匹配生成稿：${annotation.caseId}/${annotation.variant}`);
  }
  return records.map((row) => {
    const annotation = annotations.find((item) => item.caseId === row.caseId && item.variant === row.variant && item.draftText === row.draftText);
    return annotation ? { ...row, human: { passed: annotation.passed, reviewer: annotation.reviewer, notes: annotation.notes } } : row;
  });
}

export async function evaluateDataset(input: unknown, options: EvaluationOptions = {}, dependencies?: EvaluationDependencies) {
  validateDataset(input);
  const mode = options.mode ?? "generate";
  if (mode !== "generate" && mode !== "judge") throw new Error("mode 必须是 generate 或 judge。");
  const variants = options.variants ?? (mode === "judge" ? ["dual", "guarded"] : [...EVALUATION_VARIANTS]);
  if (!variants.length || new Set(variants).size !== variants.length || variants.some((v) => !EVALUATION_VARIANTS.includes(v))) throw new Error("variants 必须是互不重复的已知配置。");
  if (mode === "judge" && variants.some((v) => v === "single" || v === "boundary")) throw new Error("judge 仅支持 dual/guarded；boundary 对比需要完整 generate 工作流。");
  for (const [key, min] of [["maxAttempts", 1], ["chunkSize", 0]] as const) {
    const value = options[key];
    if (value !== undefined && (!Number.isInteger(value) || value < min)) throw new Error(`${key} 无效。`);
  }
  if (options.annotations) validateAnnotations(options.annotations);
  if (mode === "judge" && input.some((item) => item.candidateDraft === undefined || typeof item.expectedPassed !== "boolean")) throw new Error("judge 每例均需 candidateDraft 和 expectedPassed 人工预设标签。");
  const counts = Object.fromEntries([...new Set(input.map((item) => item.category))].map((category) => [category, input.filter((item) => item.category === category).length]));
  if (!options.run) return { schemaVersion: 1, execution: "validate-only" as const, mode, cases: input.length, categories: counts, variants, records: [] as EvaluationRecord[], summary: [] as ReturnType<typeof summarizeEvaluation> };
  if (!dependencies) throw new Error("执行评测需要提供延迟模型配置解析器。");
  const base = await dependencies.resolveOptions();
  const skills = await resolveInjectedSkills(base);
  const now = dependencies.now ?? Date.now;
  const records: EvaluationRecord[] = [];
  for (const item of input) for (const variant of variants) {
    const config = { review: variant !== "single", enableGuardrails: variant === "guarded" || variant === "boundary", boundaryReview: variant === "boundary",
      maxAttempts: options.maxAttempts ?? 3, chunkSize: item.chunkSize ?? options.chunkSize ?? 2000,
      glossary: item.glossary ?? base.glossary ?? [], thinkingLevel: base.thinkingLevel ?? "off", reviewThinkingLevel: base.reviewThinkingLevel ?? base.thinkingLevel ?? "off",
      skills, skillNames: base.skillNames ?? [], skillsDir: base.skillsDir,
      systemPrompt: base.systemPrompt, reviewSystemPrompt: base.reviewSystemPrompt };
    const row: EvaluationRecord = { caseId: item.id, category: item.category, variant, mode,
      originalText: item.originalText, mustPreserve: item.mustPreserve, allowedEdits: item.allowedEdits,
      candidateDraft: item.candidateDraft, expectedPassed: item.expectedPassed, config,
      models: { polish: modelMetadata(base.model), review: modelMetadata(base.reviewModel ?? base.model) }, elapsedMs: 0,
      requestCounts: { polish: 0, review: 0, total: 0 },
      human: { passed: null, reviewer: "", notes: "" } };
    const start = now();
    try {
      if (mode === "generate") {
        const result = await (dependencies.polish ?? polishText)(item.originalText, { ...base, ...config,
          skillNames: [], // 已在评测开始时解析；各样例复用同一组实际 Skill。
          onEvent: (event) => {
            if (event.type === "turn_start") row.requestCounts.polish++;
            base.onEvent?.(event);
          },
          onReviewEvent: (event) => {
            if (event.type === "turn_start") row.requestCounts.review++;
            base.onReviewEvent?.(event);
          },
        });
        row.draftText = result.polishedText;
        row.predictedPassed = config.review ? result.status === "passed" : undefined;
        row.result = withoutMessages(result);
      } else {
        const result = await (dependencies.judge ?? reviewPolishDraft)(item.originalText, item.candidateDraft!, {
          models: base.reviewModels ?? base.models, model: base.reviewModel ?? base.model,
          glossary: config.glossary, skills, thinkingLevel: config.reviewThinkingLevel,
          systemPrompt: base.reviewSystemPrompt, signal: base.signal,
          onEvent: (event) => {
            if (event.type === "turn_start") row.requestCounts.review++;
            base.onReviewEvent?.(event);
          },
          fidelityChecks: config.enableGuardrails ? runFidelityChecks(item.originalText, item.candidateDraft!, { glossary: config.glossary }) : undefined,
        });
        row.draftText = item.candidateDraft;
        row.predictedPassed = result.review.passed;
        row.result = { ...withoutMessages(result) as object, totalUsage: { polish: sumUsage([]), review: sumUsage([result.usage]), total: sumUsage([result.usage]) } };
      }
    } catch (error) {
      row.error = { name: error instanceof Error ? error.name : "Error", message: error instanceof Error ? error.message : String(error) };
    }
    row.elapsedMs = now() - start;
    row.requestCounts.total = row.requestCounts.polish + row.requestCounts.review;
    records.push(row);
  }
  const annotated = applyHumanAnnotations(records, options.annotations ?? []);
  return { schemaVersion: 1, execution: "run" as const, createdAt: new Date().toISOString(), mode, cases: input.length, categories: counts, variants, records: annotated, summary: summarizeEvaluation(annotated) };
}
