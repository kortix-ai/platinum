# PTXP skills: how each agent finds the `ptxp` skill and its context

Status: research, 2026-10-24; implemented the same day (`ptxp/crates/ptxp/src/skill.rs`,
`skill_box.rs`, `ptxp/crates/ptxp-link/src/agent_context.rs`): the install plan
below, `ptxp skill uninstall` and `ptxp skill check`, the pointer blocks, the
managed hook and opencode entry (box setup and the image), and the context file. Feeds R25 and "The skill" in
[`ptxp.md`](ptxp.md). Versions checked: Claude Code 2.1.310, Codex CLI 0.163.0,
opencode 2.0.29, pi 0.87.1 (the author's Mac). Sources are the agents' own docs
and, where the docs are silent, their source code; links at the end.

The skill source is `skills/platinum-experience/SKILL.md`, embedded in
`ptxp/crates/ptxp/src/skill.rs` (`include_str!`) and
`packages/cli/src/commands/box/skill.ts` (JSON string, kept identical by
`packages/cli/test/box.test.ts`). It installs into a folder named `ptxp`.

## Summary

- **One copy in `~/.agents/skills/ptxp/` reaches Codex, opencode and pi. Claude
  Code needs a second copy in `~/.claude/skills/ptxp/`.** Nothing else is needed,
  and anything more adds duplicates (see "What the current installer gets wrong").
- **A skill is the wrong place for "always know you are on a box with this size
  and load".** Every agent shows only a skill's description until the task
  matches it, so "run the test suite" never loads it. The always-on fact goes in
  each agent's always-loaded context, as a short pointer or as injected text.
  The skill holds the procedures.
- **Dynamic context is one file, `~/.pt/context.md`, made per box.** The home
  volume is shared by every box, so a plain file there cannot describe "this
  box". Make it a symlink to box-local `/run/pt/context.md`; each box resolves
  it to its own file. Each agent then gets that file by its most reliable
  mechanism (table below).
- **No plugins.** Plain files written by `ptxp` are simpler to install, update
  and remove than a Claude Code, Codex, opencode or pi package, and do the same
  job here.

## Per-agent table

| | Claude Code | Codex CLI | opencode (v2) | pi |
|---|---|---|---|---|
| **User skills** | `~/.claude/skills/<name>/SKILL.md` (and enterprise `.claude/skills` in the managed-settings dir). Does **not** read `~/.agents/skills` | `~/.agents/skills` (canonical); `$CODEX_HOME/skills` = `~/.codex/skills` still read but **deprecated**; admin `/etc/codex/skills`; system (bundled) | `~/.config/opencode/skills`, plus compat `~/.claude/skills` and `~/.agents/skills` | `~/.pi/agent/skills` and `~/.agents/skills` |
| **Project skills** | `.claude/skills` from cwd up to repo root (stops at a linked worktree's root); nested `<dir>/.claude/skills` load lazily | `.agents/skills` in cwd, its parents, repo root; also `.codex/skills` (project config layer) | `.opencode/skills`, `.claude/skills`, `.agents/skills`, cwd up to project root | `.pi/skills`, `.agents/skills` (cwd up to repo root); **only after project trust** |
| **Frontmatter used** | `name` (default: dir name), `description`, `when_to_use`, `allowed-tools`, `disallowed-tools`, `disable-model-invocation`, `user-invocable`, `model`, `effort`, `context: fork`, `agent`, `hooks`, `paths`, `shell`, `arguments`, `argument-hint`; `license`/`compatibility`/`metadata` ignored; unknown keys ignored | `name` and `description` required; optional `agents/openai.yaml` (UI, invocation policy, tool deps) | `name` (display only), `description` (needed to be advertised), `metadata.opencode/autoinvoke`, `disable-model-invocation`; `license`/`compatibility` accepted, ignored | Agent Skills spec fields: `name`, `description`, `license`, `compatibility`, `metadata`, `allowed-tools`, `disable-model-invocation` |
| **Limits** | description + `when_to_use` cut at 1,536 chars in the listing; whole listing budget 1% of context (least-used dropped first); body: "under 500 lines" (advice); after compaction a skill keeps its first 5,000 tokens | name ≤ 64, description ≤ 1,024 chars (source); listing budget 2% of context or 8,000 chars, `skills.max_context_tokens` up to 10,000; scan depth 6 | ID from the path, not `name`; v2 enforces no length; scan depth 6; hidden dirs and `node_modules` skipped | name ≤ 64, description ≤ 1,024; no description → not loaded |
| **How surfaced** | names + descriptions always in context; body loads on invoke (`/ptxp` or model choice) and stays; not re-read on later turns | names, descriptions and paths in the first prompt; body read when selected; `$ptxp` or `/skills` | `<available_skills>` in the `skill` tool; body added on `skill({id})`; `@ptxp` | names, descriptions, paths in the system prompt; model reads SKILL.md; `/skill:ptxp` |
| **Same name twice** | enterprise > personal > project; one symlink target loads once | **not merged**: both copies listed (dedupe is by SKILL.md path) | later source wins by ID: `.claude` < `.agents` < `~/.config/opencode` < project `.opencode` < config `skills` | first discovered wins, with a warning |
| **Symlinks** | a skill folder may be a symlink | followed | not documented | resource roots: list symlinked roots directly (packages doc) |
| **Live reload** | watches skill dirs; `/reload-skills` for a dir created mid-session | detects changes; restart if not | config dirs watched | `/reload` |
| **Global instructions** | `~/.claude/CLAUDE.md` (+ `~/.claude/rules/`); `@path` imports, 4 hops | `~/.codex/AGENTS.override.md` else `~/.codex/AGENTS.md` | `~/.config/opencode/AGENTS.md`; v2 dropped the `CLAUDE.md` fallback | `~/.pi/agent/AGENTS.override.md`, `AGENTS.md` or `CLAUDE.md`; `APPEND_SYSTEM.md` |
| **Project instructions** | `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md` root→cwd; reads `AGENTS.md` only when no `CLAUDE.md` exists (v2.1.277+) | one file per dir (`AGENTS.override.md`, `AGENTS.md`, `project_doc_fallback_filenames`) repo root→cwd, concatenated, cap `project_doc_max_bytes` 32 KiB | `AGENTS.md` cwd→project root (+ global), plus config `instructions` (paths, globs, URLs), **live-updated** | `AGENTS.md`/`CLAUDE.md` in cwd and parents (no trust needed) |
| **Dynamic context** | `SessionStart` hook: stdout or `hookSpecificOutput.additionalContext`, ≤ 10,000 chars (over → file + 2,000-char preview), runs on startup/resume/clear/compact/fork; also `UserPromptSubmit`; `` !`cmd` `` in a skill body | `SessionStart` hook (`~/.codex/hooks.json` or `[hooks]` in config.toml; stable, on by default): plain stdout becomes model context. **A non-managed hook runs only after the user trusts it** (hash stored in config) | config `instructions: ["~/.pt/context.md"]`, re-read when the file changes; v2 plugin `ctx.session.hook("context")` edits `event.system` per request | extension (`~/.pi/agent/extensions/*.ts`): `before_agent_start` changes the system prompt per run |
| **Plugin unit** | plugin = `.claude-plugin/plugin.json` + `skills/` + `hooks/hooks.json` + `bin/`, from a marketplace; skills become `ptxp:ptxp` | plugins bundle skills, MCP, hooks (hooks need trust) | npm/git/local plugin dirs in `plugins` (v2 API differs from v1) | pi packages (npm/git) |

Cursor, Gemini CLI and Amp: per the `vercel-labs/skills` installer's table,
all three read project `.agents/skills`; their user-global dirs are
`~/.cursor/skills`, `~/.gemini/skills` and `~/.config/agents/skills`. The box
image does not ship them, so they are out of scope. If a user has one, write
the same `SKILL.md` into its global dir. This is a secondary source: check each
agent's docs before relying on it.

### The cross-agent conventions

- **Agent Skills (agentskills.io).** A folder with `SKILL.md`: `name`
  (1–64, `^[a-z0-9]+(-[a-z0-9]+)*$`, must equal the folder name), `description`
  (≤ 1,024), optional `license`, `compatibility` (≤ 500), `metadata`
  (string→string), `allowed-tools` (experimental). Keep the body under about 5,000
  tokens and 500 lines, and keep references one level deep. All four agents
  implement it, but pi and opencode are lenient and Claude Code adds its own
  fields.
- **`.agents/skills`.** The vendor-neutral folder: read natively by Codex
  (its canonical location), opencode and pi, and per vercel-labs/skills by
  Cursor, Gemini CLI and Amp at project level. Claude Code is the exception, so
  the installers keep the real folder in `.agents/skills` and symlink it into
  `.claude/skills`. That is what the author's machine shows: `~/.agents/skills/agent-browser`,
  with symlinks `~/.claude/skills/agent-browser → ../../.agents/skills/agent-browser`,
  `~/.pi/agent/skills/agent-browser → …` and `~/.codex/skills/agent-browser → …`,
  installed by `npx skills` (lock: `~/.agents/.skill-lock.json`). The suna
  repo is wired the same way: every skill is a real folder in
  `.agents/skills/<name>/`, `.claude/skills/<name>` is a committed relative
  symlink to it, third-party skills are pinned in `skills-lock.json`, and
  `AGENTS.md` (with `CLAUDE.md → AGENTS.md`) documents the rule. The author's
  `~/.codex/skills/agent-browser` and `~/.pi/agent/skills/agent-browser` links
  duplicate the `~/.agents/skills` copy, which those agents already read.
- **AGENTS.md (agents.md).** Plain Markdown, the nearest file wins.
  Codex, opencode and pi read it natively. Claude Code reads it only when no
  `CLAUDE.md` exists, or through `@AGENTS.md` (suna's `CLAUDE.md → AGENTS.md`
  symlink).

## Skill or instruction file?

| Need | Vehicle | Why |
|---|---|---|
| How to onboard, fork, scale, resize, save, reach the computer, the safety rules | the skill | procedures, needed only when the task calls for them; the description triggers on ptxp, boxes and heavy work on a box |
| "You are on box `main` (4 CPU, 8 GiB), load 3.1, `main-1` idle; heavy work → fork/scale" | always-loaded context, injected | every session, whatever the task. A skill description cannot carry live numbers and is not always matched |

So the skill's first instruction is "read `~/.pt/context.md`". On each box,
the context file is also put in front of the agent without waiting for the
skill, by the mechanism below.

## Dynamic context

### The file

`ptxp agent` (the box side, already running for the link) writes
`/run/pt/context.md` atomically every 30 s and on every box event.
`/run` is tmpfs on the box's own root disk, so the file is per box. The home
holds one symlink, `~/.pt/context.md → /run/pt/context.md`: one path for every
agent and the skill, and the right content on every box. Agent sessions on a
box therefore always read their own box. Two things to verify:

1. The home volume's FUSE layer stores symlinks and `readlink` works across
   boxes. If it does not, fall back to `~/.pt/boxes/<box>/context.md` and set
   `PT_CONTEXT` in `/etc/profile.d` (the skill would then read
   `${PT_CONTEXT:-~/.pt/context.md}`).
2. The ptxp.md spec text "`~/.pt/context.md`, refreshed by `ptxp agent`" needs
   the symlink detail added.

Format: factual statements, not orders (Claude Code's hook docs warn that
imperative injected text can trip prompt-injection defenses). Since
2026-10-26 it describes the whole distributed computer, not only this box:
the state model, every box on the home with its load, sessions and coding
agents (from `~/.pt/boxes/<box>.json`, each box's own report), the forwarded
ports with their URLs on the computer, the spend rate and limit, and where
work runs; about 45 lines, ≤ 6,000 chars (Claude Code's SessionStart passes
up to 10,000 whole; opencode, Codex and pi read the file). The golden text is
`agent_context::tests::GOLDEN`. The first version (≤ 2,000 chars) was:

```markdown
# PTXP box context (updated 2026-10-24T14:03:11Z)
This session runs on PTXP box `main` (Platinum, eu-west), 4 CPU, 8 GiB RAM, 50 GiB disk.
Load (1/5/15 min): 3.4 / 2.9 / 2.1. CPU pressure 18% (avg60). Memory: 2.1 GiB available, pressure 0%.
Attached terminals: 2 (the user is typing here).
Other boxes (same home volume): main-1 running 4c/8g load 0.1; exp-1 stopped.
Saved machine: v3 (2026-10-22). Computer: linked (marko-mbp), forwarding 3000, 5173.
Heavy work (builds, full test suites, installs, parallel agents) goes to a fork or scaled box when this box is loaded; the ptxp skill has the commands.
```

### Per agent (on a box)

| Agent | Mechanism | Exact config | Fresh how often |
|---|---|---|---|
| Claude Code | `SessionStart` command hook in a **managed drop-in** on the box's root disk (no edit to the user's `~/.claude/settings.json`, which is shared and came from their Mac) | `/etc/claude-code/managed-settings.d/ptxp.json`: `{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"cat ~/.pt/context.md 2>/dev/null \|\| true","timeout":5}]}]}}` | each startup, resume, `/clear`, compaction, fork |
| opencode | system config `instructions` (arrays from every config are combined; only this key is set) | `/etc/opencode/opencode.json`: `{"$schema":"https://opencode.ai/config.json","instructions":["~/.pt/context.md"]}` | re-read when the file changes, before the next model request |
| Codex | pointer block in global `AGENTS.md` (on the home volume) | `~/.codex/AGENTS.md`, block below. A `SessionStart` hook in `~/.codex/hooks.json` (`cat ~/.pt/context.md`) would inject it, but Codex skips user hooks until the user trusts them; offer it, never pre-trust it | the agent reads it when the pointer tells it to |
| pi | pointer block in the agent-dir context file (home volume) | `~/.pi/agent/AGENTS.md`, block below. Later: a `~/.pi/agent/extensions/ptxp.ts` `before_agent_start` handler that appends the file per run | as Codex; per run with the extension |

The pointer block (Codex, pi), between markers so `ptxp` can update and remove
it without touching the user's text:

```markdown
<!-- >>> ptxp >>> -->
When `$PT_BOX` is set, this session runs on a PTXP box (Platinum). `~/.pt/context.md` holds this box's size and load and the other boxes; read it before builds, test suites, installs or parallel agents. The `ptxp` skill has the commands to fork, scale, resize or save instead of overloading this box.
<!-- <<< ptxp <<< -->
```

The block is written only into a home that has arrived. During onboarding the
box boots while the home uploads, and a box's write to a file the upload also
sends wins when its private mount commits: a block written into a Codex or pi
file not yet uploaded would replace the user's file. So box setup holds the
blocks back for onboarding (`/run/pt-experience/home-pending`), and onboarding
writes them (`ptxp skill install` on the box) after the home is pulled.

Rejected:

- A `` !`cat ~/.pt/context.md` `` line in the skill body. It works in Claude Code
  only, it aborts the whole skill when Bash is not pre-approved, and other
  agents would see the literal line.
- Editing `~/.claude/CLAUDE.md` or `~/.config/opencode/AGENTS.md`. The managed
  hook and the system `instructions` do the same job without changing the
  user's files, and without being shared to boxes that do not need them.
- MCP resources. Agents do not pull resources into context by themselves, so
  this would mean a server per box for one file.

On the user's computer there is no context file and no injection. The skill
there falls back to `ptxp status -o json`.

## Plugins: not the distribution unit (for now)

| | Gain | Cost | Verdict |
|---|---|---|---|
| Claude Code plugin (skill + `SessionStart` hook + `bin/`) | one unit, `claude plugin uninstall` | needs a marketplace (local dir or GitHub), `claude plugin` calls, the skill renamed `ptxp:ptxp`, state in `~/.claude/plugins` and `enabledPlugins` | no: the managed drop-in and a skill folder are two files `ptxp` owns outright |
| Codex plugin | bundles skill + hooks | hooks still need trust; more moving parts | no |
| opencode v2 plugin (`session.hook("context")`) | per-request live context | code against an API that just changed from v1 to v2 | no: `instructions` is already live |
| pi package / extension | per-run live context | TypeScript to maintain | later, for pi only |

Reconsider a Claude Code plugin only to publish `ptxp` in Anthropic's directory
for people who do not run `ptxp`.

## Recommended install plan

### Files

| Where | Path | Written by | Content |
|---|---|---|---|
| Computer | `~/.agents/skills/ptxp/SKILL.md` | `ptxp skill install`; onboarding | the skill (Codex, opencode, pi; Cursor/Gemini/Amp at project level) |
| Computer | `~/.claude/skills/ptxp/SKILL.md` | same | the skill (Claude Code; opencode also sees it, same ID, no harm) |
| Home volume (every box) | `/home/dev/.agents/skills/ptxp/SKILL.md`, `/home/dev/.claude/skills/ptxp/SKILL.md` | onboarding (after the home upload), then `ptxp agent` when its embedded copy differs | the skill |
| Home volume | `/home/dev/.codex/AGENTS.md`, `/home/dev/.pi/agent/AGENTS.md` | same | the marked pointer block (appended or replaced; the user's text kept) |
| Home volume | `/home/dev/.pt/context.md` → `/run/pt/context.md` | box setup | symlink |
| Each box's root disk | `/run/pt/context.md` | `ptxp agent` | the live context |
| Each box's root disk | `/etc/claude-code/managed-settings.d/ptxp.json` | image `setup.sh` | the `SessionStart` hook |
| Each box's root disk | `/etc/opencode/opencode.json` | image `setup.sh` | `instructions: ["~/.pt/context.md"]` |

Use real copies rather than symlinks for the two skill folders. Both are
written from the same embedded string, so they cannot drift, and a copy
survives the home upload and any filesystem that handles symlinks badly.
Nothing of PTXP is written into the user's instruction files on their computer.

### Per repository: none

Every agent reads the user-global folders in every repo, so a per-repo copy
adds nothing and would end up in commits. If a user asks for one anyway (for
example a repo opened by an agent with user skills turned off), write
`.agents/skills/ptxp/` and `.claude/skills/ptxp/` and append both to
`$(git rev-parse --git-common-dir)/info/exclude`. That file is never committed
and covers every worktree of the clone. Never touch `.gitignore`. Note that
pi loads project skills only after project trust.

### Updates

The skill is part of the binary. `ptxp skill install` overwrites the folders
atomically (the existing `write_atomic`). `ptxp update` re-runs it after
replacing the binary. On boxes, `ptxp agent` compares the home copies with its
embedded text at start and rewrites them when they differ, so the newest box
binary wins. The managed hook and `/etc/opencode/opencode.json` are fixed text
in the image; `ptxp doctor` checks that they parse, because an unparseable
managed-settings file stops Claude Code from starting.

### Uninstall

Add `ptxp skill uninstall` (it does not exist yet). It removes each `ptxp/`
skill folder whose `SKILL.md` frontmatter says `name: ptxp`, and the text
between the `ptxp` markers in the two `AGENTS.md` files, on the computer and
on the home volume. The `/etc` and `/run` files belong to the box image and go
away with the box.

## What the current installer gets wrong

`ptxp_move::agents::AGENTS[].skills_dir` (used by `skill::install_locally` and
`skill::volume_paths`) is `.claude/skills`, `.codex/skills`,
`.config/opencode/skills`, `.pi/agent/skills`:

1. `.codex/skills` is Codex's deprecated user path. Codex still reads it, but it
   also reads `~/.agents/skills`, and the same skill in both appears **twice**.
2. Adding `~/.agents/skills` next to `.pi/agent/skills` would give pi a
   name-collision warning. Pick one: `~/.agents/skills`.
3. `.config/opencode/skills` is redundant: opencode already reads
   `~/.claude/skills` and `~/.agents/skills`.
4. The TypeScript prototype (`onboard.ts`) installs into
   `…/skills/platinum-experience/` while the skill says `name: ptxp`.
   opencode's ID is the folder name and the Agent Skills spec requires
   name = folder. The Rust installer's folder `ptxp` is right.

Change: install to `[".agents/skills", ".claude/skills"]`, independent of
which agents are detected. On the next install, delete the old
`~/.codex/skills/ptxp`, `~/.pi/agent/skills/ptxp` and
`~/.config/opencode/skills/ptxp` (only when their frontmatter says
`name: ptxp`). The `installs_into_each_agent` test then expects two paths.

## The skill as written

`skills/platinum-experience/SKILL.md` (about 200 lines, 12.9 KB; rewritten
2026-10-26 around "you are on a distributed computer"):

- The frontmatter is valid for every agent above: `name: ptxp`, an
  814-character description (under the 1,024 limit everywhere) that triggers
  on ptxp/boxes/onboarding, on heavy work inside a box and on splitting or
  handing work between boxes, `compatibility`, and `metadata` (a string map).
  Only Agent Skills keys, plain YAML scalars:
  `skill::tests::the_frontmatter_is_valid_for_claude_codex_opencode_and_pi`.
- The body: read `~/.pt/context.md` first (fallback `ptxp status -o json`);
  what lives where (home, machine, `/work`, caches, compute); a decision table
  for where work runs (here, an idle box, fork, scale, resize, save); work
  across boxes (one branch per box, results back through git or a bundle in
  `~/.pt/xfer`, claims in `~/.pt/tasks/{open,claimed,done}` by rename with a
  2 s cross-host check, `~` for small artefacts only, clean-up); safety (never
  exhaust the box the user types in, never scale beyond the budget, never
  kill other boxes' work, tokens); the computer link; onboarding; manual
  installs (`ptxp skill install --agent`, `--project`).
- It names only real `ptxp` subcommands (checked by
  `skill::tests::the_skill_and_prompt_name_only_commands_that_exist`); it does
  not mention `ptxp autopilot` (spec only, not a command yet).
- No `references/` folder: both installers embed a single `SKILL.md`, and the
  body is well under the 500-line / 5,000-token guidance.

## Sources

- Claude Code skills: https://code.claude.com/docs/en/skills
- Claude Code hooks (SessionStart, additionalContext, 10,000-char cap): https://code.claude.com/docs/en/hooks
- Claude Code memory (CLAUDE.md, AGENTS.md, imports): https://code.claude.com/docs/en/memory
- Claude Code settings and managed settings (`/etc/claude-code/managed-settings.d/`): https://code.claude.com/docs/en/settings, https://code.claude.com/docs/en/managed-settings
- Claude Code plugin manifest: https://code.claude.com/docs/en/plugins-reference
- Codex skills: https://learn.chatgpt.com/docs/build-skills (was developers.openai.com/codex/skills)
- Codex AGENTS.md: https://learn.chatgpt.com/docs/agent-configuration/agents-md
- Codex source (openai/codex `main`): `codex-rs/ext/skills/src/host_roots.rs` (roots, deprecated `$CODEX_HOME/skills`), `codex-rs/ext/skills/src/loader/{mod,host_merge}.rs` (depth 6, path dedupe), `codex-rs/skills/src/interface.rs` (name 64, description 1,024), `codex-rs/hooks/src/engine/discovery.rs` (hooks.json, trust), `codex-rs/hooks/src/events/session_start.rs` (stdout → model context), `codex-rs/features/src/lib.rs` (`hooks` stable, on)
- opencode v2 docs (anomalyco/opencode `dev`, `services/www/src/docs/content/`): `skills.mdx`, `instructions.mdx`, `config.mdx`, `plugins.mdx`, `build/plugins/migrate-v1.mdx`; v1 pages: https://opencode.ai/docs/skills/, https://opencode.ai/docs/rules/, https://opencode.ai/docs/plugins/
- pi 0.87.1 docs (installed package `docs/`): `skills.md`, `configuration.md`, `extensions.md`, `packages.md`; https://unpkg.com/@earendil-works/pi-coding-agent/docs/skills.md
- Agent Skills specification: https://agentskills.io/specification
- AGENTS.md: https://agents.md
- vercel-labs/skills agent table: https://github.com/vercel-labs/skills/blob/main/docs/agents.md
- Local ground truth (read-only): `~/.agents/skills` + `.skill-lock.json`, `~/.claude/skills` symlinks, `~/.claude/settings.json` (one `SessionStart` hook from herdr), `~/.pi/agent/extensions/herdr-agent-state.ts`, `~/.codex/skills/.system`, `~/.config/opencode/{AGENTS.md,opencode.jsonc}`, `~/Projects/kortix/suna/{AGENTS.md,.agents/skills,.claude/skills}`
