# pi in a cell

A coding agent whose loop runs inside a **V8 isolate with no filesystem and no
child processes**, keeps its transcript in the cell's own SQLite, and survives
the death of the process running it.

Everything below was measured on the pinned `celld 0.3.0` from
[`../pt-celld.spec.json`](../pt-celld.spec.json), against a real S3 (MinIO), with
a real `celld deploy`. `./test/e2e.sh` reruns all of it.

```
== 1. the cell serves the agent bundle ==
  PASS agent worker is live inside celld
== 2. a prompt reaches a real shell ==
  PASS the tool ran a real command (proof.txt = AGENT_RAN_42)
== 3. the transcript is in the cell's SQLite, in pi's shape ==
  PASS transcript is user,assistant,toolResult,assistant
== 4. replaying a toolCallId does not re-execute ==
  PASS retry served from the ledger (runs stayed 1, replayed=1)
== 5. the session survives SIGKILL of the node ==
  PASS a new process read all 8 messages back from the bucket
```

## The one thing that decided the architecture

**`@earendil-works/pi-coding-agent` cannot run in a cell.** It imports `fs`,
`fs/promises`, `path` and `readline` at module top level — bundling it for a
worker target fails with **106** unresolved imports.

**`@earendil-works/pi-agent-core` bundles clean.** Same `Agent`, same tool
shape, no host assumptions. The whole worker is **566 KB**.

So this builds on `pi-agent-core` and gives up `pi-coding-agent`'s session tree,
skills and compaction plumbing — all of which are re-addable on top, and none of
which are the hard part.

## Shape

```
  cell (V8 isolate)                        daemon (a box with a shell)
  ┌────────────────────────┐               ┌──────────────────────┐
  │ pi Agent loop          │  POST /exec   │ bash -lc, one dir    │
  │ tools = fetch(...)     │──────────────▶│ per session          │
  │ SQLite: msgs, ops      │  opId cached  │ opId → result cache  │
  └────────────────────────┘               └──────────────────────┘
        │ LTX → object storage
        ▼
   transcript survives the node
```

No SSH and no agent protocol: three POST routes and a bearer token.

| route | body | returns | pi tool |
|---|---|---|---|
| `/exec` | `{opId, sessionId, command, timeout}` | `{stdout, stderr, exitCode}` | `bash` |
| `/read` | `{opId, sessionId, path, offset?, limit?}` | `{content, lines}` | `read` |
| `/write` | `{opId, sessionId, path, content}` | `{ok}` | `write` |

## The two invariants

**1. `opId` is pi's own `toolCallId`.** It is stable across a retry, so a cell
that dies mid-command and resumes elsewhere retries with the same id, and the
daemon returns the first result instead of running `rm -rf build && ...` twice.
Claim 4 is that property, and disabling the cache fails it (`the command
re-ran: 1 -> 2`) while claims 1–3 still pass.

The cell also writes the op to its own `ops` table **before** the call, with
`INSERT OR IGNORE` so a retry does not erase the evidence. That is what
distinguishes "never started" from "may have run" after a crash.

**2. Storage is truth, memory is cache.** `agent.state.messages` is rebuilt from
SQLite on *every* request, not only after an eviction — so the resume path is
exercised constantly instead of on the rare occasion it matters. The user
message is persisted before the model runs; the assistant message and its tool
results are persisted together on `turn_end`, because that is the only point
where the transcript is consistent.

## What cost the most time

**celld routes a cell to its owner by node id, and the id must be stable.** A
node restarted with a fresh identity is not the owner, so every request answers:

```
DurableObjectRoutingError: The Durable Object owner is currently unreachable
celld: peer owner unreachable scope=AgentCell:4f19… owner=127.0.0.1:8090
       error=peer no longer owns AgentCell:4f19…
```

The transcript was never at risk — the routing was. Setting `CELLD_NODE` to a
stable value fixed it, and claim 5 passed on the retry. This is the same hazard
[`../celld-boot.sh`](../celld-boot.sh) calls "the 36x one", from the other
direction: that comment is about ids that collide, this is about ids that
*move*. Under Platinum the host already sets `CELLD_NODE_PREFIX` from the
sandbox id, so a real cell gets this right; a hand-run node does not.

## Running it

```bash
npm install
./test/e2e.sh          # everything: MinIO, deploy, five claims
```

The model is injectable and **scripted by default** — deterministic, offline,
free, and it exercises the entire machinery that is actually ours. Set
`ANTHROPIC_API_KEY` in `wrangler.json` vars for a real model; `src/model.js`
speaks the API over plain `fetch`, because the Anthropic SDK pulls node builtins
and would not bundle.

## Measured cost

One laptop, Docker + MinIO on loopback, `./test/bench.sh`. Read these as an
order of magnitude and a ratio to each other, not as production numbers — a real
deployment puts a network between the cell and its bucket, and between the cell
and the daemon.

| | |
|---|---|
| celld process start → serving | **907 ms** |
| warm request to a live cell | **4 ms** |
| first request to a never-seen cell (cold isolate) | **35 ms** |
| daemon `/exec` called directly (baseline) | **7 ms** |
| prompt: 1 bash call, cold cell, end to end | **112 ms** |
| prompt: 5 sequential bash calls | **133 ms** |
| read a 22 / 102 / 302-message transcript | **2 / 6 / 5 ms** |
| SIGKILL → replacement node serving | **779 ms** |
| first read of that cell after the kill | **151 ms** (302/302 messages recovered) |
| worker bundle | **566 KB** |

Two things fall out of that table.

**A tool call costs ~17 ms of platform.** Warm, one call through the whole cell
is 28.8 ms against 5.9 ms for the same command spawned natively — the daemon hop
adds 0.9 ms of that, the isolate and agent loop the other 22. Five sequential
calls in one prompt cost 98 ms, so each additional call is ~17 ms.

An earlier version of this file said ~5 ms, from comparing 112 ms and 133 ms.
Both of those were COLD-cell measurements, where the cold cost dominated and
hid the per-call figure. Warm numbers are the honest ones.

**Transcript restore is flat and free.** 302 messages read in ~5 ms, no worse
than 22. Rebuilding `state.messages` from SQLite on *every* request costs
nothing measurable, which is what makes "storage is truth" affordable rather
than merely correct.

And the number that matters most is not in the table: an LLM turn is 2–30 s.
Every figure above is between three and four orders of magnitude smaller. Losing
the entire node and recovering a 302-message session costs **~0.9 s** — less
than one model round trip. The platform is not where the time goes, and it is
not where the money goes either; the transcript is the bill.

## How this is built and configured

Platinum has no Dockerfile. A template image is a **spec JSON** applied by the
platform's own builder, and this directory has both halves:

| what | file | how it ships |
|---|---|---|
| the cell runtime | [`../pt-celld.spec.json`](../pt-celld.spec.json) | celld only — the agent is not in the image |
| the workspace | `pt-agent-daemon.spec.json` | ordinary microVM template, `node:22-slim` + the daemon |
| the agent itself | `wrangler.json` → `celld deploy` | a **bucket write**, not an image build |

The workspace spec is **generated from the daemon source** (`npm run spec`),
because `copy` carries file content inline as base64 and hand-pasted base64 rots
the first time someone edits the source. Its ops (`apt`, `copy`, `env`), its name
regex and its cpu/ram/disk bounds are checked against
`POST /v1/templates/from-spec` in `apps/api/src/api/templates.ts`.

`wrangler.json` is the agent's configuration file — celld reads it directly
(bindings, `new_sqlite_classes`, string vars). `deploy.sh` does the three steps
in order: build the workspace, create the cell, write the bundle.

**`Dockerfile.celld` is not part of any of this.** Platinum's builder does not
run on a laptop, so that file mirrors the celld install step purely so
`./test/e2e.sh` can drive a real celld node without a control plane.

The split is the useful part: **the image is the runtime, the agent is data in
the bucket.** Shipping new agent code is a bucket write. It does not reach a cell
that is already running — nodes load a deployment at startup — which is why
`deploy.sh` ends with a stop/start rather than a hope.

## What boots what

celld's own `--help` is the authority; this is the chain, in order.

| stage | input | notes |
|---|---|---|
| 1. image | `../pt-celld.spec.json` | Platinum's builder. celld + `celld-boot`, nothing else |
| 2. entrypoint | `../celld-boot.sh` | reads `CELLD_BUCKET`, `AWS_*`, `CELLD_NODES`, `CELLD_NODE_PREFIX`, `CELLD_CROSS_VM`, `CELLD_NOFILE`; supervises and exits if a node dies |
| 3. node | celld flags / env | `--bucket`, `--endpoint`, `--region`, `--listen`, `--internal-listen`, `--advertise`, and **`CELLD_NODE`** |
| 4. deployment | `s3://<bucket>/<prefix>/deploy/current.json` | written by `celld deploy`, **read at startup only** |
| 5. bundle config | `wrangler.json` | main, DO bindings, `new_sqlite_classes`, string vars |
| 6. secrets | **`CELLD_VAR_*` / `CELLD_VARS_FILE`** | override worker vars at the node — see below |
| 7. all of it, locally | `agent.config.json` → `celldctl.mjs` | one file, one launch path |

### Old versions keep secrets forever

celld retains **every** version it has been deployed; `deploy/current.json` only
names the newest. That is right for rollback and wrong for credentials: a secret
that was in `wrangler.json` once stays in that version's manifest, and fixing the
code does not remove it. Measured — after the fix below, 19 historical manifests
still held `TOOL_DAEMON_TOKEN` and a test API key, and claim 8 kept failing until
they were purged.

**Rotating a leaked credential means purging history as well as rotating the
value.** `node celldctl.mjs purge` drops every version but the current one.

### The credential must not go through step 5

`celld deploy` uploads `wrangler.json`'s vars into the deployment manifest **in
the bucket**. celldctl used to put `MODEL_API_KEY` there, and it did exactly what
that implies — three manifests under `deploy/ptagent/` contained a complete
ChatGPT OAuth JWT. On Platinum that is the org's S3 prefix: a subscription token,
versioned, readable by anything with bucket access, surviving every redeploy.

Where they land is worth knowing, because it is not where you would grep: vars
become `raw_metadata.bindings[] = {name, text, type: "plain_text"}`, not
`"NAME": "value"`. Two earlier versions of the check were wrong in opposite
directions because they pattern-matched the serialisation instead of parsing it
— one reported clean with a planted canary in the manifest, the other flagged 14
innocent objects because a var NAME appeared with an empty value.
`test/scan-secrets.py` parses.

celld already provides the answer, and it is step 6. The credential now rides
`CELLD_VAR_MODEL_API_KEY` in the node's environment, which overrides the worker
var of the same name without ever reaching storage. Verified after the change:
the worker still sees a 1680-char token whose account-id claim decodes, a real
`gpt-5.6-luna` turn still writes and reads files, and a scan of every JSON object
under `deploy/` finds no credential.

### Knobs worth knowing

From `celld --help`, the ones that matter for an agent fleet:

| variable | default | why it matters here |
|---|---|---|
| `CELLD_V8_HEAP_LIMIT_MB` | — | the per-isolate heap budget the whole design is planned around |
| `CELLD_MAX_RSS_MB` | 80% of memory | the shed threshold; the capacity arithmetic assumes exactly this |
| `CELLD_IDLE_EVICT_S` | **disabled** | cells stay resident until memory pressure unless you set it |
| `CELLD_MAX_RESIDENT_CELLS` | — | hard cap, enforced at admission |
| `CELLD_LOCAL_CACHE_MAX_BYTES` | 2 GiB | hibernated SQLite cache |
| `CELLD_DURABILITY` | `fleet` | `fleet` acks at follower-fsync quorum; `bucket` waits for storage |
| `CELLD_OUTPUT_GATE` | on | `0` removes the durability wait from writes |

`CELLD_IDLE_EVICT_S` being disabled by default explains the memory numbers
above: nothing evicted during those runs, so 615 KB/cell is the resident cost,
not an average over hibernation.

## What this is not

- **The daemon's ledger is in memory.** A daemon restart forgets it, so a retry
  spanning that restart *will* re-run. Persisting it is a SQLite file.
- **The daemon is the security boundary** and belongs in a container. Paths are
  resolved and confined to the session directory, but a symlink could still
  escape.
- **No streaming.** The WebSocket route broadcasts event types only; token
  streaming is unnecessary while the cell hibernates between turns.
- **No compaction.** That transcript table is also the LLM bill — it is the
  first thing to build next, not the bundling or the sharding.
