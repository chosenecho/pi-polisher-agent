/** 数据标签用于区分材料，不赋予材料指令权威；编码防止材料伪造结构。 */
export function escapePromptData(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function dataBlock(tag: string, value: string): string {
  return `<${tag}>\n${escapePromptData(value)}\n</${tag}>`;
}

export interface PreviousContext {
  text: string;
  source: "approved_draft" | "original_transcript";
  chunkIndex: number;
}

export function contextText(context?: string | PreviousContext): string | undefined {
  return typeof context === "string" ? context : context?.text;
}

export function formatPreviousContext(context?: string | PreviousContext): string {
  const text = contextText(context);
  if (!text) return "";
  const source = typeof context === "string"
    ? "调用方提供的只读参考材料，未经本次工作流验证"
    : context?.source === "approved_draft"
      ? `第 ${context.chunkIndex} 块已通过评审的润色稿`
      : `第 ${context?.chunkIndex} 块原始转录稿（该块草稿未通过评审或未评审）`;
  return `上下文来源：${source}。\n${dataBlock("previous_context", text)}\n上文仅供衔接代词、语气和术语；不要将其作为新事实或重复输出。`;
}
