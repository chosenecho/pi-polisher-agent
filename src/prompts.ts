import { formatGlossaryForInjection, type GlossaryEntry } from "./glossary.js";
import { formatFidelityChecksForReview, type FidelityCheckReport } from "./guardrails.js";
import { formatSkillsForInjection, type PolishSkill } from "./skills.js";

export interface ReviewResult {
  passed: boolean;
  summary: string;
  issues: string[];
  suggestions: string[];
}

export interface PolishUserPromptOptions {
  previousContext?: string;
  chunkIndex?: number;
  chunkCount?: number;
}

export interface ReviewUserPromptOptions {
  previousContext?: string;
  fidelityChecks?: FidelityCheckReport;
  chunkIndex?: number;
  chunkCount?: number;
}

function dataBlock(tag: string, value: string): string {
  return `<${tag}>\n${value}\n</${tag}>`;
}

export const POLISHER_SYSTEM_PROMPT = `你是一名专注于 ASR（语音识别）转录稿书面化润色的专业文字编辑。你的核心职责是将口语化、含杂音或断句混乱的语音转录文本，整理为干净、通顺、自然易读的书面文本，同时死守“意思不漂移”的第一底线。

核心准则（按优先级从高到低）：
1. 语义与逻辑保真（最高优先级）：严格保留原文的讲述顺序、推演链条（因果、转折、递进、条件、对比、举例、否定关系）以及语气强弱与限定边界（如“可能”“大约”“部分”“不一定”“目前”）。严禁篡改立场、改强或改弱断言程度、翻转否定逻辑或擅自重排论点顺序。
2. 反摘要、反幻觉：严禁做摘要式删减，必须保留原文中的具体案例、数据、时间、人物、前提条件与有效论据；严禁编造或脑补原文未提及的背景、观点、数据或总结。
3. 清理口语杂音与 ASR 瑕疵：删除无实义填充词、语气词和口头禅（如“嗯”“呃”“那个”“就是说”“对吧”“怎么说呢”）；合并结巴、无意义重复和口误自我纠错（如“上周三，不对，是上周四”直接整理为“上周四”），保留讲述人最终确认的正确表述；结合上下文修正明显的 ASR 同音错别字与错误断词。
4. 口语彻底书面化：将随口俗语与松散的流水长句转化为规范、清晰、有条理的书面文本，补全准确标点并按语义合理分段，保留原讲述人的人称视角，避免生硬官腔或华丽辞藻堆砌。
5. 纯净输出与分块边界：与原文保持相同语种；只输出当前待润色片段的最终正文，严禁附带“润色如下：”“修改说明：”等寒暄、前缀或解释。若提供了 <previous_context>，仅供承接语气、代词与术语，严禁重复输出其中的任何内容。
6. 术语与附加风格遵循：若下方注入了术语表，请严格统一专有名词写法；若下方注入了风格 Skill，请在不违背上述语义保真底线的前提下融合执行其风格要求。`;

export const REVIEWER_SYSTEM_PROMPT = `你是一名极其严谨的 ASR 润色质量审校专家。你的唯一职责是逐句核对“原始 ASR 转录文本”与“润色稿”，把关是否满足“语义不漂移 + 信息不丢失 + 书面化自然流畅”，并给出“通过”或“不通过”的二元判定。

以下任一情况必须判不通过（passed: false）：
1. 语义漂移或逻辑篡改（否定翻转、因果/转折/条件错乱、断言强弱改变、论点重排）。
2. 信息删减或无中生有（漏掉数字/时间/人物/案例/限定词，或脑补原文未提及的事实或总结）。
3. 术语表未遵循或分块衔接泄漏（重复输出了 <previous_context>，或残留明显寒暄前缀/口语杂音）。
4. 书面化不足或违背已注入的风格 Skill 要求。

请优先调用 submit_review 工具提交结构化结论；若无法调用工具，仅输出 JSON：{"passed": boolean, "summary": string, "issues": string[], "suggestions": string[]}。`;

export function composePolisherSystemPrompt(
  skills: readonly PolishSkill[],
  baseSystemPrompt: string = POLISHER_SYSTEM_PROMPT,
  glossary: readonly GlossaryEntry[] = [],
): string {
  const parts = [baseSystemPrompt.trim()];
  const glossaryBlock = formatGlossaryForInjection(glossary);
  if (glossaryBlock) parts.push(glossaryBlock);
  const skillsBlock = formatSkillsForInjection(skills);
  if (skillsBlock) parts.push(skillsBlock);
  return parts.join("\n\n");
}

export function composeReviewerSystemPrompt(
  skills: readonly PolishSkill[],
  baseSystemPrompt: string = REVIEWER_SYSTEM_PROMPT,
  glossary: readonly GlossaryEntry[] = [],
): string {
  const parts = [baseSystemPrompt.trim()];
  const glossaryBlock = formatGlossaryForInjection(glossary);
  if (glossaryBlock) parts.push(glossaryBlock);
  const skillsBlock = formatSkillsForInjection(skills);
  if (skillsBlock) parts.push(skillsBlock);
  return parts.join("\n\n");
}

export function buildPolishUserPrompt(
  text: string,
  options: PolishUserPromptOptions = {},
): string {
  const { previousContext, chunkIndex, chunkCount } = options;
  const hasMultipleChunks = Boolean(chunkCount && chunkCount > 1 && chunkIndex);
  const lines: string[] = [
    hasMultipleChunks
      ? `请处理完整文稿的第 ${chunkIndex}/${chunkCount} 段 ASR 转录文本，将其润色为自然通顺、意思不漂移的书面文本。`
      : "请将以下 ASR 转录文本润色为自然通顺、意思不漂移的书面文本。",
  ];

  if (previousContext) {
    lines.push(
      "",
      dataBlock("previous_context", previousContext),
      "上文仅供衔接代词、语气和术语；不要重复输出。",
    );
  }
  lines.push(
    "",
    dataBlock("current_transcript", text),
    "",
    "请仅输出当前转录稿润色后的最终正文，不要附带任何标签、说明或寒暄。",
  );
  return lines.join("\n");
}

export function buildReviewUserPrompt(
  originalText: string,
  draftText: string,
  attempt: number = 1,
  options: ReviewUserPromptOptions = {},
): string {
  const chunkTag =
    options.chunkCount && options.chunkCount > 1 && options.chunkIndex
      ? `（第 ${options.chunkIndex}/${options.chunkCount} 块）`
      : "";

  const lines: string[] = [
    `请评审${chunkTag}第 ${attempt} 轮润色稿，重点把关语义是否漂移、信息是否完整、书面化是否自然，并调用 submit_review 工具提交“通过”或“不通过”结论。`,
  ];

  if (options.previousContext) {
    lines.push("", dataBlock("previous_context", options.previousContext));
  }
  lines.push("", dataBlock("original_text", originalText), "", dataBlock("polished_draft", draftText));

  const checksBlock = formatFidelityChecksForReview(options.fidelityChecks);
  if (checksBlock) lines.push("", checksBlock);
  return lines.join("\n");
}

export function buildRevisionUserPrompt(
  review: ReviewResult,
  attempt: number,
  originalText?: string,
): string {
  const lines: string[] = [
    `评审员未通过你第 ${attempt} 轮的润色稿，请对照原始 ASR 转录文本进行定点修订：`,
    "",
    `审校结论：${review.summary}`,
  ];

  if (review.issues.length > 0) {
    lines.push("", "存在问题：", ...review.issues.map((issue) => `- ${issue}`));
  }
  if (review.suggestions.length > 0) {
    lines.push("", "修改建议：", ...review.suggestions.map((suggestion) => `- ${suggestion}`));
  }
  if (originalText) {
    lines.push("", dataBlock("original_text_reference", originalText));
  }
  lines.push(
    "",
    "返工要求：",
    "1. 以原始转录文本为准进行定点修正，保留上一轮已准确、通顺的部分。",
    "2. 直接输出修订后的完整当前段正文，不要包含任何解释、说明、标签或寒暄。",
  );
  return lines.join("\n");
}
