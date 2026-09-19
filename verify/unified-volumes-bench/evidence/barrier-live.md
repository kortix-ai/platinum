# Durability barrier — executed against the live two-host rig

Run 2026-09-19. Volume `vol_01M2VQW72CYQ6HN0F97CM72QS0` (shared, cross-host), with
**three live RW attachments across both compute hosts** at the moment the barrier
was taken.

## What a receipt actually says

```
state              settled
generation         1
attachments        3  (two on em-trusting-jang, one on allen-metal)
covers.writes      closed-or-fsynced-before-accepted-at
covers.excludes    bytes a sandbox has written but not yet closed or fsynced
                   any write closed after accepted_at, including writes by other
                   attachments that continued throughout
durability         durable: on-close | buffered: not-observable | replicated: unavailable
not_implied        a checkpoint or restore point receipt is not a capture of every write
                   no atomic multi-file snapshot is taken or implied
                   a database data directory on a shared volume is not made crash-safe
verified_by        control-plane attestation over machine-reported state;
                   no file contents were read back
```

`GET /v1/volumes/:id/sync` then reported `state: verified`, `last_settled_barrier.current: true`,
`replicated: "unavailable"`, `atomic_multi_file_snapshot: false`.

## Verified live

| Case | Expected | Observed | Verdict |
|---|---|---|---|
| Barrier on a shared volume with 3 live RW attachments | settles, freezes the attachment set | `settled`, 3 attachments recorded | PASS |
| Replay of the same Idempotency-Key | same receipt, never a second | `200` with the identical `barrier_id` | PASS |
| Barrier on a **local** volume | refused with a code, not a receipt that attests nothing | `volume_barrier_unsupported` + `class: single-machine-disk`, `scope: single-machine` | PASS |
| `GET /sync` without a current-generation receipt | never reports verified | `verified` only after a settled current-generation receipt | PASS |

## What this barrier deliberately does NOT do

It performs **no host round trip and reads no bytes back.** It attests over
machine-reported state: host heartbeat freshness plus the host's advertised
storage-binding fingerprint against the control plane's ready fingerprint. The
receipt states this in `covers.verified_by` rather than leaving it to
documentation.

That is a weaker guarantee than per-write evidence, and it is reported as such.
A stronger check would require a new host-agent operation — and this rig is the
proof of why that matters: it advertises `juicefs_snapshot_v=0` and
`juicefs_git_v=0`, so such an operation would be **unavailable here**, and an
unavailable check that returns success is precisely the failure this feature
exists to prevent.

Failure direction is deliberate: timeout, unreachable host, binding mismatch, or
recovery in flight all settle to `uncertain` — never `failed`, and never
`settled`. Only positive evidence (`volume_deleted`, `generation_advanced`)
produces `failed`.

## Still NOT verified end to end
That a write closed *after* `accepted_at` is excluded is proven structurally
(frozen attachment set, monotonic `accepted_at`, receipt immutability under later
activity) — not yet by timed real I/O on the rig.
