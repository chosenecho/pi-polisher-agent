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

  const paraSep = /\n\s*\n/.test(normalized) ? /\n\s*\n+/ : /\n+/;
  const paragraphs = splitByDelimiter(normalized, paraSep);
  const units = paragraphs.flatMap((para) => splitOversized(para, maxChars));
  const packed = packStrings(units, maxChars, "\n\n");

  return packed.map((text, idx) => ({
    index: idx + 1,
    total: packed.length,
    text,
  }));
}

function splitOversized(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];

  const sentences = packStrings(splitByDelimiter(text, /(?<=[。！？!?;；])\s*/), maxChars, "");
  return sentences.flatMap((sentence) => {
    if (sentence.length <= maxChars) return [sentence];
    const clauses = packStrings(splitByDelimiter(sentence, /(?<=[，,、：:])\s*|\s+/), maxChars, "");
    return clauses.flatMap((clause) => {
      if (clause.length <= maxChars) return [clause];
      const slices: string[] = [];
      for (let i = 0; i < clause.length; i += maxChars) {
        const piece = clause.slice(i, i + maxChars).trim();
        if (piece) slices.push(piece);
      }
      return slices;
    });
  });
}

function packStrings(parts: readonly string[], maxChars: number, glue: string): string[] {
  const packed: string[] = [];
  for (const part of parts) {
    const prev = packed.at(-1);
    if (prev !== undefined && prev.length + glue.length + part.length <= maxChars) {
      packed[packed.length - 1] = `${prev}${glue}${part}`;
    } else {
      packed.push(part);
    }
  }
  return packed;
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
    return normalized.slice(-maxChars).trim();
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
  return joined.length > maxChars ? joined.slice(-maxChars).trim() : joined;
}

function splitByDelimiter(text: string, pattern: RegExp): string[] {
  return text
    .split(pattern)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}
