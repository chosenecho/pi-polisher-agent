# AGENTS.md — pi-polisher-agent

TypeScript ESM (`tsx` + `node:test`) built on `@earendil-works/pi-agent-core` and `@earendil-works/pi-ai`.

## Key Invariants
1. **Semantic fidelity first**: `POLISHER_SYSTEM_PROMPT` and `REVIEWER_SYSTEM_PROMPT` prioritize preserving meaning, numbers, logic, and glossary terms over stylistic flair.
2. **Sliding context safety**: Between chunks, `previousContext` comes from the approved draft when review passed, otherwise from the original transcript chunk.
3. **Strict delivery**: `--strict` writes `--report` (if set) before exiting `2` and never writes `--output` when `status === "needs_review"`.
4. **Offline-by-default eval**: `npm run eval` validates `evals/fidelity.json` without reading credentials unless `--run` is passed.

## Verification
```bash
npm run typecheck && npm test && npm run build
```
