export const DEFAULT_CHUNK_SIZE = 2000;
export const DEFAULT_CONTEXT_MAX_CHARS = 240;

export interface ChunkOptions {
  /** 单块最大字符数（默认 2000；传 0 表示关闭分块，整篇单块处理） */
  maxChunkChars?: number;
}

export interface TextChunk {
  /** 从 1 开始的分块序号 */
  index: number;
  /** 总分块数 */
  total: number;
  /** 本块原始文本（CRLF 规范为 LF） */
  text: string;
  /** 在传入原稿中的起始位置，包含；保留原始分隔符以供联合返工。 */
  sourceStart: number;
  /** 在传入原稿中的结束位置，不包含。 */
  sourceEnd: number;
}

interface SourceRange {
  sourceStart: number;
  sourceEnd: number;
}

/**
 * 校验并解析分块字符数配置（0 表示关闭分块）
 */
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

/** 按语义边界分块，同时保留每块在原稿中的位置，避免联合返工改变原始证据。 */
export function splitTranscriptIntoChunks(rawText: string, options: ChunkOptions = {}): TextChunk[] {
  const whole = trimRange(rawText, { sourceStart: 0, sourceEnd: rawText.length });
  if (whole.sourceStart === whole.sourceEnd) return [];
  const maxChars = parseChunkSize(options.maxChunkChars);
  const normalized = rawText.slice(whole.sourceStart, whole.sourceEnd).replace(/\r\n/g, "\n");
  let ranges: SourceRange[];
  if (maxChars === 0 || normalized.length <= maxChars) {
    ranges = [whole];
  } else {
    // Prefix lengths make repeated packing checks O(1), including CRLF normalization.
    const normalizedOffsets = new Uint32Array(rawText.length + 1);
    for (let i = 0; i < rawText.length; i++) {
      normalizedOffsets[i + 1] = normalizedOffsets[i] + (rawText[i] === "\n" && rawText[i - 1] === "\r" ? 0 : 1);
    }
    const paragraphDelimiter = /\n\s*\n/.test(normalized) ? /\r?\n\s*\n+/g : /\r?\n+/g;
    const units = splitSourceRange(rawText, whole, paragraphDelimiter).flatMap((paragraph) => {
      if (rangeLength(normalizedOffsets, paragraph) <= maxChars) return [paragraph];
      const sentences = packRanges(normalizedOffsets, splitSourceRange(rawText, paragraph, /(?<=[。！？!?;；])/g), maxChars);
      return sentences.flatMap((sentence) => {
        if (rangeLength(normalizedOffsets, sentence) <= maxChars) return [sentence];
        const clauses = packRanges(normalizedOffsets, splitSourceRange(rawText, sentence, /(?<=[，,、：:])|\s+/g), maxChars);
        return clauses.flatMap((clause) => {
          if (rangeLength(normalizedOffsets, clause) <= maxChars) return [clause];
          const pieces: SourceRange[] = [];
          for (let start = clause.sourceStart; start < clause.sourceEnd; start += maxChars) {
            pieces.push(trimRange(rawText, { sourceStart: start, sourceEnd: Math.min(start + maxChars, clause.sourceEnd) }));
          }
          return pieces.filter((piece) => piece.sourceStart < piece.sourceEnd);
        });
      });
    });
    ranges = packRanges(normalizedOffsets, units, maxChars);
  }
  return ranges.map((range, index) => ({
    ...range, index: index + 1, total: ranges.length,
    text: rawText.slice(range.sourceStart, range.sourceEnd).replace(/\r\n/g, "\n"),
  }));
}

function trimRange(text: string, range: SourceRange): SourceRange {
  const raw = text.slice(range.sourceStart, range.sourceEnd);
  const sourceStart = range.sourceStart + raw.length - raw.trimStart().length;
  return { sourceStart, sourceEnd: sourceStart + raw.trim().length };
}

function rangeLength(normalizedOffsets: Uint32Array, range: SourceRange): number {
  // All ranges are trimmed, so neither endpoint lies inside a CRLF pair.
  return normalizedOffsets[range.sourceEnd] - normalizedOffsets[range.sourceStart];
}

function splitSourceRange(text: string, range: SourceRange, delimiter: RegExp): SourceRange[] {
  const ranges: SourceRange[] = [];
  let start = range.sourceStart;
  for (const match of text.slice(range.sourceStart, range.sourceEnd).matchAll(delimiter)) {
    const end = range.sourceStart + match.index;
    ranges.push(trimRange(text, { sourceStart: start, sourceEnd: end }));
    start = end + match[0].length;
  }
  ranges.push(trimRange(text, { sourceStart: start, sourceEnd: range.sourceEnd }));
  return ranges.filter((part) => part.sourceStart < part.sourceEnd);
}

function packRanges(normalizedOffsets: Uint32Array, ranges: readonly SourceRange[], maxChars: number): SourceRange[] {
  const packed: SourceRange[] = [];
  for (const range of ranges) {
    const previous = packed.at(-1);
    const merged = previous && { sourceStart: previous.sourceStart, sourceEnd: range.sourceEnd };
    if (merged && rangeLength(normalizedOffsets, merged) <= maxChars) packed[packed.length - 1] = merged;
    else packed.push(range);
  }
  return packed;
}

/**
 * 从上一块润色稿末尾提取 1~2 句作为只读滑动上文，用于承接代词、语气与术语。
 */
export function extractTailContext(
  polishedText: string,
  maxChars: number = DEFAULT_CONTEXT_MAX_CHARS,
): string {
  const normalized = polishedText.replace(/\r\n/g, "\n").trim();
  if (!normalized || maxChars <= 0) {
    return "";
  }
  if (normalized.length <= maxChars) {
    return normalized;
  }

  const sentences = splitByDelimiter(normalized, /(?<=[。！？!?；;])\s*|\n+/);
  if (sentences.length <= 1) {
    return normalized.slice(-maxChars).trim();
  }

  const selected: string[] = [];
  let totalLen = 0;

  for (let i = sentences.length - 1; i >= 0; i--) {
    const sentence = sentences[i].trim();
    if (!sentence) continue;

    if (selected.length > 0 && totalLen + sentence.length + 1 > maxChars) {
      break;
    }

    selected.unshift(sentence);
    totalLen += sentence.length + 1;

    if (selected.length >= 2 || totalLen >= maxChars) {
      break;
    }
  }

  const joined = selected.join(" ").trim();
  if (joined.length > maxChars) {
    return joined.slice(-maxChars).trim();
  }
  return joined;
}

function splitByDelimiter(text: string, pattern: RegExp): string[] {
  return text
    .split(pattern)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}
