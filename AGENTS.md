# AGENTS.md — pi-polisher-agent

TypeScript ESM (`tsx` + `node:test`) built on `@earendil-works/pi-agent-core` and `@earendil-works/pi-ai`. Focused strictly on ASR transcript polishing via a dual-role AgentLoop (Polisher + Reviewer), with video-centric Markdown output and lightweight SQLite indexing (`videos` + `video_parts`).

## Key Invariants
1. **Semantic fidelity first**: `POLISHER_SYSTEM_PROMPT` and `REVIEWER_SYSTEM_PROMPT` prioritize preserving meaning, numbers, and logic over stylistic flair.
2. **Sliding context safety**: Between chunks, `previousContext` comes from the approved draft when review passed, otherwise from the original transcript chunk.
3. **Video-centric output**: Multi-part transcripts (`BVxxx_p1..pN`) consolidate into one video row in `videos` and one Markdown file `output/<source_group>/<YYYY-MM-DD> - <title> [<video_id>].md` (`## P01 ...`), while `video_parts` stores per-part `source_sha256` checkpoints.

## Verification
```bash
npm run typecheck && npm test && npm run build
```
