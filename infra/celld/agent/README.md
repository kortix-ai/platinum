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
