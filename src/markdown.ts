import { createHash } from "node:crypto";
import { basename, extname } from "node:path";

const BILI_PART_RE = /^(BV[0-9A-Za-z]+)_p(\d+)$/;
const DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})\s*-\s*/;
const TRAILING_BRACKET_ID_RE = /\s*\[([0-9A-Za-z_-]+)\]\s*$/;
const PART_SUFFIX_RE = /\s+p0*(\d+)(?:\s+(.+))?$/i;
const FORBIDDEN_FILENAME_CHARS_RE = /[<>:"/\\|?*\x00-\x1f]/g;
const PART_HEADING_RE = /^##\s+P(\d+)(?:\s+(.*))?$/;

export interface ParsedVideoId {
  videoId: string;
  partIndex: number;
  sourceVideoId: string;
  isMultiPartId: boolean;
}

export interface ParsedSourceFileName {
  publishDate: string | null;
  videoTitle: string;
  partTitle: string | null;
  sourceVideoId: string | null;
  videoId: string;
  partIndex: number;
  isMultiPartId: boolean;
}

export interface MarkdownPart {
  partIndex: number;
  partTitle?: string | null;
  body: string;
}

export interface ParsedVideoMarkdown {
  title: string;
  parts: MarkdownPart[];
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex");
}

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function normalizeBodyText(text: string): string {
  return normalizeLineEndings(text).trim();
}

export function parseSourceVideoId(rawVideoId: string): ParsedVideoId {
  const trimmed = rawVideoId.trim();
  const match = BILI_PART_RE.exec(trimmed);
  if (match) {
    return {
      videoId: match[1],
      partIndex: Number(match[2]),
      sourceVideoId: trimmed,
      isMultiPartId: true,
    };
  }
  return {
    videoId: trimmed,
    partIndex: 1,
    sourceVideoId: trimmed,
    isMultiPartId: false,
  };
}

export function extractPartTitle(rawTitle: string, partIndex: number, isMultiPart: boolean): {
  baseTitle: string;
  partTitle: string | null;
} {
  const clean = rawTitle.replace(/[\r\n]+/g, " ").trim();
  if (!isMultiPart) {
    return { baseTitle: clean, partTitle: null };
  }
  const match = PART_SUFFIX_RE.exec(clean);
  if (match && Number(match[1]) === partIndex) {
    const base = clean.slice(0, match.index).trim();
    const sub = (match[2] ?? "").trim();
    return {
      baseTitle: base || clean,
      partTitle: sub || null,
    };
  }
  return { baseTitle: clean, partTitle: null };
}

export function parseSourceFileName(fileName: string, fallbackVideoId?: string | null): ParsedSourceFileName {
  const base = basename(fileName);
  const ext = extname(base);
  let stem = ext ? base.slice(0, -ext.length) : base;

  let publishDate: string | null = null;
  const dateMatch = DATE_PREFIX_RE.exec(stem);
  if (dateMatch) {
    publishDate = dateMatch[1];
    stem = stem.slice(dateMatch[0].length).trim();
  }

  let bracketId: string | null = null;
  const idMatch = TRAILING_BRACKET_ID_RE.exec(stem);
  if (idMatch) {
    bracketId = idMatch[1];
    stem = stem.slice(0, idMatch.index).trim();
  }

  const rawId = (fallbackVideoId?.trim() || bracketId || "").trim();
  const parsedId = rawId
    ? parseSourceVideoId(rawId)
    : { videoId: sanitizeFileNameSegment(stem, 48) || "untitled", partIndex: 1, sourceVideoId: "", isMultiPartId: false };

  const { baseTitle, partTitle } = extractPartTitle(stem, parsedId.partIndex, parsedId.isMultiPartId);

  return {
    publishDate,
    videoTitle: baseTitle || parsedId.videoId,
    partTitle,
    sourceVideoId: parsedId.sourceVideoId || null,
    videoId: parsedId.videoId,
    partIndex: parsedId.partIndex,
    isMultiPartId: parsedId.isMultiPartId,
  };
}

export function sanitizeFileNameSegment(raw: string, maxChars = 80): string {
  const cleaned = raw
    .replace(FORBIDDEN_FILENAME_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  const sliced = cleaned.length > maxChars ? cleaned.slice(0, maxChars).trim() : cleaned;
  return sliced.replace(/[. ]+$/g, "").trim();
}

export function buildVideoMarkdownRelPath(
  sourceGroup: string,
  videoId: string,
  title: string,
  publishDate?: string | null,
): string {
  const safeTitle = sanitizeFileNameSegment(title, 80) || videoId;
  const datePrefix = publishDate && /^\d{4}-\d{2}-\d{2}/.test(publishDate) ? `${publishDate.slice(0, 10)} - ` : "";
  return `output/${sourceGroup}/${datePrefix}${safeTitle} [${videoId}].md`;
}

export function formatPartLabel(partIndex: number, maxPartIndex: number): string {
  const width = maxPartIndex >= 100 ? 3 : 2;
  return `P${String(partIndex).padStart(width, "0")}`;
}

export function renderVideoMarkdown(title: string, parts: MarkdownPart[]): string {
  const cleanTitle = title.replace(/[\r\n]+/g, " ").trim();
  if (!cleanTitle) {
    throw new Error("Video title cannot be empty.");
  }
  if (parts.length === 0) {
    throw new Error(`Video "${cleanTitle}" has no parts to render.`);
  }

  const ordered = [...parts].sort((a, b) => a.partIndex - b.partIndex);

  if (ordered.length === 1 && ordered[0].partIndex === 1 && !ordered[0].partTitle) {
    const body = normalizeBodyText(ordered[0].body);
    if (!body) {
      throw new Error(`Empty polished body for video "${cleanTitle}".`);
    }
    return `# ${cleanTitle}\n\n${body}\n`;
  }

  const maxPartIndex = ordered[ordered.length - 1].partIndex;
  const sections: string[] = [`# ${cleanTitle}`];
  for (const part of ordered) {
    const body = normalizeBodyText(part.body);
    if (!body) {
      throw new Error(`Empty polished body for video "${cleanTitle}" part ${part.partIndex}.`);
    }
    const label = formatPartLabel(part.partIndex, maxPartIndex);
    const subtitle = part.partTitle?.replace(/[\r\n]+/g, " ").trim();
    const heading = subtitle ? `## ${label} ${subtitle}` : `## ${label}`;
    sections.push(`${heading}\n\n${body}`);
  }
  return `${sections.join("\n\n")}\n`;
}

export function parseVideoMarkdown(markdown: string): ParsedVideoMarkdown {
  const normalized = normalizeLineEndings(markdown);
  const lines = normalized.split("\n");
  let idx = 0;
  while (idx < lines.length && lines[idx].trim() === "") idx += 1;
  if (idx >= lines.length || !lines[idx].startsWith("# ")) {
    throw new Error("Invalid video markdown: missing '# <title>' header.");
  }
  const title = lines[idx].slice(2).trim();
  idx += 1;

  const restLines = lines.slice(idx);
  const headingIndices: Array<{ lineIdx: number; partIndex: number; partTitle: string | null }> = [];
  for (let i = 0; i < restLines.length; i++) {
    const match = PART_HEADING_RE.exec(restLines[i]);
    if (match) {
      const sub = (match[2] ?? "").trim();
      headingIndices.push({
        lineIdx: i,
        partIndex: Number(match[1]),
        partTitle: sub || null,
      });
    }
  }

  if (headingIndices.length === 0) {
    const body = restLines.join("\n").trim();
    return {
      title,
      parts: [{ partIndex: 1, partTitle: null, body }],
    };
  }

  const parts: MarkdownPart[] = [];
  for (let i = 0; i < headingIndices.length; i++) {
    const current = headingIndices[i];
    const endLine = i + 1 < headingIndices.length ? headingIndices[i + 1].lineIdx : restLines.length;
    const body = restLines.slice(current.lineIdx + 1, endLine).join("\n").trim();
    parts.push({
      partIndex: current.partIndex,
      partTitle: current.partTitle,
      body,
    });
  }

  return { title, parts };
}
