# Sandbox startup latency metrics

`/metrics` exports a durable Prometheus histogram:

```text
platinum_sandbox_startup_duration_seconds{operation,path,phase,outcome}
```

It covers lifecycle commands that terminate only after the guest is ready (or
has terminally failed):

| operation | path | source command |
| --- | --- | --- |
| `create` | `cold_boot` | `sandbox.create` |
| `create` | `warm_clone` | `sandbox.restore_clone` |
| `start` | `stateful` | `sandbox.start` admitted by `POST /start` |
| `resume` | `stateful` | `sandbox.start` admitted by `POST /resume` or a running-sandbox migration |

The three phase values answer different operational questions:

- `queue`: command enqueue to host pickup (control-plane delivery or host backlog)
- `host_to_ready`: host pickup to guest-ready completion (storage, VM, guest boot)
- `enqueue_to_ready`: complete command path from enqueue to ready

`outcome` is `success` or `failure`. Labels are deliberately bounded; sandbox,
host, organization, template, region, and error strings are not metric labels.

## p50 / p95 / p99

Use a range appropriate to the traffic volume. For example, successful cold
create host time over the last hour:

```promql
histogram_quantile(
  0.50,
  sum by (le) (
    increase(platinum_sandbox_startup_duration_seconds_bucket{
      operation="create",path="cold_boot",phase="host_to_ready",outcome="success"
    }[1h])
  )
)
```

Change `0.50` to `0.95` or `0.99` for p95/p99. Use
`phase="enqueue_to_ready"` for end-to-end latency, and group by `operation`,
`path`, or `outcome` when comparing cohorts.

## Correctness and rollout behavior

The database stores one non-cumulative bin per observation. `/metrics` renders
those bins as cumulative Prometheus buckets. Updates run in the same transaction
as the first-writer-wins `host_commands` finalization, so completion retries do
not double-count and control-plane restarts do not reset counters.

The histogram starts empty when its migration is applied; historical journal
and `host_commands` rows are not backfilled. During a rolling upgrade, an older
`sandbox.start` command without the API discriminator is classified as `start`,
so it remains in a visible denominator instead of being dropped.

This histogram measures command enqueue to ready. A multi-command relocation
may spend time transferring a snapshot before its final `sandbox.start` is
enqueued; trace that earlier migration separately when evaluating complete
cross-host resume latency.
