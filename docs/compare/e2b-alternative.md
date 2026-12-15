---
title: "E2B alternatives for persistent agent sandboxes"
sidebarTitle: vs E2B
description: "Compare E2B alternatives by persistent workspace state, SDK migration, and stopped costs: Platinum, Modal, and Fly.io Sprites."
---

Platinum (platinum.dev), Modal, and Fly.io Sprites are E2B alternatives for running AI agent code. Choose Platinum for shared files across persistent microVMs, Modal for existing Modal workloads, or Sprites for a persistent filesystem with automatic idle pauses.

Stay on E2B for forks that copy loaded variables and running processes. Choose by the state your agent needs between turns, not by the word “persistent” alone.

## Budget for running and stopped workspaces

Choose Platinum when several sandboxes need to work on the same live files. A 1-vCPU, 1-GiB sandbox costs **$0.0432 per running hour** in compute, billed per second. Its 10-GB disk costs **$0.00072 per hour while stopped**, with no vCPU or RAM charge, or **$0.00036 per hour once archived**, normally after 7 days. Retained snapshots and volumes bill separately. See [billing rates](/docs/billing#what-is-billed) and [cleanup timers](/docs/sandboxes-auto-stop).

| Cost for this configuration | Platinum | E2B Hobby or Pro |
|---|---|---|
| 1 vCPU + 1 GiB RAM, one running hour | $0.0432 in compute | $0.0666 in compute: ($0.000014 + $0.0000045) × 3,600 ([pricing](https://e2b.dev/pricing), checked December 2026) |
| Sandbox disk | $0.000072 per provisioned GB-hour; a 10-GB disk adds $0.00072/hour | Default free disk: 10 GiB on Hobby; 20 GiB on Pro. Higher free-disk limits are documented ([billing](https://docs.e2b.dev/billing.md), checked December 2026) |
| Paused compute | No vCPU or RAM charge; disk still bills | No vCPU or RAM charge ([billing explanation](https://docs.e2b.dev/faq/calculate-sandbox-price.md), checked December 2026) |
| Starting credit | Add prepaid credits before creating a sandbox | Hobby includes $100 one-time usage credit ([pricing](https://e2b.dev/pricing), checked December 2026) |
| Plan charge | Prepaid metered usage; add credits before creating a sandbox ([billing](/docs/billing#add-credits)) | Hobby has no monthly plan fee; Pro adds $150/month before usage ([pricing](https://e2b.dev/pricing), checked December 2026) |

On Platinum, waiting for a model still bills compute if the sandbox stays running. Egress is another meter: include it in the workload's [total](/docs/billing#what-is-billed).

![Running bills vCPU, RAM and disk; stopped and archived bill disk at different rates; snapshots and volumes bill separately](/docs-media/e2b-alternative/billing-states.svg)

A stopped workspace can retain processes without paying for running compute. Check [`memory_saved` and `restore`](/docs/sandboxes-lifecycle#check-what-a-stop-kept): if memory could not be saved, the next start cold-boots from disk. Set [cleanup timers](/docs/sandboxes-auto-stop) deliberately rather than treating stopped storage as free or permanent.

## Keep your E2B code

Supported E2B SDK calls can use Platinum without code changes: set `E2B_API_KEY` to a Platinum API key and `E2B_DOMAIN` to `e2b.sbx.platinum.dev`. Check the [compatibility matrix](/docs/sdk/e2b#compatibility-matrix) first: timeout mapping, foreground execution, command reconnects, and stdin have behavior differences. Directory watching is unsupported.

## Compare the execution and state model

| Requirement | Platinum | E2B | Modal Sandboxes |
|---|---|---|---|
| Isolate agent code | An isolated [microVM](/docs/sandboxes) per sandbox | A Linux VM per sandbox ([docs](https://e2b.dev/docs), checked December 2026) | gVisor or VM runtime, subject to workload requirements; GPU Sandboxes require gVisor ([runtime guide](https://modal.com/docs/guide/runtime-and-platform), checked December 2026) |
| Keep a workspace between turns | Persistent by default; stop/start returns to the same sandbox, subject to [retention timers](/docs/sandboxes-auto-stop) | Pause saves filesystem and memory by default; filesystem-only pause is available, and a pause can be refused. Paused retention is optional ([persistence](https://docs.e2b.dev/sandbox/persistence.md), checked December 2026) | Standard sandbox timeout: 5 minutes by default, up to 24 hours. Private-alpha Persistent Sandboxes keep identity and files across sessions ([timeouts](https://modal.com/docs/guide/sandbox), [persistence](https://modal.com/docs/guide/sandbox-persistence), checked December 2026) |
| Share durable files | [Volumes](/docs/volumes) mount into many sandboxes. Request a Drive for one live file system, or a Disk for private copies that share changes as commits | E2B Volumes outlive sandboxes; E2B lists them as private beta ([docs](https://docs.e2b.dev/volumes.md), checked December 2026) | Sandboxes accept the named Images and Volumes used by Modal Functions ([docs](https://modal.com/docs/guide/sandbox), checked December 2026) |
| Keep interpreter variables | A named [code context](/docs/exec#keep-state-between-calls) keeps Python variables between `runCode` calls and returns rich results such as `image/png` | Code Interpreter keeps variables between calls and returns rich results such as charts ([docs](https://e2b.dev/docs), checked December 2026) | Interpreter-variable persistence is not established by the cited [Sandboxes guide](https://modal.com/docs/guide/sandbox) (checked December 2026) |

## Pick Platinum for persistent workspaces

Platinum is an E2B alternative when an agent needs its own persistent microVM and files shared across several sandboxes. A [volume](/docs/volumes) outlives the sandbox that used it. A Drive is one live file system that every mount reads and writes at once. Request `type: "sharedfs"` when that behavior is required: creation without a type can fall back to a Disk where Drives are unavailable. A Disk gives each mount a private copy: commit to publish changes, and pull to receive other mounts' commits.

Separate returning to the same agent from branching its workspace:

| Operation | Platinum behavior |
|---|---|
| Stop, then start | Keeps memory where supported. Inspect `memory_saved` and `restore` to distinguish memory restoration from a disk-only start. |
| Clone | Creates a new sandbox from an existing disk snapshot. |
| Fork | Takes a disk snapshot and clones it in one call. The parent keeps running. |
| Clone or fork with volumes mounted | Fails with `volume_busy`; detach volumes first, then attach them to the child. |

A Platinum fork cold-boots from disk. It does not copy running processes or memory. See [snapshots](/docs/snapshots) and [what a stop saved](/docs/sandboxes-lifecycle#check-what-a-stop-kept). Do not treat a disk fork as a copy of an in-memory interpreter session.

## Plan the E2B migration

Keep the compatibility route separate from a native-SDK migration. E2B template builds, snapshots, volumes and directory watching are unsupported through the compatibility layer ([matrix](/docs/sdk/e2b#compatibility-matrix)). To move to Platinum's own SDK, use the [E2B migration guide](/docs/migrate-from-e2b) to map calls and behavior before changing a production agent. Test reconnects, process output, and file handoffs with a representative agent session before switching providers.

| Existing assumption | Change for Platinum |
|---|---|
| Connecting resumes the workspace | `connect()` returns a handle. Call `start()` or `resume()` explicitly. |
| Code calls share Python variables | Pass a `context` name to `runCode()` (`run_code()` in Python). Without one, each call starts fresh. See [code interpreter](/docs/exec#keep-state-between-calls). |
| Command callbacks stream output | Use [managed processes](/docs/processes) for streaming instead of buffered `exec`. |
| E2B forks inherit volume mounts ([fork docs](https://docs.e2b.dev/sandbox/fork.md), checked December 2026) | Detach volumes before a Platinum disk fork, then mount the intended volume on the child. Volume data is separate from the sandbox disk snapshot. |

## When to pick E2B

Keep E2B when preserving your existing Code Interpreter behavior matters more than changing the workspace model. Its [Code Interpreter SDK](https://e2b.dev/docs) keeps variables between calls and returns rich results such as charts (checked December 2026). Platinum's named [code context](/docs/exec#keep-state-between-calls) keeps Python variables too, so compare the result types your agent reads before you switch.

Keep E2B when you need to branch loaded variables and running processes. Its [fork operation](https://docs.e2b.dev/sandbox/fork.md) captures filesystem and memory, unlike Platinum’s disk-only fork (checked December 2026). The original pauses during capture and active connections drop, so reconnect clients afterward. This distinction matters for an agent comparing several continuations of an already-loaded interpreter session.

E2B also documents [pause with memory and filesystem preserved by default](https://docs.e2b.dev/sandbox/persistence.md) (checked December 2026). Do not switch solely to obtain persistence: compare the particular pause, fork, and shared-file semantics your agent needs.

## When to pick Modal

Pick Modal as an E2B alternative when reusing Modal Images and Volumes is the deciding requirement. Its [Sandboxes guide](https://modal.com/docs/guide/sandbox) shows those resources shared with Modal Functions and offers both runtimes, subject to [workload requirements](https://modal.com/docs/guide/runtime-and-platform) (checked December 2026).

Modal's standard sandbox has a [24-hour maximum timeout](https://modal.com/docs/guide/sandbox). Its private-alpha [Persistent Sandboxes](https://modal.com/docs/guide/sandbox-persistence) keep the same ID, filesystem and configuration across sessions. On resume, the original entrypoint starts over. Any other process, including commands started with `exec()`, must be restarted explicitly, and in-memory state is lost (checked December 2026). Modal separately offers alpha [memory snapshots](https://modal.com/docs/guide/sandbox-snapshots#memory-snapshots) through experimental SDK methods; Persistent Sandboxes do not support them (checked December 2026). Pick the persistence product before assuming that every resume restores live variables.

## When to pick Fly.io Sprites

Pick Sprites when a persistent Linux filesystem and automatic idle pauses fit your agent better than managing sandbox stop/start calls. Its [lifecycle guide](https://docs.fly.io/sprites/concepts/lifecycle.md) documents files that survive pauses and storage billed for bytes written rather than the full capacity (checked December 2026). Warm pauses preserve processes; cold pauses discard them. Sprites choose the transition automatically.

## Related reading

- [Shared volume sandboxes](/blog/shared-volume-agent-sandboxes): compare file visibility and follow a production handoff between sandboxes.
- [What a stopped sandbox keeps](/blog/stop-keeps-memory): follow a running process through stop and start.
- [Cloudflare Sandbox alternatives](/blog/cloudflare-sandbox-alternatives): compare idle lifecycle behavior for agent workloads.
- [Runloop alternatives](/blog/runloop-alternatives): compare memory-preserving pauses and follow a production heap-restore test.
