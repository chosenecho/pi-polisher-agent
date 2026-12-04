# pi-polisher-agent

ASR transcript polishing CLI and batch pipeline built on `@earendil-works/pi-agent-core` and `@earendil-works/pi-ai`. Runs a dual-role AgentLoop (Polisher + Reviewer) with semantic chunking, sliding context, upstream retry resilience, and video-centric Markdown consolidation.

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
```

## Output Schema (Video-Centric)

- **`output/<source_group>/<YYYY-MM-DD> - <title> [<video_id>].md`**: One Markdown file per video (`# <title>`; multi-part videos merge parts in order under `## P01 ...`, `## P02 ...`).
- **`.data/state.db`**: Lightweight SQLite metadata index (~1 MB, no full-text blobs) with two tables:
  - `videos` — Primary video-level index (`PK (source_group, video_id)`).
  - `video_parts` — Per-part incremental checkpoint (`PK (source_group, video_id, part_index)`, keyed by `source_sha256`).

## Architecture

- `src/workflow.ts` — Semantic chunking loop, sliding `previous_context`, and Pi AgentLoop Polisher/Reviewer revision cycle.
- `src/reviewer.ts` — Reviewer agent using `submit_review` tool (with JSON fallback).
- `src/agent.ts` — Shared Agent prompt runner, abort handling, and `stopReason` validation.
- `src/retry.ts` — Reusable upstream retry wrapper (SSE glitches, empty stops, misrouted refusals, transient 5xx/network backoff).
- `src/markdown.ts` — Video ID/part parser, safe file naming, and lossless single/multi-part Markdown render/parse utilities.
- `src/store.ts` — Native `node:sqlite` video-centric store (`videos` + `video_parts`) and legacy 8-table migrator.
- `src/batch.ts` — Video-centric incremental batch CLI (`run` / `status` / `migrate`).
- `src/index.ts` — Minimal single-document CLI (`--file`, positional text, or `stdin`).

## Verification

```bash
npm run typecheck && npm test && npm run build
```
