import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  buildVideoMarkdownRelPath,
  extractPartTitle,
  normalizeBodyText,
  parseSourceFileName,
  parseSourceVideoId,
  parseVideoMarkdown,
  renderVideoMarkdown,
  sha256Text,
  type MarkdownPart,
} from "./markdown.js";

export type VideoStatus = "pending" | "partial" | "completed" | "failed";
export type PartStatus = "pending" | "completed" | "failed";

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

export interface UpsertVideoInput {
  sourceGroup: string;
  videoId: string;
  publishDate: string | null;
  title: string;
  updatedAt?: string;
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

export interface CanonicalVideoMeta {
  title: string;
  uploadDate: string | null;
}

export interface MigrateLegacyOptions {
  legacyDbPath: string;
  legacyOutputRoot: string;
  targetDbPath: string;
  targetRoot: string;
  catalogDir?: string;
}

export interface MigrateLegacyReport {
  videos: number;
  multiPartVideos: number;
  parts: number;
  completedVideos: number;
  completedParts: number;
  verifiedParts: number;
  totalInputChars: number;
  totalOutputChars: number;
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

export function parseCsvRecords(content: string): Array<Record<string, string>> {
  const text = content.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      field = "";
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
    } else if (ch === "\r") {
      // ignore CR in CRLF
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.length > 0)) rows.push(row);
  }
  if (rows.length === 0) return [];
  const header = rows[0];
  return rows.slice(1).map((values) => {
    const record: Record<string, string> = {};
    for (let i = 0; i < header.length; i++) {
      record[header[i]] = values[i] ?? "";
    }
    return record;
  });
}

export function loadCanonicalTitlesFromCatalog(catalogDir?: string): Map<string, CanonicalVideoMeta> {
  const map = new Map<string, CanonicalVideoMeta>();
  if (!catalogDir || !existsSync(catalogDir)) return map;

  for (const group of ["bili_23191782", "yt_wujixuanshi"]) {
    const csvPath = join(catalogDir, `videos_${group}.csv`);
    if (!existsSync(csvPath)) continue;
    const records = parseCsvRecords(readFileSync(csvPath, "utf-8"));
    for (const rec of records) {
      const videoId = (rec.video_id ?? "").trim();
      const title = (rec.title ?? "").trim();
      if (!videoId || !title) continue;
      map.set(`${group}:${videoId}`, {
        title,
        uploadDate: (rec.upload_date ?? "").trim().slice(0, 10) || null,
      });
    }
  }
  return map;
}

export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, content, "utf-8");
  await rename(tmpPath, filePath);
}

function deriveVideoStatus(parts: Array<{ status: PartStatus }>): VideoStatus {
  if (parts.length === 0) return "pending";
  let completed = 0;
  let failed = 0;
  for (const part of parts) {
    if (part.status === "completed") completed += 1;
    else if (part.status === "failed") failed += 1;
  }
  if (completed === parts.length) return "completed";
  if (completed > 0) return "partial";
  if (failed > 0) return "failed";
  return "pending";
}

function summarizeModelIds(parts: Array<{ modelId: string | null }>): string | null {
  const unique: string[] = [];
  for (const part of parts) {
    const id = part.modelId?.trim();
    if (id && !unique.includes(id)) unique.push(id);
  }
  return unique.length > 0 ? unique.join(",") : null;
}

function mapVideoRow(raw: Record<string, unknown>): VideoRow {
  return {
    sourceGroup: String(raw.source_group),
    videoId: String(raw.video_id),
    publishDate: raw.publish_date === null || raw.publish_date === undefined ? null : String(raw.publish_date),
    title: String(raw.title),
    partCount: Number(raw.part_count),
    status: String(raw.status) as VideoStatus,
    modelId: raw.model_id === null || raw.model_id === undefined ? null : String(raw.model_id),
    inputChars: Number(raw.input_chars),
    outputChars: Number(raw.output_chars),
    outputPath: raw.output_path === null || raw.output_path === undefined ? null : String(raw.output_path),
    outputSha256: raw.output_sha256 === null || raw.output_sha256 === undefined ? null : String(raw.output_sha256),
    updatedAt: String(raw.updated_at),
  };
}

function mapPartRow(raw: Record<string, unknown>): VideoPartRow {
  return {
    sourceGroup: String(raw.source_group),
    videoId: String(raw.video_id),
    partIndex: Number(raw.part_index),
    sourceVideoId: String(raw.source_video_id),
    partTitle: raw.part_title === null || raw.part_title === undefined ? null : String(raw.part_title),
    sourceFile: String(raw.source_file),
    sourceSha256: String(raw.source_sha256),
    inputChars: Number(raw.input_chars),
    status: String(raw.status) as PartStatus,
    modelId: raw.model_id === null || raw.model_id === undefined ? null : String(raw.model_id),
    chunkSize: Number(raw.chunk_size),
    totalChunks: Number(raw.total_chunks),
    completedChunks: Number(raw.completed_chunks),
    attempts: Number(raw.attempts),
    outputChars: Number(raw.output_chars),
    outputSha256: raw.output_sha256 === null || raw.output_sha256 === undefined ? null : String(raw.output_sha256),
    error: raw.error === null || raw.error === undefined ? null : String(raw.error),
    updatedAt: String(raw.updated_at),
  };
}

export class WorkspaceStore {
  private readonly db: DatabaseSync;

  constructor(readonly dbPath: string) {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA_SQL);
  }

  close(compact = false): void {
    try {
      if (compact) {
        this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        this.db.exec("PRAGMA journal_mode = DELETE;");
        this.db.exec("VACUUM;");
      } else {
        this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      }
    } finally {
      this.db.close();
    }
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  upsertVideoMetadata(input: UpsertVideoInput): void {
    const now = input.updatedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `
        INSERT INTO videos (
          source_group, video_id, publish_date, title, part_count, status, updated_at
        ) VALUES (?, ?, ?, ?, 0, 'pending', ?)
        ON CONFLICT(source_group, video_id) DO UPDATE SET
          publish_date = COALESCE(excluded.publish_date, videos.publish_date),
          title = excluded.title,
          updated_at = excluded.updated_at
        `,
      )
      .run(input.sourceGroup, input.videoId, input.publishDate, input.title, now);
  }

  upsertPart(input: UpsertPartInput): void {
    const now = input.updatedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `
        INSERT INTO video_parts (
          source_group, video_id, part_index, source_video_id, part_title,
          source_file, source_sha256, input_chars, status, model_id,
          chunk_size, total_chunks, completed_chunks, attempts,
          output_chars, output_sha256, error, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_group, video_id, part_index) DO UPDATE SET
          source_video_id = excluded.source_video_id,
          part_title = excluded.part_title,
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
          updated_at = excluded.updated_at
        `,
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
    outputInfo?: { outputPath: string | null; outputChars: number; outputSha256: string | null; updatedAt?: string },
  ): VideoRow {
    const parts = this.getVideoParts(sourceGroup, videoId);
    const existing = this.getVideo(sourceGroup, videoId);
    if (!existing) {
      throw new Error(`Video not found: ${sourceGroup}/${videoId}`);
    }

    const status = deriveVideoStatus(parts);
    const modelId = summarizeModelIds(parts);
    const inputChars = parts.reduce((sum, part) => sum + part.inputChars, 0);
    const partOutputChars = parts.reduce((sum, part) => sum + part.outputChars, 0);
    const latestPartTime = parts.reduce((max, part) => (part.updatedAt > max ? part.updatedAt : max), existing.updatedAt);

    const outputPath = outputInfo !== undefined ? outputInfo.outputPath : existing.outputPath;
    const outputChars = outputInfo !== undefined ? outputInfo.outputChars : Math.max(existing.outputChars, partOutputChars);
    const outputSha256 = outputInfo !== undefined ? outputInfo.outputSha256 : existing.outputSha256;
    const updatedAt = outputInfo?.updatedAt ?? latestPartTime;

    this.db
      .prepare(
        `
        UPDATE videos
        SET part_count = ?,
            status = ?,
            model_id = ?,
            input_chars = ?,
            output_chars = ?,
            output_path = ?,
            output_sha256 = ?,
            updated_at = ?
        WHERE source_group = ? AND video_id = ?
        `,
      )
      .run(
        parts.length,
        status,
        modelId,
        inputChars,
        outputChars,
        outputPath,
        outputSha256,
        updatedAt,
        sourceGroup,
        videoId,
      );

    return this.getVideo(sourceGroup, videoId)!;
  }

  getVideo(sourceGroup: string, videoId: string): VideoRow | null {
    const raw = this.db
      .prepare("SELECT * FROM videos WHERE source_group = ? AND video_id = ?")
      .get(sourceGroup, videoId) as Record<string, unknown> | undefined;
    return raw ? mapVideoRow(raw) : null;
  }

  getVideoParts(sourceGroup: string, videoId: string): VideoPartRow[] {
    const rows = this.db
      .prepare("SELECT * FROM video_parts WHERE source_group = ? AND video_id = ? ORDER BY part_index ASC")
      .all(sourceGroup, videoId) as Array<Record<string, unknown>>;
    return rows.map(mapPartRow);
  }

  listVideos(filter?: { sourceGroup?: string; status?: VideoStatus }): VideoRow[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.sourceGroup) {
      clauses.push("source_group = ?");
      params.push(filter.sourceGroup);
    }
    if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM videos ${where} ORDER BY source_group ASC, publish_date ASC, video_id ASC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map(mapVideoRow);
  }

  getSummary(): WorkspaceSummary {
    const videoCounts = this.db
      .prepare("SELECT status, COUNT(*) AS cnt FROM videos GROUP BY status")
      .all() as Array<{ status: string; cnt: number }>;
    const partCounts = this.db
      .prepare("SELECT status, COUNT(*) AS cnt FROM video_parts GROUP BY status")
      .all() as Array<{ status: string; cnt: number }>;
    const groupRows = this.db
      .prepare(
        `
        SELECT
          source_group,
          COUNT(*) AS videos,
          SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_videos,
          COALESCE(SUM(part_count), 0) AS parts,
          COALESCE(SUM(output_chars), 0) AS output_chars
        FROM videos
        GROUP BY source_group
        ORDER BY source_group ASC
        `,
      )
      .all() as Array<Record<string, unknown>>;

    const vMap = new Map(videoCounts.map((r) => [r.status, Number(r.cnt)]));
    const pMap = new Map(partCounts.map((r) => [r.status, Number(r.cnt)]));

    return {
      totalVideos: [...vMap.values()].reduce((a, b) => a + b, 0),
      completedVideos: vMap.get("completed") ?? 0,
      partialVideos: vMap.get("partial") ?? 0,
      failedVideos: vMap.get("failed") ?? 0,
      pendingVideos: vMap.get("pending") ?? 0,
      totalParts: [...pMap.values()].reduce((a, b) => a + b, 0),
      completedParts: pMap.get("completed") ?? 0,
      failedParts: pMap.get("failed") ?? 0,
      pendingParts: pMap.get("pending") ?? 0,
      byGroup: groupRows.map((row) => ({
        sourceGroup: String(row.source_group),
        videos: Number(row.videos),
        completedVideos: Number(row.completed_videos),
        parts: Number(row.parts),
        outputChars: Number(row.output_chars),
      })),
    };
  }
}

interface LegacyDocJoinRow {
  source_group: string;
  file_name: string;
  video_id: string | null;
  publish_date: string | null;
  title: string;
  char_count: number;
  sha256: string;
  status: string;
  output_path: string | null;
  updated_at: string;
  model_id: string | null;
  chunk_size: number | null;
  total_chunks: number | null;
  completed_chunks: number | null;
}

export async function migrateLegacyWorkspace(options: MigrateLegacyOptions): Promise<MigrateLegacyReport> {
  const legacyDb = new DatabaseSync(options.legacyDbPath, { open: true, readOnly: true });
  let legacyRows: LegacyDocJoinRow[];
  try {
    legacyRows = legacyDb
      .prepare(
        `
        SELECT
          d.source_group,
          d.file_name,
          d.video_id,
          d.publish_date,
          d.title,
          d.char_count,
          d.sha256,
          d.status,
          d.output_path,
          d.updated_at,
          j.model_id,
          j.chunk_size,
          j.total_chunks,
          j.completed_chunks
        FROM documents d
        LEFT JOIN jobs j ON j.id = d.job_id
        ORDER BY d.source_group ASC, d.file_name ASC, d.id ASC
        `,
      )
      .all() as unknown as LegacyDocJoinRow[];
  } finally {
    legacyDb.close();
  }

  const canonicalTitles = loadCanonicalTitlesFromCatalog(options.catalogDir);

  interface GroupedPart {
    legacy: LegacyDocJoinRow;
    sourceVideoId: string;
    videoId: string;
    partIndex: number;
    isMultiPartId: boolean;
    partTitle: string | null;
    derivedBaseTitle: string;
    publishDate: string | null;
  }

  const grouped = new Map<string, GroupedPart[]>();
  for (const row of legacyRows) {
    const parsedFile = parseSourceFileName(row.file_name, row.video_id);
    const parsedId = row.video_id ? parseSourceVideoId(row.video_id) : parsedFile;
    const { baseTitle, partTitle } = extractPartTitle(
      row.title || parsedFile.videoTitle,
      parsedId.partIndex,
      parsedId.isMultiPartId,
    );
    const key = `${row.source_group}:${parsedId.videoId}`;
    const list = grouped.get(key) ?? [];
    list.push({
      legacy: row,
      sourceVideoId: parsedId.sourceVideoId || parsedId.videoId,
      videoId: parsedId.videoId,
      partIndex: parsedId.partIndex,
      isMultiPartId: parsedId.isMultiPartId,
      partTitle: partTitle ?? parsedFile.partTitle,
      derivedBaseTitle: baseTitle || parsedFile.videoTitle,
      publishDate: (row.publish_date || parsedFile.publishDate || "").slice(0, 10) || null,
    });
    grouped.set(key, list);
  }

  const store = new WorkspaceStore(options.targetDbPath);
  const preparedVideos: Array<{
    video: UpsertVideoInput;
    parts: UpsertPartInput[];
    outputInfo: { outputPath: string | null; outputChars: number; outputSha256: string | null; updatedAt: string };
  }> = [];

  let multiPartVideos = 0;
  let verifiedParts = 0;
  let totalInputChars = 0;
  let totalOutputChars = 0;

  try {
    for (const [key, items] of grouped.entries()) {
      items.sort((a, b) => a.partIndex - b.partIndex || a.legacy.file_name.localeCompare(b.legacy.file_name));
      const seenPartIndices = new Set<number>();
      for (const item of items) {
        if (seenPartIndices.has(item.partIndex)) {
          throw new Error(`Duplicate partIndex ${item.partIndex} in ${key}`);
        }
        seenPartIndices.add(item.partIndex);
      }

      const sourceGroup = items[0].legacy.source_group;
      const videoId = items[0].videoId;
      const canonical = canonicalTitles.get(key);
      const publishDate = canonical?.uploadDate ?? items.find((i) => i.publishDate)?.publishDate ?? null;
      const title = (canonical?.title || items[0].derivedBaseTitle || videoId).replace(/[\r\n]+/g, " ").trim();
      const isMultiPart = items.length > 1 || items.some((i) => i.isMultiPartId);
      if (isMultiPart) multiPartVideos += 1;

      const mdParts: MarkdownPart[] = [];
      const partInputs: UpsertPartInput[] = [];
      const expectedPartHashes = new Map<number, string>();
      let allCompleted = true;

      for (const item of items) {
        const legacyStatus = item.legacy.status;
        const partStatus: PartStatus =
          legacyStatus === "completed" ? "completed" : legacyStatus === "pending" ? "pending" : "failed";
        if (partStatus !== "completed") allCompleted = false;

        let normalizedBody = "";
        let partSha: string | null = null;
        if (item.legacy.output_path) {
          const legacyFilePath = resolve(options.legacyOutputRoot, item.legacy.output_path);
          if (existsSync(legacyFilePath)) {
            normalizedBody = normalizeBodyText(await readFile(legacyFilePath, "utf-8"));
            if (normalizedBody.length > 0) {
              partSha = sha256Text(normalizedBody);
              expectedPartHashes.set(item.partIndex, partSha);
              mdParts.push({
                partIndex: item.partIndex,
                partTitle: isMultiPart ? item.partTitle : null,
                body: normalizedBody,
              });
            }
          }
        }

        totalInputChars += Number(item.legacy.char_count);
        partInputs.push({
          sourceGroup,
          videoId,
          partIndex: item.partIndex,
          sourceVideoId: item.sourceVideoId,
          partTitle: isMultiPart ? item.partTitle : null,
          sourceFile: item.legacy.file_name,
          sourceSha256: item.legacy.sha256,
          inputChars: Number(item.legacy.char_count),
          status: partStatus,
          modelId: item.legacy.model_id ?? null,
          chunkSize: Number(item.legacy.chunk_size ?? 2000),
          totalChunks: Number(item.legacy.total_chunks ?? 0),
          completedChunks: Number(item.legacy.completed_chunks ?? 0),
          attempts: Number(item.legacy.total_chunks ?? 0),
          outputChars: normalizedBody.length,
          outputSha256: partSha,
          error: partStatus === "failed" ? `migrated from legacy status: ${legacyStatus}` : null,
          updatedAt: item.legacy.updated_at,
        });
      }

      let outputPath: string | null = null;
      let outputChars = 0;
      let outputSha256: string | null = null;
      const latestUpdatedAt = items.reduce(
        (max, item) => (item.legacy.updated_at > max ? item.legacy.updated_at : max),
        items[0].legacy.updated_at,
      );

      if (mdParts.length > 0) {
        outputPath = buildVideoMarkdownRelPath(sourceGroup, videoId, title, publishDate);
        const rendered = renderVideoMarkdown(title, mdParts);
        const absOutPath = resolve(options.targetRoot, outputPath);
        await writeFileAtomic(absOutPath, rendered);

        // Lossless roundtrip verification on every written video markdown
        const reparsed = parseVideoMarkdown(await readFile(absOutPath, "utf-8"));
        if (reparsed.parts.length !== mdParts.length) {
          throw new Error(`Roundtrip part count mismatch for ${key}: ${reparsed.parts.length} != ${mdParts.length}`);
        }
        for (const reparsedPart of reparsed.parts) {
          const expectedSha = expectedPartHashes.get(reparsedPart.partIndex);
          const actualSha = sha256Text(normalizeBodyText(reparsedPart.body));
          if (!expectedSha || actualSha !== expectedSha) {
            throw new Error(`Roundtrip content mismatch for ${key} part ${reparsedPart.partIndex}`);
          }
          verifiedParts += 1;
        }

        outputChars = rendered.trim().length;
        outputSha256 = sha256Text(rendered);
        totalOutputChars += outputChars;
      } else if (allCompleted) {
        throw new Error(`Completed video ${key} has no output text to migrate.`);
      }

      preparedVideos.push({
        video: {
          sourceGroup,
          videoId,
          publishDate,
          title,
          updatedAt: latestUpdatedAt,
        },
        parts: partInputs,
        outputInfo: {
          outputPath,
          outputChars,
          outputSha256,
          updatedAt: latestUpdatedAt,
        },
      });
    }

    store.transaction(() => {
      for (const entry of preparedVideos) {
        store.upsertVideoMetadata(entry.video);
        for (const part of entry.parts) {
          store.upsertPart(part);
        }
        store.recomputeVideo(entry.video.sourceGroup, entry.video.videoId, entry.outputInfo);
      }
    });

    const summary = store.getSummary();
    store.close(true);

    return {
      videos: summary.totalVideos,
      multiPartVideos,
      parts: summary.totalParts,
      completedVideos: summary.completedVideos,
      completedParts: summary.completedParts,
      verifiedParts,
      totalInputChars,
      totalOutputChars,
    };
  } catch (error) {
    store.close(false);
    throw error;
  }
}
