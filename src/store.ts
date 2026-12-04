import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { basename, dirname, extname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const BILI_PART_RE = /^(BV[0-9A-Za-z]+)_p(\d+)$/;
const DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})\s*-\s*/;
const TRAILING_ID_RE = /\s*\[([0-9A-Za-z_-]+)\]\s*$/;
const PART_SUFFIX_RE = /\s+p0*(\d+)(?:\s+(.+))?$/i;
const FORBIDDEN_CHARS_RE = /[<>:"/\\|?*\x00-\x1f]/g;
const PART_HEADING_RE = /^##\s+P(\d+)(?:\s+(.*))?$/;

export type VideoStatus = "pending" | "partial" | "completed" | "failed";
export type PartStatus = "pending" | "completed" | "failed";

export interface MarkdownPart {
  partIndex: number;
  partTitle?: string | null;
  body: string;
}

export interface ParsedSourceFile {
  publishDate: string | null;
  videoTitle: string;
  partTitle: string | null;
  sourceVideoId: string;
  videoId: string;
  partIndex: number;
  isMultiPartId: boolean;
}

export interface VideoRow {
  sourceGroup: string;
  videoId: string;
  publishDate: string | null;
  title: string;
  partCount: number;
  status: VideoStatus;
  modelId: string | null;
  inputChars: number;
  outputChars: number;
  outputPath: string | null;
  outputSha256: string | null;
  updatedAt: string;
}

export interface VideoPartRow {
  sourceGroup: string;
  videoId: string;
  partIndex: number;
  sourceVideoId: string;
  partTitle: string | null;
  sourceFile: string;
  sourceSha256: string;
  inputChars: number;
  status: PartStatus;
  modelId: string | null;
  chunkSize: number;
  totalChunks: number;
  completedChunks: number;
  attempts: number;
  outputChars: number;
  outputSha256: string | null;
  error: string | null;
  updatedAt: string;
}

export interface UpsertPartInput {
  sourceGroup: string;
  videoId: string;
  partIndex: number;
  sourceVideoId: string;
  partTitle: string | null;
  sourceFile: string;
  sourceSha256: string;
  inputChars: number;
  status: PartStatus;
  modelId?: string | null;
  chunkSize?: number;
  totalChunks?: number;
  completedChunks?: number;
  attempts?: number;
  outputChars?: number;
  outputSha256?: string | null;
  error?: string | null;
  updatedAt?: string;
}

export interface WorkspaceSummary {
  totalVideos: number;
  completedVideos: number;
  partialVideos: number;
  failedVideos: number;
  pendingVideos: number;
  totalParts: number;
  completedParts: number;
  failedParts: number;
  pendingParts: number;
  byGroup: Array<{
    sourceGroup: string;
    videos: number;
    completedVideos: number;
    parts: number;
    outputChars: number;
  }>;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS videos (
  source_group   TEXT NOT NULL,
  video_id       TEXT NOT NULL,
  publish_date   TEXT,
  title          TEXT NOT NULL,
  part_count     INTEGER NOT NULL DEFAULT 1,
  status         TEXT NOT NULL,
  model_id       TEXT,
  input_chars    INTEGER NOT NULL DEFAULT 0,
  output_chars   INTEGER NOT NULL DEFAULT 0,
  output_path    TEXT,
  output_sha256  TEXT,
  updated_at     TEXT NOT NULL,
  PRIMARY KEY (source_group, video_id)
);

CREATE TABLE IF NOT EXISTS video_parts (
  source_group     TEXT NOT NULL,
  video_id         TEXT NOT NULL,
  part_index       INTEGER NOT NULL,
  source_video_id  TEXT NOT NULL,
  part_title       TEXT,
  source_file      TEXT NOT NULL,
  source_sha256    TEXT NOT NULL,
  input_chars      INTEGER NOT NULL,
  status           TEXT NOT NULL,
  model_id         TEXT,
  chunk_size       INTEGER NOT NULL DEFAULT 2000,
  total_chunks     INTEGER NOT NULL DEFAULT 0,
  completed_chunks INTEGER NOT NULL DEFAULT 0,
  attempts         INTEGER NOT NULL DEFAULT 0,
  output_chars     INTEGER NOT NULL DEFAULT 0,
  output_sha256    TEXT,
  error            TEXT,
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (source_group, video_id, part_index),
  FOREIGN KEY (source_group, video_id)
    REFERENCES videos(source_group, video_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_videos_status ON videos(source_group, status);
CREATE INDEX IF NOT EXISTS idx_videos_publish_date ON videos(publish_date);
CREATE INDEX IF NOT EXISTS idx_parts_status ON video_parts(source_group, status);
`;

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex");
}

export function normalizeBodyText(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}

export function parseSourceFileName(fileName: string): ParsedSourceFile {
  const base = basename(fileName);
  const ext = extname(base);
  let stem = ext ? base.slice(0, -ext.length) : base;

  let publishDate: string | null = null;
  const dm = DATE_PREFIX_RE.exec(stem);
  if (dm) {
    publishDate = dm[1];
    stem = stem.slice(dm[0].length).trim();
  }

  let rawId = "";
  const im = TRAILING_ID_RE.exec(stem);
  if (im) {
    rawId = im[1].trim();
    stem = stem.slice(0, im.index).trim();
  }

  const partMatch = BILI_PART_RE.exec(rawId);
  const videoId = partMatch ? partMatch[1] : rawId || sanitizeFileName(stem, 48) || "untitled";
  const partIndex = partMatch ? Number(partMatch[2]) : 1;
  const isMultiPartId = Boolean(partMatch);

  const cleanStem = stem.replace(/[\r\n]+/g, " ").trim();
  let videoTitle = cleanStem;
  let partTitle: string | null = null;
  if (isMultiPartId) {
    const pm = PART_SUFFIX_RE.exec(cleanStem);
    if (pm && Number(pm[1]) === partIndex) {
      videoTitle = cleanStem.slice(0, pm.index).trim() || cleanStem;
      partTitle = (pm[2] ?? "").trim() || null;
    }
  }

  return {
    publishDate,
    videoTitle: videoTitle || videoId,
    partTitle,
    sourceVideoId: rawId || videoId,
    videoId,
    partIndex,
    isMultiPartId,
  };
}

export function sanitizeFileName(raw: string, maxChars = 80): string {
  const clean = raw.replace(FORBIDDEN_CHARS_RE, " ").replace(/\s+/g, " ").trim();
  return (clean.length > maxChars ? clean.slice(0, maxChars).trim() : clean).replace(/[. ]+$/g, "").trim();
}

export function buildVideoMarkdownRelPath(
  sourceGroup: string,
  videoId: string,
  title: string,
  publishDate?: string | null,
): string {
  const safeTitle = sanitizeFileName(title, 80) || videoId;
  const prefix = publishDate && /^\d{4}-\d{2}-\d{2}/.test(publishDate) ? `${publishDate.slice(0, 10)} - ` : "";
  return `output/${sourceGroup}/${prefix}${safeTitle} [${videoId}].md`;
}

export function renderVideoMarkdown(title: string, parts: MarkdownPart[]): string {
  const cleanTitle = title.replace(/[\r\n]+/g, " ").trim();
  if (!cleanTitle || parts.length === 0) throw new Error(`Invalid video markdown input for "${title}".`);

  const ordered = [...parts].sort((a, b) => a.partIndex - b.partIndex);
  if (ordered.length === 1 && ordered[0].partIndex === 1 && !ordered[0].partTitle) {
    const body = normalizeBodyText(ordered[0].body);
    if (!body) throw new Error(`Empty polished body for "${cleanTitle}".`);
    return `# ${cleanTitle}\n\n${body}\n`;
  }

  const width = ordered[ordered.length - 1].partIndex >= 100 ? 3 : 2;
  const sections = [`# ${cleanTitle}`];
  for (const part of ordered) {
    const body = normalizeBodyText(part.body);
    if (!body) throw new Error(`Empty polished body for "${cleanTitle}" P${part.partIndex}.`);
    const label = `P${String(part.partIndex).padStart(width, "0")}`;
    const sub = part.partTitle?.replace(/[\r\n]+/g, " ").trim();
    sections.push(`${sub ? `## ${label} ${sub}` : `## ${label}`}\n\n${body}`);
  }
  return `${sections.join("\n\n")}\n`;
}

export function parseVideoMarkdown(markdown: string): { title: string; parts: MarkdownPart[] } {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const start = lines.findIndex((l) => l.trim() !== "");
  if (start === -1 || !lines[start].startsWith("# ")) {
    throw new Error("Invalid video markdown: missing '# <title>' header.");
  }
  const title = lines[start].slice(2).trim();
  const rest = lines.slice(start + 1);
  const headings: Array<{ idx: number; partIndex: number; partTitle: string | null }> = [];
  for (let i = 0; i < rest.length; i++) {
    const m = PART_HEADING_RE.exec(rest[i]);
    if (m) headings.push({ idx: i, partIndex: Number(m[1]), partTitle: (m[2] ?? "").trim() || null });
  }
  if (headings.length === 0) {
    return { title, parts: [{ partIndex: 1, partTitle: null, body: rest.join("\n").trim() }] };
  }
  return {
    title,
    parts: headings.map((h, i) => ({
      partIndex: h.partIndex,
      partTitle: h.partTitle,
      body: rest.slice(h.idx + 1, headings[i + 1]?.idx ?? rest.length).join("\n").trim(),
    })),
  };
}

export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, content, "utf-8");
  await rename(tmpPath, filePath);
}

function mapVideo(r: Record<string, unknown>): VideoRow {
  return {
    sourceGroup: String(r.source_group),
    videoId: String(r.video_id),
    publishDate: r.publish_date == null ? null : String(r.publish_date),
    title: String(r.title),
    partCount: Number(r.part_count),
    status: String(r.status) as VideoStatus,
    modelId: r.model_id == null ? null : String(r.model_id),
    inputChars: Number(r.input_chars),
    outputChars: Number(r.output_chars),
    outputPath: r.output_path == null ? null : String(r.output_path),
    outputSha256: r.output_sha256 == null ? null : String(r.output_sha256),
    updatedAt: String(r.updated_at),
  };
}

function mapPart(r: Record<string, unknown>): VideoPartRow {
  return {
    sourceGroup: String(r.source_group),
    videoId: String(r.video_id),
    partIndex: Number(r.part_index),
    sourceVideoId: String(r.source_video_id),
    partTitle: r.part_title == null ? null : String(r.part_title),
    sourceFile: String(r.source_file),
    sourceSha256: String(r.source_sha256),
    inputChars: Number(r.input_chars),
    status: String(r.status) as PartStatus,
    modelId: r.model_id == null ? null : String(r.model_id),
    chunkSize: Number(r.chunk_size),
    totalChunks: Number(r.total_chunks),
    completedChunks: Number(r.completed_chunks),
    attempts: Number(r.attempts),
    outputChars: Number(r.output_chars),
    outputSha256: r.output_sha256 == null ? null : String(r.output_sha256),
    error: r.error == null ? null : String(r.error),
    updatedAt: String(r.updated_at),
  };
}

export class WorkspaceStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 10000;");
    this.db.exec(SCHEMA_SQL);
  }

  close(): void {
    this.db.close();
  }

  upsertVideoMetadata(input: {
    sourceGroup: string;
    videoId: string;
    publishDate: string | null;
    title: string;
    updatedAt?: string;
  }): void {
    const now = input.updatedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO videos (source_group, video_id, publish_date, title, part_count, status, updated_at)
         VALUES (?, ?, ?, ?, 0, 'pending', ?)
         ON CONFLICT(source_group, video_id) DO UPDATE SET
           publish_date = COALESCE(excluded.publish_date, videos.publish_date),
           title = excluded.title,
           updated_at = excluded.updated_at`,
      )
      .run(input.sourceGroup, input.videoId, input.publishDate, input.title, now);
  }

  upsertPart(input: UpsertPartInput): void {
    const now = input.updatedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO video_parts (
           source_group, video_id, part_index, source_video_id, part_title,
           source_file, source_sha256, input_chars, status, model_id,
           chunk_size, total_chunks, completed_chunks, attempts,
           output_chars, output_sha256, error, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(source_group, video_id, part_index) DO UPDATE SET
           source_video_id = excluded.source_video_id,
           part_title = COALESCE(excluded.part_title, video_parts.part_title),
           source_file = excluded.source_file,
           source_sha256 = excluded.source_sha256,
           input_chars = excluded.input_chars,
           status = excluded.status,
           model_id = excluded.model_id,
           chunk_size = excluded.chunk_size,
           total_chunks = excluded.total_chunks,
           completed_chunks = excluded.completed_chunks,
           attempts = excluded.attempts,
           output_chars = excluded.output_chars,
           output_sha256 = excluded.output_sha256,
           error = excluded.error,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.sourceGroup,
        input.videoId,
        input.partIndex,
        input.sourceVideoId,
        input.partTitle,
        input.sourceFile,
        input.sourceSha256,
        input.inputChars,
        input.status,
        input.modelId ?? null,
        input.chunkSize ?? 2000,
        input.totalChunks ?? 0,
        input.completedChunks ?? 0,
        input.attempts ?? 0,
        input.outputChars ?? 0,
        input.outputSha256 ?? null,
        input.error ?? null,
        now,
      );
  }

  recomputeVideo(
    sourceGroup: string,
    videoId: string,
    output: { outputPath: string | null; outputChars: number; outputSha256: string | null; updatedAt?: string },
  ): VideoRow {
    const parts = this.getVideoParts(sourceGroup, videoId);
    const completed = parts.filter((p) => p.status === "completed").length;
    const failed = parts.filter((p) => p.status === "failed").length;
    const status: VideoStatus =
      parts.length === 0
        ? "pending"
        : completed === parts.length
          ? "completed"
          : completed > 0
            ? "partial"
            : failed > 0
              ? "failed"
              : "pending";
    const models = [...new Set(parts.map((p) => p.modelId?.trim()).filter((m): m is string => Boolean(m)))].sort();
    const inputChars = parts.reduce((sum, p) => sum + p.inputChars, 0);
    const updatedAt = output.updatedAt ?? new Date().toISOString();

    this.db
      .prepare(
        `UPDATE videos
         SET part_count = ?, status = ?, model_id = ?, input_chars = ?,
             output_chars = ?, output_path = ?, output_sha256 = ?, updated_at = ?
         WHERE source_group = ? AND video_id = ?`,
      )
      .run(
        parts.length,
        status,
        models.length ? models.join(",") : null,
        inputChars,
        output.outputChars,
        output.outputPath,
        output.outputSha256,
        updatedAt,
        sourceGroup,
        videoId,
      );
    return this.getVideo(sourceGroup, videoId)!;
  }

  getVideo(sourceGroup: string, videoId: string): VideoRow | null {
    const r = this.db
      .prepare("SELECT * FROM videos WHERE source_group = ? AND video_id = ?")
      .get(sourceGroup, videoId) as Record<string, unknown> | undefined;
    return r ? mapVideo(r) : null;
  }

  getVideoParts(sourceGroup: string, videoId: string): VideoPartRow[] {
    const rows = this.db
      .prepare("SELECT * FROM video_parts WHERE source_group = ? AND video_id = ? ORDER BY part_index ASC")
      .all(sourceGroup, videoId) as Array<Record<string, unknown>>;
    return rows.map(mapPart);
  }

  getSummary(): WorkspaceSummary {
    const countMap = (sql: string) =>
      new Map(
        (this.db.prepare(sql).all() as Array<{ status: string; cnt: number }>).map((r) => [r.status, Number(r.cnt)]),
      );
    const v = countMap("SELECT status, COUNT(*) AS cnt FROM videos GROUP BY status");
    const p = countMap("SELECT status, COUNT(*) AS cnt FROM video_parts GROUP BY status");
    const groups = this.db
      .prepare(
        `SELECT source_group, COUNT(*) AS videos,
                SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_videos,
                COALESCE(SUM(part_count), 0) AS parts,
                COALESCE(SUM(output_chars), 0) AS output_chars
         FROM videos GROUP BY source_group ORDER BY source_group ASC`,
      )
      .all() as Array<Record<string, unknown>>;

    return {
      totalVideos: [...v.values()].reduce((a, b) => a + b, 0),
      completedVideos: v.get("completed") ?? 0,
      partialVideos: v.get("partial") ?? 0,
      failedVideos: v.get("failed") ?? 0,
      pendingVideos: v.get("pending") ?? 0,
      totalParts: [...p.values()].reduce((a, b) => a + b, 0),
      completedParts: p.get("completed") ?? 0,
      failedParts: p.get("failed") ?? 0,
      pendingParts: p.get("pending") ?? 0,
      byGroup: groups.map((r) => ({
        sourceGroup: String(r.source_group),
        videos: Number(r.videos),
        completedVideos: Number(r.completed_videos),
        parts: Number(r.parts),
        outputChars: Number(r.output_chars),
      })),
    };
  }
}
