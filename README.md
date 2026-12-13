# pi-polisher-agent

ASR transcript polishing CLI and batch pipeline built on `@earendil-works/pi-ai`. The Polisher and Reviewer run in separate model conversations with bounded revision, continuation and retry loops. Node 24 is recommended.

## Quick Start

```bash
npm ci
cp .env.example .env   # configure provider / API key

# Polish inline ASR text
npm run polish -- "嗯就是说，延迟从两百毫秒降到了一百毫秒。"

# Polish a transcript file
npm run polish -- --file raw_asr.txt --output polished.txt

# Check video-centric workspace status
npm run batch -- status

# Incremental batch polish (groups multi-part BVxxx_pN into one video Markdown)
npm run batch -- run --input <asr_transcripts_dir> --concurrency 4

# Keep rejected drafts in .data/rejected and include only accepted parts in new Markdown
npm run batch -- run --input <asr_transcripts_dir> --approved-only

# Save the approved prefix of each interrupted part beside the SQLite file
npm run batch -- run --input <asr_transcripts_dir> --approved-only --resume-chunks
```

## Optional faithful profile

`--faithful` asks both roles to check attribution, technical terms and explicit self-corrections. This option changes only the two system prompts. Both modes use plain text drafts and the same Reviewer tool or JSON response. The Reviewer decides whether to revise. The workflow checks response integrity, enforces turn limits and passes the original chunk as context after a failed review.

```bash
npm run polish -- --faithful --file raw_asr.txt --output faithful.txt
npm run batch -- run --faithful --input <asr_transcripts_dir> --approved-only --resume-chunks --limit 1
```

Use a separate working directory with its own output and database for comparisons. Changing profiles invalidates interrupted chunk checkpoints. Completed parts with matching source and output are still reused unless you pass `--force`, which can overwrite earlier output. Run the same batch command again to resume after an interruption. To enable automatic recovery, replace `--resume-chunks` with `--recover`:

```bash
npm run batch -- run --input <asr_transcripts_dir> --faithful --approved-only --recover
```

This includes chunk checkpoints and allows up to two restarts per part within a shared four-hour timeout for transient errors or truncation. An explicit failed review or upstream review refusal stops automatic recovery. With `--force`, the first attempt discards the old checkpoint and restarts can still reuse progress from the current attempt.

Single-document runs print the final draft even if review attempts run out. Check stderr for warnings. Batch runs return a nonzero exit status for incomplete videos. A checkpoint from the old structured draft workflow is ignored on first resume. Completed files are unaffected.

## Output Schema (Video-Centric)

- **`output/<source_group>/<YYYY-MM-DD> - <title> [<video_id>].md`**: One Markdown file per video (`# <title>`; multi-part videos merge parts in order under `## P01 ...`, `## P02 ...`).
- **`.data/state.db`**: Lightweight SQLite metadata index (~1 MB, no full-text blobs) with two tables:
  - `videos` — Primary video-level index (`PK (source_group, video_id)`).
  - `video_parts` — Per-part incremental checkpoint (`PK (source_group, video_id, part_index)`, keyed by `source_sha256`).

## Architecture

- `src/workflow.ts` — Semantic chunking loop, sliding `previous_context`, and the Polisher/Reviewer revision cycle.
- `src/reviewer.ts` — Reviewer (`submit_review` tool + JSON fallback) and shared conversation helper.
- `src/retry.ts` — Upstream retry wrapper (SSE glitches, empty stops, misrouted refusals, transient 5xx/network backoff).
- `src/store.ts` — Native `node:sqlite` video-centric store (`videos` + `video_parts`) and Markdown render/parse helpers.
- `src/batch.ts` — Video-centric incremental batch CLI (`run` / `status`).
- `src/index.ts` — Minimal single-document CLI (`--file`, positional text, or `stdin`).

## Verification

```bash
npm run typecheck && npm test && npm run build
```

Batch recovery verifies both the source hash and the actual Markdown body against each checkpoint. The default mode still writes a rejected final draft and records failure. In approved-only mode, a video with no accepted parts has no new output. An older file can remain on disk. Only publish videos with completed status and a matching file hash. Use a fresh working directory when comparing models or prompt versions.

With `--approved-only`, rejected drafts are saved as `.data/rejected/<group>-<video>-P<part>-<digest>.txt`. The readable labels may be shortened. The digest covers the full group, video ID, part number, source hash and draft hash. Identical reruns reuse the same file. Earlier source-only archives remain untouched. Atomic draft publication requires a filesystem that supports hard links.

With `--resume-chunks`, interrupted work stays in `<database>.chunks/` until successful publication. These private JSON files contain transcript material. The runner checks the source, model, system prompts, chunk size, thinking level, attempts and digest before reusing a continuous prefix. It replays no content past the first rejected chunk.

`--force` deletes each selected part's old checkpoint before processing it, even without `--resume-chunks`. Combine it with `--resume-chunks` or `--recover` to save fresh progress. Once Markdown and the video index are published, the runner clears checkpoints for approved parts even on a plain rerun. The SQLite schema stays unchanged.

See the [evaluation guide](evaluation/README.md) for optional offline comparisons against Git history. The historical AgentLoop dependency is used only for baseline comparisons. See the [regression inventory](evaluation/REGRESSIONS.md) for coverage and limitations.
