export const DEFAULT_CHUNK_SIZE = 2000;
export const DEFAULT_CONTEXT_MAX_CHARS = 240;

export interface ChunkOptions {
  /** 单块最大字符数（默认 2000；传 0 表示关闭分块，整篇单块处理） */
  maxChunkChars?: number;
}

export interface TextChunk {
  index: number;
  total: number;
  text: string;
}

export function parseChunkSize(raw: number | string | undefined): number {
  if (raw === undefined || raw === "") {
    return DEFAULT_CHUNK_SIZE;
  }
  const value = typeof raw === "number" ? raw : Number(raw.trim());
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`无效的分块大小 "${raw}"，必须为大于等于 0 的整数（0 表示关闭分块）。`);
  }
  return value;
}

export function splitTranscriptIntoChunks(rawText: string, options: ChunkOptions = {}): TextChunk[] {
  const normalized = rawText.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];

  const maxChars = parseChunkSize(options.maxChunkChars);
  if (maxChars === 0 || normalized.length <= maxChars) {
    return [{ index: 1, total: 1, text: normalized }];
  }

  const chunks: TextChunk[] = [];
  let start = 0;
  while (start < normalized.length) {
    let end = Math.min(start + maxChars, normalized.length);
    if (end < normalized.length) {
      // Keep punctuation and internal whitespace verbatim, including foreign terms.
      const window = normalized.slice(start, end);
      for (const boundary of [/\n\s*\n/g, /\n/g, /[。！？!?;；]/g, /[，,、：:\s]/g]) {
        let last = 0;
        for (const match of window.matchAll(boundary)) last = match.index! + match[0].length;
        if (last >= maxChars / 2) {
          end = start + last;
          break;
        }
      }
      if (/[\uDC00-\uDFFF]/.test(normalized[end])) end += end - start === 1 ? 1 : -1;
    }
    const text = normalized.slice(start, end).trim();
    if (text) chunks.push({ index: chunks.length + 1, total: 0, text });
    start = end;
    while (start < normalized.length && /\s/.test(normalized[start])) start++;
  }
  for (const chunk of chunks) chunk.total = chunks.length;
  return chunks;
}

export function extractTailContext(
  polishedText: string,
  maxChars: number = DEFAULT_CONTEXT_MAX_CHARS,
): string {
  const normalized = polishedText.replace(/\r\n/g, "\n").trim();
  if (!normalized || maxChars <= 0) return "";
  if (normalized.length <= maxChars) return normalized;

  const sentences = splitByDelimiter(normalized, /(?<=[。！？!?；;])\s*|\n+/);
  if (sentences.length <= 1) {
    return safeTail(normalized, maxChars);
  }

  const selected: string[] = [];
  let totalLen = 0;
  for (let i = sentences.length - 1; i >= 0; i--) {
    const sentence = sentences[i];
    if (selected.length > 0 && totalLen + sentence.length + 1 > maxChars) break;
    selected.unshift(sentence);
    totalLen += sentence.length + 1;
    if (selected.length >= 2 || totalLen >= maxChars) break;
  }

  const joined = selected.join(" ").trim();
  return safeTail(joined, maxChars);
}

function safeTail(text: string, limit: number): string {
  return text.slice(-limit).replace(/^[\uDC00-\uDFFF]/, "").trim();
}

function splitByDelimiter(text: string, pattern: RegExp): string[] {
  return text
    .split(pattern)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}
