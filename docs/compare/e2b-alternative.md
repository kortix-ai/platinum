---
title: "E2B alternatives for persistent agent sandboxes"
sidebarTitle: vs E2B
description: "Compare E2B alternatives for AI agent code execution: Platinum for persistent microVMs and shared volumes, or Modal for sandboxes alongside Modal workloads."
---

Platinum and Modal are E2B alternatives for running AI agent code: choose Platinum for persistent microVM workspaces with versioned volumes, or Modal when your application already uses Modal Images and Volumes.

Stay on E2B for forks that copy loaded variables and running processes. Choose by the state your agent needs between turns, not by the word “persistent” alone.

## Keep your E2B code

The E2B SDK's sandbox, command and file calls run against Platinum unchanged. Set `E2B_API_KEY` to a Platinum API key and `E2B_DOMAIN` to `e2b.sbx.platinum.dev`. [E2B SDK compatibility](/docs/sdk/e2b) lists what the layer supports.

## Compare the execution and state model

| Requirement | Platinum | E2B | Modal Sandboxes |
|---|---|---|---|
| Isolate agent code | An isolated [microVM](/docs/sandboxes) per sandbox | A Linux VM per sandbox ([docs](https://e2b.dev/docs), checked November 2026) | Choose a gVisor or VM runtime ([docs](https://modal.com/docs/guide/sandbox), checked November 2026) |
| Keep a workspace between turns | Persistent by default; stop/start returns to the same sandbox, subject to [retention timers](/docs/sandboxes-auto-stop) | Pause preserves filesystem and memory; paused sandboxes remain until killed ([docs](https://e2b.dev/docs), checked November 2026) | Default lifetime is 5 minutes; configurable up to 24 hours per sandbox ([docs](https://modal.com/docs/guide/sandbox), checked November 2026) |
| Share durable files | [Volumes](/docs/volumes) are generally available and mount into many sandboxes. The default Drive is one live file system; a Disk gives each sandbox a private copy that shares changes as commits | E2B Volumes outlive sandboxes; E2B lists them as private beta ([docs](https://docs.e2b.dev/volumes.md), checked December 2026) | Sandboxes accept the named Images and Volumes used by Modal Functions ([docs](https://modal.com/docs/guide/sandbox), checked November 2026) |
| Keep interpreter variables | A named [code context](/docs/exec#keep-state-between-calls) keeps Python variables between `runCode` calls and returns rich results such as `image/png` | Code Interpreter keeps variables between calls and returns rich results such as charts ([docs](https://e2b.dev/docs), checked November 2026) | Interpreter-variable persistence is not established by the cited [Sandboxes guide](https://modal.com/docs/guide/sandbox) (checked November 2026) |

## Pick Platinum for persistent workspaces

Platinum is an E2B alternative when an agent needs its own persistent microVM and files shared across several sandboxes. A [volume](/docs/volumes) outlives the sandbox that used it. The default volume type, a Drive, is one live file system that every mount reads and writes at once. A Disk gives each mount a private copy: commit to publish changes, and pull to receive other mounts' commits.

Separate returning to the same agent from branching its workspace:

| Operation | Platinum behavior |
|---|---|
| Stop, then start | Keeps memory where supported. Inspect `memory_saved` and `restore` to distinguish memory restoration from a disk-only start. |
| Clone | Creates a new sandbox from an existing disk snapshot. |
| Fork | Takes a disk snapshot and clones it in one call. The parent keeps running. |
| Clone or fork with volumes mounted | Fails with `volume_busy`; detach volumes first, then attach them to the child. |

A Platinum fork cold-boots from disk. It does not copy running processes or memory. See [snapshots](/docs/snapshots) and [what a stop saved](/docs/sandboxes-lifecycle#check-what-a-stop-kept). Do not treat a disk fork as a copy of an in-memory interpreter session.

## Plan the E2B migration

The E2B SDK's sandbox, command and file calls run against Platinum unchanged. Template builds, snapshots, volumes and directory watching do not ([compatibility matrix](/docs/sdk/e2b#compatibility-matrix)). To move to Platinum's own SDK, use the [E2B migration guide](/docs/migrate-from-e2b) to map calls and behavior before changing a production agent. Test reconnects, process output, and file handoffs with a representative agent session before switching providers.

| Existing assumption | Change for Platinum |
|---|---|
| Connecting resumes the workspace | `connect()` returns a handle. Call `start()` or `resume()` explicitly. |
| Code calls share Python variables | Pass a `context` name to `runCode()` (`run_code()` in Python). Without one, each call starts fresh. See [code interpreter](/docs/exec#keep-state-between-calls). |
| Command callbacks stream output | Use [managed processes](/docs/processes) for streaming instead of buffered `exec`. |
| Fork includes attached data | Treat sandbox disk snapshots and volume history separately. |

## When to pick E2B

Keep E2B when preserving your existing Code Interpreter behavior matters more than changing the workspace model. Its [Code Interpreter SDK](https://e2b.dev/docs) keeps variables between calls and returns rich results such as charts (checked November 2026). Platinum's named [code context](/docs/exec#keep-state-between-calls) keeps Python variables too, so compare the result types your agent reads before you switch.

Keep E2B when you need to branch loaded variables and running processes. Its [fork operation](https://docs.e2b.dev/sandbox/fork.md) captures filesystem and memory, unlike Platinum’s disk-only fork (checked November 2026). The original pauses during capture and active connections drop, so reconnect clients afterward. This distinction matters for an agent comparing several continuations of an already-loaded interpreter session.

E2B also documents [pause with both memory and filesystem preserved](https://e2b.dev/docs) (checked November 2026). Do not switch solely to obtain persistence: compare the particular pause, fork, and shared-file semantics your agent needs.

## When to pick Modal

Pick Modal as an E2B alternative when reusing Modal Images and Volumes is the deciding requirement. Its [Sandboxes guide](https://modal.com/docs/guide/sandbox) shows those resources shared with Modal Functions and offers both gVisor and VM runtimes (checked November 2026).

Plan around Modal's [24-hour maximum sandbox lifetime](https://modal.com/docs/guide/sandbox) (checked November 2026). Modal recommends filesystem snapshots and a subsequent sandbox for work that must continue beyond that limit. A bounded execution job and a persistent agent identity need different lifecycle handling.

## Related reading

- [Shared volume sandboxes](/blog/shared-volume-agent-sandboxes): compare file visibility and follow a production handoff between sandboxes.
- [What a stopped sandbox keeps](/blog/stop-keeps-memory): follow a running process through stop and start.
- [Cloudflare Sandbox alternatives](/blog/cloudflare-sandbox-alternatives): compare idle lifecycle behavior for agent workloads.
- [Runloop alternatives](/blog/runloop-alternatives): compare memory-preserving pauses and follow a production heap-restore test.
