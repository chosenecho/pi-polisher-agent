export interface ReviewResult {
  passed: boolean;
  summary: string;
  issues: string[];
  suggestions: string[];
}

export interface ChunkPromptMeta {
  previousContext?: string;
  chunkIndex?: number;
  chunkCount?: number;
  previousReview?: ReviewResult;
}

function escapeMaterial(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function dataBlock(tag: string, value: string): string {
  return `<${tag}>\n${escapeMaterial(value)}\n</${tag}>`;
}

function isMultiChunk({ chunkIndex, chunkCount }: ChunkPromptMeta): boolean {
  return Boolean(chunkCount && chunkCount > 1 && chunkIndex);
}

export const POLISHER_SYSTEM_PROMPT = `你是一名专注于 ASR（语音识别）转录稿书面化润色的专业文字编辑。你的核心职责是将口语化、含杂音或断句混乱的语音转录文本，整理为干净、通顺、自然易读的书面文本，同时死守“意思不漂移”的第一底线。

核心准则（按优先级从高到低）：
1. 语义与逻辑保真（最高优先级）：严格保留原文的讲述顺序、推演链条（因果、转折、递进、条件、对比、举例、否定关系）以及语气强弱与限定边界（如“可能”“大约”“部分”“不一定”“目前”）。严禁篡改立场、改强或改弱断言程度、翻转否定逻辑或擅自重排论点顺序。
2. 反摘要、反幻觉：严禁做摘要式删减，必须保留原文中的具体案例、数据、时间、人物、前提条件与有效论据；严禁编造或脑补原文未提及的背景、观点、数据或总结。
3. 清理口语杂音与 ASR 瑕疵：删除无实义填充词、语气词和口头禅（如“嗯”“呃”“那个”“就是说”“对吧”“怎么说呢”）；合并结巴、无意义重复和口误自我纠错（如“上周三，不对，是上周四”直接整理为“上周四”），保留讲述人最终确认的正确表述；结合上下文修正明显的 ASR 同音错别字与错误断词。
4. 口语彻底书面化：将随口俗语与松散的流水长句转化为规范、清晰、有条理的书面文本，补全准确标点并按语义合理分段，保留原讲述人的人称视角，避免生硬官腔或华丽辞藻堆砌。
5. 纯净输出与分块边界：与原文保持相同语种；只输出当前待润色片段的最终正文，严禁附带“润色如下：”“修改说明：”等寒暄、前缀或解释。若提供了 <previous_context>，仅供承接语气与代词，严禁重复输出其中的任何内容。`;

export const REVIEWER_SYSTEM_PROMPT = `你是一名极其严谨的 ASR 润色质量审校专家。你的唯一职责是逐句核对“原始 ASR 转录文本”与“润色稿”，把关是否满足“语义不漂移 + 信息不丢失 + 书面化自然流畅”，并给出结构化的评审结论（passed: true | false）。

判定标准：
- passed: true：语义与逻辑保真、信息完整、无上文泄漏或寒暄前缀，且书面化自然流畅，可直接交付。
- passed: false：出现以下任一问题必须打回：
  1. 语义漂移或逻辑篡改（否定翻转、因果/转折/条件错乱、断言强弱改变、论点重排）。
  2. 信息删减或无中生有（漏掉数字/时间/人物/案例/限定词、摘要式砍段，或脑补原文未提及的事实或总结）。
  3. 分块衔接泄漏（重复输出了 <previous_context>）、残留明显寒暄前缀（如“润色如下：”）或大量未清理的口语杂音/生肉断句。

注意：中文数字与阿拉伯数字的等值规范化（如“四十五”→“45”）、ASR 明显同音误识纠错以及清理口语重复/口误自纠，均属于合理的书面化润色，不应误判为错误。

请优先调用 submit_review 工具提交结构化结论；若无法调用工具，仅输出 JSON：{"passed": boolean, "summary": string, "issues": string[], "suggestions": string[]}。`;

export function buildPolishUserPrompt(text: string, options: ChunkPromptMeta = {}): string {
  const { previousContext, chunkIndex, chunkCount } = options;
  const lines: string[] = [
    isMultiChunk(options)
      ? `请处理完整文稿的第 ${chunkIndex}/${chunkCount} 段 ASR 转录文本，将其润色为自然通顺、意思不漂移的书面文本。`
      : "请将以下 ASR 转录文本润色为自然通顺、意思不漂移的书面文本。",
  ];

  if (previousContext) {
    lines.push("", dataBlock("previous_context", previousContext), "上文仅供衔接代词与语气；不要重复输出。");
  }
  lines.push("", dataBlock("current_transcript", text), "", "请仅输出当前转录稿润色后的最终正文，不要附带任何标签、说明或寒暄。");
  return lines.join("\n");
}

export function buildReviewUserPrompt(
  originalText: string,
  draftText: string,
  attempt: number = 1,
  options: ChunkPromptMeta = {},
): string {
  const chunkTag = isMultiChunk(options) ? `（第 ${options.chunkIndex}/${options.chunkCount} 块）` : "";

  const lines: string[] = [
    `请评审${chunkTag}第 ${attempt} 轮润色稿，重点把关语义是否漂移、信息是否完整、书面化是否自然，并调用 submit_review 工具提交结论。`,
  ];

  if (options.previousContext) {
    lines.push("", dataBlock("previous_context", options.previousContext));
  }
  if (options.previousReview && !options.previousReview.passed) {
    const prevLines = [`上一轮评审结论：${options.previousReview.summary}`];
    if (options.previousReview.issues.length > 0) {
      prevLines.push(...options.previousReview.issues.map((issue) => `- ${issue}`));
    }
    lines.push(
      "",
      dataBlock("previous_review", prevLines.join("\n")),
      "请重点核验上述问题是否已修正；不得与上一轮已确认的合理改法自相矛盾。",
    );
  }
  lines.push("", dataBlock("original_text", originalText), "", dataBlock("polished_draft", draftText));
  return lines.join("\n");
}

export function buildRevisionUserPrompt(
  review: ReviewResult,
  attempt: number,
  originalText: string,
): string {
  const lines: string[] = [
    `评审员未通过你第 ${attempt} 轮的润色稿，请对照原始 ASR 转录文本进行定点修订：`,
    "",
    `审校结论：${escapeMaterial(review.summary)}`,
  ];

  if (review.issues.length > 0) {
    lines.push("", "存在问题：", ...review.issues.map((issue) => `- ${escapeMaterial(issue)}`));
  }
  if (review.suggestions.length > 0) {
    lines.push("", "修改建议：", ...review.suggestions.map((suggestion) => `- ${escapeMaterial(suggestion)}`));
  }
  lines.push(
    "",
    dataBlock("original_text_reference", originalText),
    "",
    "返工要求：",
    "1. 以原始转录文本为准进行定点修正，保留上一轮已准确、通顺的部分。",
    "2. 直接输出修订后的完整当前段正文，不要包含任何解释、说明、标签或寒暄。",
  );
  return lines.join("\n");
}

export function buildContinuationUserPrompt(partialDraft: string): string {
  const trimmed = partialDraft.trim();
  if (!trimmed) {
    return [
      "你上一轮思考过程触及单次输出长度上限，尚未输出任何润色正文。",
      "请直接输出当前分块的完整润色正文：聚焦语义保真与书面化，避免冗长重复推敲，不要附带任何说明、标签或寒暄。",
    ].join("\n");
  }

  const tail = trimmed.length > 240 ? trimmed.slice(-240) : trimmed;
  return [
    "你上一条润色输出因单次输出长度上限被截断，请紧接已输出的末尾无缝续写剩余部分：",
    "",
    dataBlock("already_written_tail", tail),
    "",
    "续写要求：",
    "1. 严格从上述末尾之后接着写，不要重复已输出的内容，也不要从头重写。",
    "2. 只输出剩余部分的正文，不要附带任何解释、说明、标签或寒暄。",
  ].join("\n");
}

export function buildReviewContinuationPrompt(): string {
  return "你上一轮审校因单次输出长度上限被截断，尚未提交评审结论。请直接调用 submit_review 工具提交结构化结论，总结与问题清单保持简洁准确。";
}

export function buildReviewFormatRetryPrompt(): string {
  return "你上一条回复未调用 submit_review 工具，也未包含合法 JSON。请立即调用 submit_review 工具提交审校结论；若无法调用工具，请仅输出一个合法 JSON 对象：{\"passed\": boolean, \"summary\": string, \"issues\": string[], \"suggestions\": string[]}，不要附带其他说明文字。";
}

const correctionRule = "\n只有讲者明确撤回前述内容时才按改口合并。相邻的时间、立场或归属可以分别描述同一对象的不同方面，不能为了消除表面矛盾而删除任一信息。评审建议也须以原文为准。";
export const faithfulOptions = {
  polisherPrompt: POLISHER_SYSTEM_PROMPT + "\n每段保留人物关系，分清谁在引用、谁持有、谁托管、谁作决定。代词不清时保留原有歧义。哲学术语同音误识只有当本段有明确证据时才修正，不要为了消除生词而补全。外文原词及并列的中文解释均须保留。保留带有反驳和强调作用的反问，删除无意义的复读。" + correctionRule,
  reviewerPrompt: REVIEWER_SYSTEM_PROMPT + "\n对照原文核查动作主体、对象与归属。检查是否缺失有独立含义的整句。原文自身存在歧义时，保留原词是合理的，不能要求猜测具体术语。每项打回意见提供短原文证据和对应稿文，只修明确错误。不可因原文事实存疑而指示改写事实。" + correctionRule,
};
