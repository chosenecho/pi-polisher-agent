# pi-polisher-agent

ASR transcript polishing CLI and library built on `@earendil-works/pi-agent-core` and `@earendil-works/pi-ai`. Runs a dual-agent loop (Polisher + Reviewer) with deterministic fidelity guardrails, glossary correction, optional style skills, and long-document semantic chunking.

## Quick Start

```bash
npm ci
cp .env.example .env   # configure provider / API key

# Polish a file with dual-agent review (default)
npm run polish -- --file raw_asr.txt --output polished.txt

# Add glossary + style skill + strict mode (exit 2 if needs_review)
npm run polish -- --file raw_asr.txt --glossary glossary.txt --skill formal --strict --report audit.json --output polished.txt

# Single-pass streaming without reviewer
npm run polish -- --no-review "嗯就是说，延迟降低了 30%。"
```

## Architecture
- `src/workflow.ts` — Semantic chunking loop, sliding `previous_context`, and dual-agent revise/review cycle.
- `src/reviewer.ts` — Reviewer agent using `submit_review` tool (with JSON fallback).
- `src/guardrails.ts` — Zero-cost pre-checks before review (length ratio, Arabic numbers/percentages/times, Latin terms, context leak, chatty preamble, unfixed glossary aliases).
- `src/limiter.ts` — Process-wide request concurrency semaphore (`maxConcurrency` / `PI_MAX_CONCURRENCY`) and minimum request pacing (`minRequestIntervalMs` / `PI_MIN_REQUEST_INTERVAL_MS`) wrapping model stream calls.
- `src/chunker.ts`, `src/glossary.ts`, `src/skills.ts`, `src/models.ts`, `src/prompts.ts`.
- `src/index.ts` — CLI & interactive REPL.
- `src/evaluation.ts` & `src/eval.ts` — Offline dataset validator (`npm run eval`) and `single`/`dual`/`guarded` benchmark runner.

## Verification

```bash
npm run typecheck
npm test
npm run build
```
