# Observability rollout

How to turn on error tracking, uptime, and domain alerts across the control
plane and the host fleet — and how to verify each one is actually reporting.
Everything ships **dark**: no env set → no-op, so this is opt-in per surface.

## What's in the stack

| Layer | Catches | Runs on | Sends to |
|---|---|---|---|
| **Error tracking** | panics + hand-picked error paths, tagged by service/host/region | CP, edge, every host-agent | Sentry-compatible DSN (Better Stack) |
| **Domain alert-cron** | stuck spawns, silent hosts, queue backlog, failed-command bursts, disk-full, and Postgres being unreachable (`db_unreachable`, critical) | CP (systemd timer, every 2 min) | `PT_ALERT_WEBHOOK_URL` (Slack / Better Stack) |
| **Crash-loop alert** | host-agent unit entering `failed` (crash-looped past the restart limit) | every host (systemd `OnFailure=`) | Better Stack via `PT_SENTRY_DSN`, plus `PT_ONFAILURE_URL` if set |
| **Alert-cron failure alert** | the alert-cron run itself entering `failed` (bad `DATABASE_URL`, missing bun, timeout) | CP (systemd `OnFailure=`) | Better Stack via `PT_SENTRY_DSN`, plus `PT_ONFAILURE_URL` if set |
| **Uptime canary** *(optional)* | "polls are flowing" — coarse fleet-liveness ping | every host-agent, throttled | `PT_HEARTBEAT_URL` (Better Stack heartbeat) |

Per-host *down* detection does **not** need a per-host monitor — the alert-cron
`host_silent` check reads `hosts.last_heartbeat` (updated by each poll) and fires
when a `ready` host goes quiet. It scales with the fleet for free. `PT_HEARTBEAT_URL`
is only a coarse "at least one host is polling" canary; skip it if you rely on
`host_silent` (which you should).

## Environment variables

Error tracking (CP `/etc/platinum.env`; hosts `/etc/platinum/host.env`):

| Var | Default | Notes |
|---|---|---|
| `PT_SENTRY_DSN` | *(unset → off)* | one DSN, shared; events are split by a `service` tag |
| `PT_SENTRY_ENV` | `dev` | `production` / `staging` / `smoke` |
| `PT_SENTRY_DEBUG` | `0` | `1` logs every envelope + ingest response — use to prove delivery, then unset |

Host-only (`/etc/platinum/host.env`):

| Var | Default | Notes |
|---|---|---|
| `PT_HEARTBEAT_URL` | *(unset → off)* | Better Stack heartbeat URL; coarse fleet canary |
| `PT_HEARTBEAT_INTERVAL_S` | `30` | throttle; the agent pings at most this often |
| `PT_ONFAILURE_URL` | *(unset → off)* | Optional extra Slack/webhook for host-agent crash-loop. Better Stack gets it through `PT_SENTRY_DSN` either way |

Alert-cron (CP `/etc/platinum/alert.env`, `0600`):

| Var | Default | |
|---|---|---|
| `PT_ALERT_WEBHOOK_URL` | *(unset → dry-run, prints only)* | Slack incoming webhook or Better Stack |
| `PT_ALERT_STUCK_PROVISIONING_MIN` | `3` | spawn stuck in `provisioning` this long → critical |
| `PT_ALERT_HOST_SILENT_MIN` | `3` | `ready` host with no heartbeat this long → critical |
| `PT_ALERT_QUEUE_BACKLOG_MIN` | `2` | pending command unpicked this long → warning |
| `PT_ALERT_FAILED_WINDOW_MIN` / `PT_ALERT_FAILED_COUNT` | `5` / `5` | ≥N failed commands in the window → warning |
| `PT_ALERT_DISK_FULL_PCT` | `90` | `ready` host at ≥N% disk allocation → warning |
| `PT_ONFAILURE_URL` | lane profile (`/etc/platinum.env`); `alert.env` may override | Optional extra Slack/webhook for the alert-cron or cas-gc unit entering `failed`; Better Stack gets it through `PT_SENTRY_DSN` either way. Never leave an empty line in `alert.env`: it loads later and blanks the profile's value |
| `PT_ALERT_CHECK_BUDGET_MS` | `40000` | every check must answer within this share of `TimeoutStartSec=60`; a check still running is cancelled |
| `PT_ALERT_CHECK_CONCURRENCY` | `4` | checks run this many at a time, one connection each, so a slow check delays only itself (#3290) |
| `PT_ALERT_LAST_GOOD_MAX_AGE_MS` | `900000` | a check that did not answer keeps its last good value this long, so its alert neither vanishes nor pages again |
| `PT_ALERT_BLIND_RUNS` | `2` | runs in a row with a check that did not answer before `alert_checks_blind` (warning) fires |
| `PT_ALERT_SLOW_CHECK_EVERY_SEC` | `300` | the 3 slow billing checks (`SLOW_CHECKS`) are sent when their last good value is this old: every 3rd run, ~6 min. Between, the last good value is used. `0` sends them every run |

### "Nothing is wrong" vs "nothing was measured"

Every alert-cron check is a Postgres query, so a DB outage used to produce
all-zero metrics, zero breaches and no webhook: identical to a healthy fleet.
The cron now probes the DB with `select 1` first (3 attempts, 2s apart, so a
routine restart or failover does not page), re-probes when any check rejects,
and forces a critical `db_unreachable` POST when the DB is not answering.

That covers "box up, DB down". It cannot cover "box down" or "the timer is
masked/stopped", because then the cron never runs at all. For that, point an
external monitor (Better Stack) at `https://api.<domain>/health` on a short
interval and page on non-200 or timeout. The two are complementary, not
redundant. Do not point the monitor at `PT_HEALTH_PORT`: that endpoint binds
`127.0.0.1` and is externally unreachable by design.

### "Measured" vs "measured in time" (#3290)

The checks share one 40 s budget. They used to run one at a time on one
connection, so one slow query delayed every check after it, and the deadline
cancelled the tail of the list: on prod 2026-11-12, 1 run in 10 lost up to 38 of
68 checks. A cancelled check read 0, so its alert vanished for a run and paged
again on the next. Nothing said the checks were blind.

Now:
- checks run `PT_ALERT_CHECK_CONCURRENCY` at a time;
- a check that did not answer keeps its last good value for up to 15 min;
- after 2 runs in a row with a check that did not answer, `alert_checks_blind`
  (warning) names those checks and the run's slowest ones.

Every run logs `[alert-cron] checks took N s of 40 s, 4 at a time, K slow check(s) reused; slowest: …`.
A check that is slow every run needs its query fixed (`EXPLAIN ANALYZE` it on that
database), not a bigger budget.

Three checks are slow for a structural reason, so they are measured every
`PT_ALERT_SLOW_CHECK_EVERY_SEC` (300 s, every 3rd run) and reused in between:
- `billingUnsettledStorageSec`: the storage arm of `billingUnsettledSec`. It
  joins every open watermark one at a time: 71,744 of them on prod 2026-11-12
  (70,589 archived boxes), 15,129 pages from disk, 7.8 s.
- `billingSampleCeilingPct`: 2–11 s.
- `segmentInvariantBreaches`: 3–10 s.

Together that was 10–25 s of disk reads every 2 min on the region's database,
the database whose stall broke preview routing in #3249. `billingUnsettledSec`
stays the alert's input: it is the max of `billingUnsettledComputeSec` (every
run, about 20 ms) and `billingUnsettledStorageSec`. A reused value adds at most
~6 min to an alert that warns at 15 min.

A covering index was not added: `billed_through` in an index makes every
settlement `UPDATE` of `sandbox_billing_watermark` non-HOT, on the busiest table
in the database (see `apps/api/migrations/2026-09-09-watermark-hot-updates.sql`).

A reused value keeps the time it was measured. Each reuse is logged:
`[alert-cron] slow checks not sent, measured every 300 s: billingUnsettledStorageSec=104 (121 s old), …`.

The load lane proves it on every release: giga `ops.alert_cron_reuses_slow_checks`
(`verify/giga/checks_alert_cron.py`) runs the CP's deployed `alert-cron.ts` twice
in a row, with the webhook, Sentry and inference probes off. It fails when any
check does not answer on the release's schema (`failed` > 0), when run 2 sends a
slow check again, or when a reused value changes its measured time. It restores
the CP's `alert.*` rows in `region_state` afterwards, and it never runs against
a `platinum.dev` CP.

## Multi-host: it auto-provisions

Set `PT_SENTRY_DSN` (and optionally `PT_HEARTBEAT_URL` / `PT_ONFAILURE_URL`)
**once, in the CP's env**. Those values are already in the CP process env, and
the provisioner (`apps/api/src/api/providers.ts` → `providers/{scaleway,aws}.sh`)
base64-forwards them over ssh; `host-install.sh` decodes them into the new host's
`/etc/platinum/host.env`. So **every host provisioned after you set the DSN
inherits it** — no per-host step. Values are base64'd end-to-end specifically so
a stray quote/newline can't inject an extra env line or shell metacharacter.

Hosts that predate the DSN don't get it retroactively — add the three lines to
their `/etc/platinum/host.env` and `systemctl restart platinum-host-agent`, or
just let them cycle.

## Slack (Path A — Better Stack native)

1. **Error issues + incidents** → Better Stack's built-in Slack integration
   (Integrations → Slack). No code; Better Stack posts new issues/incidents to
   your channel.
2. **Domain alerts + crash-loop** → point `PT_ALERT_WEBHOOK_URL` and
   `PT_ONFAILURE_URL` at a Slack **incoming webhook** directly. Both payloads
   carry a top-level `text` field, so Slack renders them as-is; the extra
   structured fields are ignored by Slack and consumed by Better Stack.

## Verify each surface

**Error tracking (host-agent) — the definitive check.** A gated live test fires
realistic errors + a guarded panic through the real capture/guard/filter code:

```bash
GOOS=linux GOARCH=amd64 go test -c -o /tmp/ha.test ./cmd/host-agent/   # build once
scp /tmp/ha.test <host>:/tmp/ && ssh <host> \
  "PT_LIVE_SENTRY=1 PT_SENTRY_DEBUG=1 PT_SENTRY_DSN=<dsn> PT_SENTRY_ENV=smoke \
   PT_SMOKE_HOST_ID=<host_id> PT_SMOKE_REGION=<region> \
   /tmp/ha.test -test.run TestLiveSentrySmoke -test.v"
```

Expect `Sending error event [id] to …project: N` per error, exactly one
`Event dropped due to BeforeSend callback.` (the noise filter working), a fatal
event for the panic, and `Buffer flushed successfully.` Then check the dashboard
for `release=host-agent@smoke-*`, `env=smoke`. Remove `/tmp/ha.test` after.

**CP / edge error tracking.** With `PT_SENTRY_DSN` set, an unhandled error is
reported automatically; `PT_SENTRY_DEBUG=1` in the unit env shows the send.

**Alert-cron (dry-run, no webhook needed).** On the CP host:

```bash
cd /opt/platinum/apps/api && DATABASE_URL=<url> bun scripts/alert-cron.ts
```

Prints `metrics={…} alerts=N`; with `PT_ALERT_WEBHOOK_URL` unset it shows the
payload instead of posting. `systemctl start platinum-alert-cron.service` runs
the real timer path once.

**Crash-loop alert.** `sudo systemctl start platinum-host-agent-alert.service`
raises a test event in Better Stack and posts to `PT_ONFAILURE_URL` if set. A failed
POST only shows as a `curl:` line in that unit's journal, so read it after the test.
Confirm the unit parsed correctly
with `systemctl show -p ExecStart --value platinum-host-agent-alert.service` — it
must call the helper script, **not** an inline `-d "{…}"`. (systemd C-unescapes
`\"`→`"` in `ExecStart` before `/bin/sh`, which mangles inline JSON into an
invalid body; the POST lives in `infra/scripts/onfailure-alert.sh` for exactly
this reason.)

**Uptime canary.** After a restart, `journalctl -u platinum-host-agent` shows
`[heartbeat] uptime heartbeat enabled (every ~Ns)` and the Better Stack heartbeat
monitor goes green within one interval.

## Rollback

Every layer is env-gated: unset the relevant var and restart the unit
(`platinum-control-plane@`, `platinum-host-agent`, or `platinum-alert-cron.timer`)
to silence it. No schema or code rollback needed — the instrumentation is additive
and the capture paths are no-ops when the DSN/URL is absent.
