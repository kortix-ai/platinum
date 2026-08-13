# Session registry

Every agent session that built the agent1 env. `agent1/scripts/extract-prompts.mjs` reads
this file and regenerates [PROMPTS.md](PROMPTS.md) from the claude-code transcripts (raw
user inputs only) — so every one of Marko's inputs is 100% persisted and replayable.

Row format (keep exactly): `- <tool> · <session-id> · <transcript-path> · <note>`

- claude-code · 6cd2a54e-8073-41a3-9483-7ab2a916a8c3 · ~/.claude/projects/-Users-markokraemer-Projects-kortix-platinum/6cd2a54e-8073-41a3-9483-7ab2a916a8c3.jsonl · founding session (2026-08-11→12): agent1 cell + harness + benchmark + memory + Codex goal loop

## Codex goal-loop cycles (autonomous)
The 24/7 Codex goal loop runs one `codex exec` per cycle. Full transcripts:
`agent1/state/goal-loop/cycle-<n>.log` (human-readable) + `~/.codex/sessions/` (raw).
Each cycle also appends a summary to [BUILD-LOG.md](BUILD-LOG.md).
