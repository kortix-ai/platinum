# PTXP: the founder's intent and the decisions behind it

Read this before changing PTXP's product behaviour, its rollout or its
visibility. It records what the founder asked for and why, so a later session
continues the same product instead of re-deriving it.

- The contract (requirements, objects, wire behaviour): [`docs/internal/ptxp.md`](../docs/internal/ptxp.md).
- The v2 design (durability classes, elastic box, implicit compute, phases): [`docs/internal/ptxp-v2.md`](../docs/internal/ptxp-v2.md).
- How the Rust code meets the contract: [`DESIGN.md`](DESIGN.md).
- The platform north star this sits on (storage is the product, compute is disposable, elastic both ways, always safe): [`docs/internal/north-star.md`](../docs/internal/north-star.md).

Recorded 2026-10-28.

## North star

**A seamless, autoscaling cloud dev computer with a local developer
experience.** You keep developing exactly as on your laptop: your editor,
`localhost`, your files, your agents. The computer behind it is a (micro)VM on
Platinum that grows and shrinks with the work, never runs out and never loses
anything. At the end of the day it is one VM that autoscales dynamically, with
very good DX/UX.

- **Your Desktop is a volume.** Everything is volume-first: the setup (OS,
  tools), home (logins, agent sessions), work (code) and caches are volumes;
  compute is a function applied to them, attached anywhere and replaced at
  will. There is one Desktop per user, one main config.
- **Local DX.** The Desktop shows up on your computer while you develop:
  every port on `localhost`, your computer's files at the same paths on the
  machine (`/mac`, screenshots, clipboard), terminals that never drop, and the
  code synced to your computer so local tools and editors see it.
- **Compute is implicit and elastic.** You never pick a size or a machine.
  You use exactly what the work needs and pay for exactly that.
- **Roadmap, in order** (founder, 2026-10-28/29):
  1. **Vertical first**: live CPU/RAM resize of the running machine up to a
     per-machine cap, plus live migration to move it to a bigger or emptier
     host when it outgrows its node. "Dynamically upgrade your compute if you
     need more."
  2. **Horizontal later**: more machines on the same Desktop, placed per
     session (window, agent, service), behind three illusions: one live
     filesystem (shared `/work`), one network (`localhost` is the Desktop),
     one process view. Copies of `work` only when isolation is asked for.
  3. **Team pools**: a trusted team shares one compute pool and one bill
     while each person keeps their own Desktop (their volumes, sessions and
     agents). The pool is sized for the team's combined peak (developers are
     rarely all busy at once), scales vertically and horizontally, bursts into
     general capacity when full, and shares a team setup image and a team
     cache. Per-person scoped keys are a prerequisite.
  4. Platform-wide, Platinum moves to volumes as the only source of truth and
     a stateless compute layer: hosts hold caches and RAM only ("Neon, for
     whole computers"; costs and steps in §12).
  5. A single machine never spans hosts: one VM tops out at one host
     (multi-host single-system-image is too slow for dev work); beyond that
     is horizontal.

Ideas beyond the roadmap (compute as a function, workers forked at now, a
shared cache, defrag, durability tiers, a premium workstation tier, two-way
local sync) are kept under "Future ideas" in §12: recorded, not planned.

The full design is [`docs/internal/ptxp-v2.md` §12](../docs/internal/ptxp-v2.md#12-north-star-the-elastic-desktop).

## The bar

PTXP is an **S-tier cloud dev experience**: one durable computer on Platinum
that a developer and their coding agents live in.

- **Stateful**: work, sessions and agents survive restarts, host loss and
  sleep. Losing a byte of a user's work is the worst outcome PTXP can have.
- **Implicit compute**: the user has *your computer*, never boxes. Machines,
  sizes, names and housekeeping are the system's job (a user may still
  name them: *Names* below). A housekeeping chore
  that needs a user command is a design gap: the box does it by itself and
  says so in one quiet line.
- **General**: every rule works for every user, repo layout, package manager
  and coding agent (Claude Code, Codex, opencode). Nothing is shaped around
  one person's setup.
- **Calm**: no question, timeout or prompt ever creates, stops or renames a
  machine. Windows reconnect by themselves; nothing freezes or sits in
  "reconnecting".
- **A window is indistinguishable from a local tab** (founder, 2026-11-02:
  "flawlessly work same as local"). Mouse, scroll, selection, copy, titles,
  colours and the cursor behave as in a local tab, before, during and after
  any reconnect or sleep. **PTXP never sets terminal modes of its own**: the
  terminal is only ever in the modes the box's current program set, and
  nothing PTXP makes is ever typed or printed. The one deliberate
  difference: a program that died with mouse/focus reporting on leaves it on
  in a local tab (its shell then gets every move typed); a window turns it
  off once a shell is at its prompt (the holder does it, so it needs a box
  on a current ptxp: the link keeps every box current). Whatever the
  program asks for (mouse, alternate screen, alternate scroll) reaches the
  terminal unchanged, with any holder: #2485 failed closed over an older
  holder, and Claude Code's wheel turned into arrow keys in its input
  (2026-11-02). Guarded in CI by the local-tab oracle (`ptxp-term` session
  tests `a_window_is_a_local_tab_*`, `a_claude_like_tui_scrolls_*`) and live
  by `verify/experience/wake/run.py`.

## Visibility: internal beta

PTXP is **private, internal only**. The founder: "I basically only want to
use PTXP internally right now as beta … entirely".

- Gate: `flags.ptxp_enabled` (default false) plus the per-org override
  `limits.org_overrides[orgId].ptxp`. `GET /v1/auth/me` reports
  `features.ptxpEnabled`; the CLI, web routes, release downloads and
  `ptxp update` all check it.
- Orgs without it see 404 everywhere: `/ptxp/**`, `/experience/**`,
  installer, releases, the layout API, docs, sitemap, OpenAPI.
- Admin control: Admin › orgs › *internal beta · ptxp*, or
  `pt admin ptxp list|enable|disable <org-id|slug|email>` (internal builds
  only). Only orgs marked internal (`metadata.internal`) can be enabled; an
  outside org needs the explicit `--external` override.
- Enabled on 2026-10-28: Production **Kortix** (`org_01KVE121TXMT2H3JW4RAETZ3FV`)
  and **Kortix Dev** (`org_01KVJSRFEQQQK4G1XGXT9SXKPT`); Development
  **Kortix Inc** (`org_01KRKAYHARJC30GEH77PRQNXK7`).
- Releases are private GitHub releases, served only to signed-in members of
  enabled orgs. The public `@platinum-dev/cli` npm build carries no PTXP code
  (`bun run build`); `bun run build:internal` builds the full CLI. A test and
  the release workflow fail if PTXP code reaches the public build.

Making PTXP public is the founder's decision alone.

## Product decisions

| Topic | Decision |
|---|---|
| Identity | One identity: *your computer on Platinum* (home + work). The laptop is *this computer*. Boxes are *machines*, the saved OS is the *saved setup*. The system picks the **primary** machine; it moves by itself after a rescue. `--box` is hidden, for scripts. |
| Storage | Split by what each byte is worth: **work** volume (repos, uncommitted changes), **machine** root (OS, tools), **home** (logins, sessions), **scratch** (caches, package stores, build output; never saved or replicated: "node modules caches … being replicated is ofc useless"). Databases and Docker volumes stay on a saved disk. **RPO, enforced (M0):** work, machine and home lose at most 60 s of saved work to a host loss under any write rate, as long as storage accepts saves. The host saves crash-consistently without waiting on the guest, and slows (never fails, never freezes) a writer that outruns the uploads. Scratch is never saved. An acknowledged fsync is not yet host-loss durable (M3). See [`docs/internal/vol-rpo.md`](../docs/internal/vol-rpo.md). |
| Size | Default machine is laptop-class: 16 vCPU, 64 GB RAM, 100 GB disk growing live by itself at 90% up to 500 GB (root disks are billed by bytes stored). Capacity shortage steps down to a smaller machine instead of failing. |
| Names | Users name their computer and machines whatever they like (founder, 2026-10-28: "give option so u can name em whatever u want"): `ptxp rename <name>` (your computer) or `ptxp rename <machine> <name>`, and a rename on each machine card of `/ptxp/app`. A rename never drops a window or a forwarded port. Messages still say *your computer* for the primary; the name shows where machines are listed (`status -v`, the web cards). |
| Scaling | Vertical first: live CPU/RAM resize up to a per-machine cap, live migration to a bigger or emptier host. Horizontal (more machines on one Desktop, placed per session) comes after. Until then a second machine is a fork of the current one as it is now, for an explicit task or agent. |
| Live resize (2026-10-30) | Founder: "ensure perfect hot resize will work flawlessly e2e down & up". Every machine boots with room both ways, for every user, automatically: at a **floor** of a quarter of its size (never under 2 GB) with memory up to a **ceiling** of 8x the floor plugged live, so a 64 GB machine moves live between 16 and 128 GB and 1 to 32 vCPU (`docs/internal/live-resize.md`). It still has the size it asked for when it is ready. Billing and host capacity follow the size it has, never the ceiling. A RAM decrease never takes memory in use: it stops at use + a margin and says so. `ptxp resize` changes a running machine live without asking; outside the range it says why and asks before a restart (never a silent restart). The in-box context states the range, so an agent answers "can you downscale to 48 GB" from facts. A machine booted before this keeps its shape until its next start. |
| Window title (2026-10-30) | The title belongs to the program in the window (Claude Code names its session there). Founder: "it hijacks what I would actually want to see there". A connected window never writes a title of its own; cost and usage are `ptxp usage` and `ptxp status`. Only while a window is reconnecting or its machine sleeps does it show that state, pushed on the title stack and popped as soon as it is back. |
| Housekeeping | The machine cleans itself (finished pushed worktrees, unused caches, Docker build cache) daily and from 85% full, before any disk grow. No `gc` command for users. **/work, 2026-12-03** (founder's standing rule, relayed after main2's `/work` hit 99% a second time: "housekeeping is automatic for every user, and nothing the user can't get back is ever lost"; "never happen again"): clean pushed idle worktrees go after 7 days (1 day from 85%); worktrees kept for their work lose only their rebuildable folders (`node_modules`, `.next`, `.turbo`, `target`, `.venv`) after 3 idle days (1 day from 85%; from 95% any checkout with no process for an hour); caches go least recently used first from 85%. Never anything uncommitted, unpushed, in use, locked or under `ptxp work keep`. One scan of /work at a time, no full-tree walks, deletions paced on io pressure. Every removal logged with its branch (`/work/.pt/clean.log`); one notification when a pass under pressure freed space. `ptxp work clean --plan` shows the next pass (a window into the automatic one, not a chore). docs/internal/storage-classes.md "Housekeeping". |
| Work safety | On a box, `git` goes through a safety net that saves what a destructive command would remove to `/work/.recovered/` first; `ptxp recover` restores it. |
| Sessions | Every window, its folder and its agent session are recorded on a saved volume and reopen after a restart; agent resume commands are pre-typed, never run. |
| Shell hook folders (2026-11-04) | The hook ships with the CLI (`install.sh` runs `ptxp hook install`) but opens a new window on the box only in folders the user chose. Founder, after a hung box left him without a local terminal: "configure with ptxp what paths it should trigger on … so that it's not globally on your entire computer … all of these things should be set up by the agent in the initial onboarding". `[hook] paths` in ptxp.toml; `ptxp hook add|rm|list`, `on|off` the switch, `status` both (also in `ptxp status`). **Globs, not regex**: a plain folder matches itself and everything under it; an entry with `*`/`?`/`[…]` is a shell `[[ == ]]` glob (`*` crosses `/`), also covering what is under its matches. Globs are what the shell matches natively (no fork, the same rules in Rust and in the block, parity-tested in zsh and bash) and what users already write; a regex would need a process per window or a second dialect. No folders = every shell local, silent. Onboarding and `ptxp move` add each moved repository's local folder. **Existing global installs** get `paths = []` at their first ptxp command with one line naming `ptxp hook add`: nothing local records which folders moved before (the home's manifest names only box paths), and guessing could send the wrong windows to the box, so it never stays global and never guesses. `PT_LOCAL=1` is the one-window escape. |
| Idle (2026-12-12) | Founder, after his primary main2 was idle-stopped at 04:42 UTC overnight and his windows came back "main2 restarted": "why does the machine ever shut down just keep it on 24/7 thats the whole point to some extent". For every user: **the primary machine (the line, and a rescue that takes it over) never sleeps by itself; it runs 24/7 until the user runs `ptxp stop`** (`auto_stop_minutes` 0). **Extra machines** (`new`, `fork`, `scale`, the autopilot's) still sleep after 30 idle minutes (only real activity keeps one awake; a window waits for it), and the autopilot still stops idle extras, never the primary. **Spend caps are unchanged**: they stop any machine, the primary included, and never fail open. **Existing primaries** (made with a 60-minute timer) need no action: the link turns the timer off once at its next prepare (`PATCH /v1/sandboxes/:id {auto_stop_minutes: 0}`; an API without the field is skipped silently and asked again). |
| Releases | Every build is stamped with its commit (`ptxp --version`), never downgrades a box, and is released automatically when ptxp changes reach prod. |
| Agent links | The founder's bar (2026-10-30): copy one URL from the PTXP docs or app, say "move this project to PTXP" to any coding agent, and the whole project moves with every secret, variable, login and tool it needs from the entire machine. The URL is an agent link, `platinum.dev/ptxp/move.md?k=ptxpl_…`: an HMAC token (`PT_PTXP_LINK_SECRET`, `apps/api/src/ptxpAgentLink.ts`) naming only the org and an expiry (24 h), minted by a signed-in member (`POST /v1/ptxp/agent-link`, "Copy for your agent"). It opens only the runbook, the installer and ptxp downloads; no API route accepts it; each use re-checks the org still has PTXP (the web gate posts it to `/v1/ptxp/agent-link/check`, body only). Never a real API key in a URL. Everything else stays the same 404. The URL is in request logs (Vercel), so it is kept short-lived and low-power instead of secret. |
| Docs | One source, `ptxp/docs/*.md` (plus the agent prompts in `ptxp/prompts/`): embedded in the binary (`ptxp docs [topic]`, no web sign-in needed) and rendered at platinum.dev/ptxp/docs behind the same gate (404 for every other org). Each page opens with the private-beta note. The founder's use case (2026-10-30): any coding agent, told one sentence, moves the work in progress (repo or worktree, uncommitted/untracked/stashed state, env files, the agent conversation) to the user's computer on Platinum and proves parity: "Move this work to my PTXP box: run `ptxp docs move` and follow it." |
| Local computer, on by default (2026-11-04) | A box uses everything `ptxp local` offers on the computer linked to it, for every user, on a fresh install, with no flags. Founder, after an agent on his box was refused `ptxp local exec -- zsh -lc 'supabase stop …'`: "make sure all of this is allowed by default in default setup & whatnot" and "this will work for whatever computer is running the ptxp right, like out of box". The link's default (`LinkPolicy::default`, rev 2): files `~` read and write anywhere under it (no longer only Desktop and Downloads), `$TMPDIR` read-only, `exec`, clipboard both ways (`paste`, images), open, notify. Still never reachable: the held-back secrets, logins and keys, and writes to files that run code. The `--deny-*` flags are the opt-outs. Every exec is one line in `link-<box>.log` (the command, secrets elided) and the first one shows a notification. **Existing installs:** link.json never recorded what a user chose, and `--deny-exec` wrote the same bytes as the old default, so a file without `rev` (every one before this) gets `exec` and `paste` on and an exactly-Desktop-and-Downloads write list widened, on read; what only a user could have written (fewer folders, `write: false`, no temp, no images, a narrower write list) stays. From now on each flag is recorded in `chosen` and a later default change never overrides it. The in-box context and the skill tell agents to use it without asking. **Exactly like running locally (2026-11-04):** `ptxp local exec` streams (stdin in, stdout/stderr out live and apart, exit code, Ctrl-C/SIGTERM forwarded, `-t` a terminal, no time limit, a brief link drop resumes it, asleep/offline fails in one line within a minute) and runs with the interactive shell's PATH (`.zshrc` tools); `ptxp local port <n>` puts the computer's `localhost:<n>` on the box, on by default like the rest (`localhost` in link.json, `--deny-localhost`), each port logged and the first one notified. |
| A box that does not answer (2026-11-04) | Founder, after main2's guest stopped answering for ~9 min and every new terminal hung on it: "my whole computer is bricked … because i can't open a new terminal"; "imagine if a normal user that doesn't have access to the bare metal now would use this … i want all of this handled flawlessly"; "it should fail gracefully". For every user: **a window never traps you.** A new window the hook opens falls back to a local shell within 6 s when the box does not take its terminal (`ptxp: your computer is not answering · ptxp restart`), and at once on Ctrl-C, offline, an API that hangs or an expired login. In an open window, keys that get no output for 5 s and an exec that does not come back mark the box not answering: one note with the fix, the title says so, and Ctrl-C twice leaves within a second (the session is kept, the terminal restored); the same holds while it reconnects to a box that never answers (before: Ctrl-C was only held for the box, for up to 24 h). **`ptxp restart`** (`POST /v1/sandboxes/:id/restart`, for the web app and agents too) works on a box that does not answer: the host saves the disk as it stands (crash-consistent), kills the VM and starts it again, `--elsewhere` on another host; an answering box asks first (`--force` skips that). It says what was kept (`saved` / `crash_consistent` / `lost` since a time). `stop` waits for its save and says what it kept; `up` restarts a running box that does not answer; `exec` and `tabs` fail fast with the fix. **Auto-heal**: a PTXP box on a root volume whose guest has not answered the host for 5 min while the host keeps reporting is restarted by the platform (15 min while its disk reports freeze trouble: a write storm drains by itself, and a restart would lose RAM for nothing), at most once per 30 min and 3 per day, then it pages (`ptxp.box.heal_exhausted`) and leaves it to the user; each heal is a `ptxp.box.healed` warning, a failed restart pages. The invm-ping phantom reaper no longer turns such a box into `failed-start`. `ptxp status` tells the truth with a next step ("not answering since 03:49 · Platinum restarts it by itself in ~3 min, or ptxp restart now", then "healed at 03:58: … everything written to disk is kept"); "do not stop the box until this clears" is gone: a stop never drops unsaved writes. |
| Never bricked (2026-11-04) | Founder: "hardcore refactor & ensure all of this is max robust and fails gracefully & never bricked & all". For every user: **no ptxp command, window or background process can hang, trap the user, corrupt the terminal or leave the computer unusable**, whatever the box, network, API, login or disk does. Every failure is one line: what is wrong and the exact fix (`ptxp_api::Problem`: offline, DNS, a Wi-Fi login page, the clock, an expired key, busy, down; never "try again" for what retrying cannot fix). A new window from the hook is back at the local shell within seconds, and a watchdog that needs no async code gives it back at 12 s whatever happens inside ptxp; the rc block restores the terminal after ptxp even after `kill -9`. One terminal guard puts every mode back on every exit, signals and crashes included. A damaged ptxp file is kept aside and the defaults used (said once); an unreadable one is never written over. `ptxp update` never half-installs (all staged and checked, the old binary kept, `--rollback`), and gets the release from GitHub through an authed `gh` when platinum.dev cannot serve it. `doctor --fix` / `verify --fix` repair this computer with no network first. The link daemon restarts itself after a crash and never spins. Guarded in CI by the chaos tests (DESIGN.md "Failures, structurally"). |
| Sessions nobody returns to (2026-11-05) | Founder's standing rule, "housekeeping is automatic and nothing is lost", applied to restored windows (relayed to the implementing agent the same day). For every user: a session no window has been attached to for **7 days** is saved (its directory, scrollback tail, agent and resume command: the record a restore starts from, on the home volume, so it survives restarts and moves) and only then its holder and shell are ended (`ptxp hold --park`, run hourly by `ptxp agent`). `ptxp tabs` still lists it, marked `saved`; the machine's restore leaves it be; a window attaching to it the usual way starts it from the save, scrollback replayed and the resume command typed as a restore does, and it is live again. A session with a window attached, or one in the last 7 days, is never touched: the server itself refuses while any other connection is there or one came after the cutoff, and nothing new starts under the name while the save holds its lock. A crash between the save and the end loses nothing (the save is an ordinary record). |

## Lessons the incidents taught

Each is a rule now; the PR that encodes it is the source of truth.

- **A save that fails is an emergency, not a retry loop.** A root disk failed
  to save for 4 h and lost 14.6 GB at stop (2026-10-27, #2028/#2034); a work
  volume's 85 GB backlog stalled for 5 h on one oversized chunk-claim request
  (2026-10-28, #2118). Stops never discard unsaved data, saves batch large
  backlogs, and `vol_live_save_stalled` pages within 10–15 min (#2083).
- **Prove a page reaches a human.** No alert webhook is configured; delivery
  through Better Stack is unverified (open below).
- **A fork or save waits for the last write** (#2080).
- **Migrations survive the 30 s statement timeout, and every region migrates
  before any region swaps** (#2064, #2081). Merged migrations are append-only.
- **One link per computer, never machine-to-machine**: two link daemons
  replacing each other froze every terminal (#2068). A machine restart or
  link change ends every terminal stream within ~15 s so windows reconnect
  (#2086).
- **A sleep or a network change redials everything at once; an outage types
  nothing.** The link's own timers stop while a laptop sleeps (2026-10-30: 12–80 s
  to come back, and an outage's mouse moves typed into a shell as `35;81;6M…`).
  A window holds no reports and keys only through a sub-second blip, and comes
  back in the program's modes the box names.
- **A box's ptxp must keep up with the computer's**: main2 ran the
  2026-10-27 build for a week (`/usr/local/bin/ptxp` 0.1.0), so no holder fix
  reached it, and a window over it typed mouse reports into zsh
  (`35;43;22M…`, 2026-11-02). Only box setup ever sent a build, and it runs
  when a box is made or resized. Now the link brings every box's ptxp up to
  the newest of this computer's build and the newest release on each prepare
  (its start, every box start) and on a new release: atomically, never a
  downgrade, running sessions untouched; `ptxp status` warns while it lags. Its **link agent** follows too (2026-11-04: main2's agent stayed a release behind its own ptxp, because a link restart prepared the box before bringing its ptxp current, so `ptxp local exec` streaming never reached it): right after a link start the box is prepared once more when its ptxp was just updated (windows are reconnecting anyway), and an agent whose box ptxp became newer becomes it in place once no window or stream is open on it.
- **A background job that fails every time is an outage, not a log line.**
  From 2026-12-01 to 12-03 main2's cleanup failed all 5,926 passes with
  `Permission denied` (the host remounts `/run/pt` root's at every boot and
  nothing made it dev's again), retrying every 30 s, while `/work` filled to
  99% and the box crawled. Now every start fixes `/run/pt`, the agent heals it
  itself, and a pass that cannot run waits 10 min.
- **Tests never read the developer's real config**: CI runs with an empty
  `XDG_CONFIG_HOME`.
- **The control plane's disk is production**: crashed sweep spill filled it
  and refused every upload (#2056); deploys clean first.

## Open items (2026-10-28)

1. Alert delivery: confirm Better Stack pages a person for critical
   `[alert:*]` events, or set `PT_ALERT_WEBHOOK_URL` as an environment secret.
2. Private downloads: set `PTXP_RELEASES_GITHUB_TOKEN` (read-only contents of
   `kortix-ai/platinum`) on the production Vercel project; until then the
   installer and `ptxp update` cannot download.
3. Ordinary (non-root-volume) sandboxes: autogrow is off by default
   (`limits.disk_autogrow_max_gb = 0`) because their disks bill by size.
   Recommendation: opt-in plus a "disk almost full" warning; founder to decide.
4. Unfinished: idle-stop live E2E and `/v1/billing/limits` latency; a
   session-restore follow-up.
5. Host `45.81.254.124` cannot be rolled (refuses the CI key); keep internal
   orgs off it.
6. The founder's machine `main2` keeps a 7.7 GB safety copy of `/work` at
   `/var/lib/pt/work-mirror/`; delete it once confirmed unneeded.
7. Pricing: the founder wants PTXP compute priced at a 60% margin over what
   Platinum actually pays (today's list price is 9 µ$/vCPU-s, 3 µ$/GiB-s,
   72 µ$/GB-h for all of Platinum; a 16 CPU / 64 GB machine is $1.21/h).
   Before deciding: confirm the real host cost (the config's
   `pricing.infra_cost_per_host_hour_usd` = $1.0 is an estimate for an
   EM-I520E) and measure real fleet utilization; at $1/h and ~50% sold, 60%
   margin is ~$0.026/vCPU-h and ~$0.0065/GB-h (~$0.83/h for 16/64). Platform-
   wide price changes are a separate, customer-facing decision.
