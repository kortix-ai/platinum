"""alert-cron on the target's own control plane (kortix-ai/platinum#3290).

alert-cron is the CP's 2 min systemd timer: it reads the region database and pages Better Stack.
No API serves it, so this check runs the CP's DEPLOYED apps/api/scripts/alert-cron.ts twice on the
CP itself (meta.cp_ssh, or locally on the bench CP), with every delivery path off: no webhook, no
Sentry DSN, no inference vendor probes. It asserts what an operator relies on:

- every check query answers on the deployed schema (failed=0 on both runs);
- the slow billing checks (SLOW) are sent on the first run and reused on the second, which comes
  well inside PT_ALERT_SLOW_CHECK_EVERY_SEC (300 s), and they keep the time they were measured;
- every other check is measured again on the second run.

The CP's alert.* rows in region_state are put back exactly as they were, whatever the outcome.
"""
from __future__ import annotations

import json
import re
import shlex
import subprocess

from core import Fail, Skip, check

# alert-cron.ts SLOW_CHECKS: the three checks that are sent every 300 s, not every run.
SLOW = ("billingUnsettledStorageSec", "billingSampleCeilingPct", "segmentInvariantBreaches")
# Measured on every run: the cheap arm of billingUnsettledSec and a plain host check.
EVERY_RUN = ("billingUnsettledComputeSec", "silentHosts")

_SCRIPT = r"""
set -u
if [ "$(id -u)" != 0 ]; then echo "NOCRON not root on the CP"; exit 0; fi
UNIT=__UNIT__
WD=$(systemctl show -p WorkingDirectory --value "$UNIT" 2>/dev/null)
BUN=$(systemctl show -p ExecStart --value "$UNIT" 2>/dev/null | sed -n 's/^{ path=\([^ ;]*\).*/\1/p')
ENVS=$(systemctl show -p EnvironmentFiles --value "$UNIT" 2>/dev/null | sed 's/ (ignore_errors=[a-z]*)$//')
if [ -z "$WD" ] || [ ! -f "$WD/scripts/alert-cron.ts" ] || [ ! -x "$BUN" ]; then
  echo "NOCRON unit=$UNIT wd=$WD bun=$BUN"; exit 0
fi
PSQL="runuser -u postgres -- psql -X -A -t -q -v ON_ERROR_STOP=1 -d platinum"
SNAP=$($PSQL -c "SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]') FROM region_state r WHERE key LIKE 'alert.%'") || { echo "NOSNAP"; exit 0; }
echo "== SNAP_N $(printf '%s' "$SNAP" | grep -o '"key"' | wc -l)"
RESTORED=0
restore() {
  [ "$RESTORED" = 1 ] && return; RESTORED=1
  $PSQL -v snap="$SNAP" <<'SQL'
BEGIN;
DELETE FROM region_state WHERE key LIKE 'alert.%';
INSERT INTO region_state SELECT * FROM jsonb_populate_recordset(NULL::region_state, :'snap'::jsonb);
COMMIT;
SQL
  echo "== RESTORED_N $($PSQL -c "SELECT count(*) FROM region_state WHERE key LIKE 'alert.%'")"
}
trap restore EXIT
EP=""; for f in $ENVS; do EP="$EP -p EnvironmentFile=$f"; done
cron() {
  systemd-run --quiet --wait --pipe --collect -p WorkingDirectory="$WD" $EP \
    /usr/bin/env -u PT_ALERT_WEBHOOK_URL -u PT_SENTRY_DSN -u PT_ALERT_INFERENCE_FORCE \
      PT_SENTRY_ENV=giga-check PT_ALERT_SLOW_CHECK_EVERY_SEC=300 "$BUN" scripts/alert-cron.ts 2>&1 \
    | grep -aE '^\[alert-cron\] (checks took|slow checks not sent|metrics=|fatal)' \
    | sed -E 's/^\[alert-cron\] metrics=.* (failed=[0-9]+\/[0-9]+)$/[alert-cron] \1/' | cut -c1-600
}
lastgood() { $PSQL -c "SELECT value FROM region_state WHERE key = 'alert.last_good_metrics'"; }
$PSQL -c "DELETE FROM region_state WHERE key = 'alert.last_good_metrics'"
echo "== RUN1"; cron
echo "== LG1 $(lastgood)"
echo "== RUN2"; cron
echo "== LG2 $(lastgood)"
restore
exit 0
"""


def _cp_shell(ctx, script, timeout=300):
    """Run a bash script as root on the target's CP: here when the runner sits on it (bench), else over
    meta.cp_ssh (the load lane). (returncode, stdout, stderr); raises Skip when neither applies."""
    from checks_load_cp import local_cp
    if local_cp(ctx):
        argv = ["bash", "-c", script]
    else:
        cs = ctx.t.meta.get("cp_ssh")
        if not isinstance(cs, dict) or not cs.get("host"):
            raise Skip(f"no shell on {ctx.t.name}'s control plane (meta.cp_ssh)")
        argv = ["ssh", "-i", cs.get("key", ""), "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes",
                "-o", "ConnectTimeout=10", cs["host"], "bash -c " + shlex.quote(script)]
    r = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
    return r.returncode, r.stdout, r.stderr


def _blocks(out):
    """'== NAME rest' markers split the script's output: {NAME: [rest, line, line, ...]}."""
    blocks, cur = {}, None
    for line in out.splitlines():
        m = re.match(r"^== (\w+) ?(.*)$", line)
        if m:
            cur = m.group(1)
            blocks[cur] = [m.group(2)]
        elif cur:
            blocks[cur].append(line)
    return blocks


def _run_summary(lines, which):
    """(checks_s, total, failed, reused or None, reused_line) from one alert-cron run's journal lines.
    reused is None when the 'checks took' line has no 'slow check(s) reused': code that sends every check."""
    text = "\n".join(lines)
    if "[alert-cron] fatal" in text:
        raise Fail(f"{which}: alert-cron died: {text[-300:]!r}")
    took = re.search(r"checks took ([\d.]+) s of [\d.]+ s, \d+ at a time(?:, (\d+) slow check\(s\) reused)?", text)
    fails = re.search(r"failed=(\d+)/(\d+)", text)
    if not took or not fails:
        raise Fail(f"{which}: alert-cron printed no 'checks took' / 'failed=' line: {text[-300:]!r}")
    reused = None if took.group(2) is None else int(took.group(2))
    reused_line = next((l for l in lines if "slow checks not sent" in l), "")
    return float(took.group(1)), int(fails.group(2)), int(fails.group(1)), reused, reused_line


def _last_good(blocks, name):
    raw = (blocks.get(name) or [""])[0].strip()
    try:
        v = json.loads(raw)
    except ValueError:
        raise Fail(f"{name}: alert.last_good_metrics is not JSON after the run: {raw[:200]!r}")
    if not isinstance(v, dict):
        raise Fail(f"{name}: alert.last_good_metrics is {type(v).__name__}, wanted an object")
    return v


@check("ops.alert_cron_reuses_slow_checks", "ops", cost="heavy")
def alert_cron_reuses_slow_checks(ctx):
    """The CP's deployed alert-cron, run twice in a row with delivery off: every check answers on both
    runs; the second run reuses the slow billing checks (keeping their measured time) and measures the
    others again. The CP's alert.* region_state rows are restored afterwards."""
    if (ctx.t.api.split("//", 1)[-1].split("/", 1)[0].split(":", 1)[0]).endswith("platinum.dev"):
        raise Skip("never on a platinum.dev control plane: it writes alert state on the CP")
    unit = ctx.t.meta.get("cp_unit") or "platinum-bench-cp"
    code, out, err = _cp_shell(ctx, _SCRIPT.replace("__UNIT__", shlex.quote(unit)))
    if code != 0:
        raise Fail(f"the CP shell exited {code}: {(err or out)[-300:]!r}")
    if out.startswith("NOCRON"):
        raise Skip(f"no deployed alert-cron on this CP: {out.strip()[:200]}")
    if out.startswith("NOSNAP"):
        raise Fail("could not read the CP's alert.* region_state rows before the run")
    b = _blocks(out)
    if "RESTORED_N" not in b or b["RESTORED_N"][0].strip() != b.get("SNAP_N", ["?"])[0].strip():
        raise Fail(f"the CP's alert.* rows were not restored: {b.get('SNAP_N')} before, {b.get('RESTORED_N')} after")
    s1, total, f1, r1, _ = _run_summary(b.get("RUN1", [""])[1:], "run 1")
    s2, total2, f2, r2, line2 = _run_summary(b.get("RUN2", [""])[1:], "run 2")
    ctx.metric("checks_total", total)
    ctx.metric("run1_checks_s", s1)
    ctx.metric("run2_checks_s", s2)
    ctx.metric("run1_failed", f1)
    ctx.metric("run2_failed", f2)
    for which, f, t in (("run 1", f1, total), ("run 2", f2, total2)):
        if f:
            raise Fail(f"{which}: {f}/{t} alert-cron checks did not answer on this CP's schema")
    if r1 is None or r2 is None:
        raise Fail(f"the deployed alert-cron sends every check on every run: {total} checks, all answered "
                   f"on both runs, and run 2's 'checks took' line has no 'slow check(s) reused'")
    ctx.metric("run2_slow_reused", r2)
    if r1 != 0:
        raise Fail(f"run 1 reused {r1} slow check(s) with no last good value: it must send them all")
    if r2 != len(SLOW) or any(k not in line2 for k in SLOW):
        raise Fail(f"run 2 reused {r2} slow check(s), wanted {len(SLOW)} ({', '.join(SLOW)}): {line2!r}")
    lg1, lg2 = _last_good(b, "LG1"), _last_good(b, "LG2")
    for k in SLOW + EVERY_RUN:
        if not isinstance(lg1.get(k), dict) or not isinstance(lg2.get(k), dict):
            raise Fail(f"alert.last_good_metrics has no {k} after both runs")
    for k in SLOW:
        if lg2[k].get("at") != lg1[k].get("at"):
            raise Fail(f"run 2 reused {k} but moved its measured time: {lg1[k]} -> {lg2[k]}")
    for k in EVERY_RUN:
        if not (isinstance(lg2[k].get("at"), (int, float)) and lg2[k]["at"] > lg1[k].get("at", 0)):
            raise Fail(f"run 2 did not measure {k} again: {lg1[k]} -> {lg2[k]}")


# A cron has no public RPC. Drive its deployed DB adapter on a dedicated lane,
# in a rolled-back transaction, with every delivery path replaced by a sink.
def _systemd_literal(arg):
    """systemd-run expands ${VAR} and $VAR in its command's arguments (unset ones become empty strings), so a script
    passed as an argument keeps its own `$` only as `$$`. The 2026-12-14 gate on c4024c904 ran this probe with every
    template literal (${flag}, ${sandboxId}, ${sql.json(value)}) emptied and failed it (exit 1); the lane journal said
    'Referenced but unset environment variable evaluates to an empty string: flag, sandboxId'."""
    return arg.replace("$", "$$")


_GUEST_EVIDENCE_TS = r"""
import postgres from 'postgres';
import { run, readConfig } from './scripts/alert-cron';
import { makeOrg, makeHost, makeTemplate, makeSandbox } from './src/test/factories';
const pg = postgres(process.env.DATABASE_URL!, { max: 1 });
const rollback = new Error('giga-guest-evidence-rollback');
try {
  await pg.begin(async (tx) => {
    const sql = tx as any;
    const orgId = await makeOrg(sql), hostId = await makeHost(sql), templateId = await makeTemplate(sql);
    const sandboxId = await makeSandbox(sql, { orgId, hostId, templateId }, { state: 'running' });
    await sql`UPDATE sandboxes SET started_at = now() - interval '1 hour',
      metadata = ${sql.json({ agent: { ready: false, misses: 1000000, at: new Date().toISOString(), unreadySince: 'do-not-export' }, private: 'do-not-export' })}
      WHERE id = ${sandboxId}`;
    const flag = 'flags.guest_unreachable_evidence';
    const delivered: any[] = [];
    const one = async (value: boolean) => {
      await sql`INSERT INTO app_config (key, value) VALUES (${flag}, ${sql.json(value)})
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
      await sql`DELETE FROM region_state WHERE key = 'alert.last_delivered'`;
      await run(sql, readConfig({ PT_ENV: 'production' }), { post: async () => {}, raise: async (a) => { delivered.push(...a); return true; } });
      const a = delivered.find((a) => a.key === 'guest_unreachable'); delivered.length = 0;
      if (!a) throw new Error('no guest alert');
      return a;
    };
    const off = await one(false), on = await one(true);
    if (off.evidence !== undefined || !on.evidence?.length || on.evidence.length > 3)
      throw new Error('evidence off/on or bound failed');
    if (!on.evidence.some((e: any) => e.sandboxId === sandboxId && e.hostId === hostId && e.misses === 1000000))
      throw new Error('synthetic guest missing');
    if (JSON.stringify(on.evidence).includes('do-not-export') || on.message !== off.message || on.count !== off.count)
      throw new Error('privacy or paging changed');
    console.log('GUEST_EVIDENCE_PASS');
    throw rollback;
  });
} catch (e) { if (e !== rollback) throw e; }
finally { await pg.end(); }
"""


@check("ops.guest_unreachable_evidence", "ops", kind="correctness", cost="heavy")
def guest_unreachable_evidence(ctx):
    """The deployed cron's opt-in evidence survives its real DB and delivery adapters; all fixture/state writes roll back."""
    from urllib.parse import urlparse
    if (urlparse(ctx.t.api).hostname or "").endswith("platinum.dev") or not ctx.t.meta.get("lane"):
        raise Skip("synthetic cron fixtures only on a dedicated lane, never a platinum.dev control plane")
    code, _, _ = ctx.req("GET", "/health")
    if code != 200:
        raise Fail(f"lane health -> {code}")
    unit = shlex.quote(ctx.t.meta.get("cp_unit") or "platinum-lane-cp")
    script = r"""
set -eu
UNIT=__UNIT__
WD=$(systemctl show -p WorkingDirectory --value "$UNIT")
BUN=$(systemctl show -p ExecStart --value "$UNIT" | sed -n 's/^{ path=\([^ ;]*\).*/\1/p')
ENVS=$(systemctl show -p EnvironmentFiles --value "$UNIT" | sed 's/ (ignore_errors=[a-z]*)$//')
EP=""; for f in $ENVS; do EP="$EP -p EnvironmentFile=$f"; done
systemd-run --quiet --wait --pipe --collect -p WorkingDirectory="$WD" $EP \
  /usr/bin/env -u PT_ALERT_WEBHOOK_URL -u PT_SENTRY_DSN "$BUN" -e __TS__ 2>&1 \
  | grep -E '^GUEST_EVIDENCE_PASS$'
""".replace("__UNIT__", unit).replace("__TS__", shlex.quote(_systemd_literal(_GUEST_EVIDENCE_TS)))
    code, out, _ = _cp_shell(ctx, script)
    if code or out.strip() != "GUEST_EVIDENCE_PASS":
        raise Fail(f"deployed cron evidence probe failed (exit {code}); inspect the lane journal")
    ctx.metric("evidence_probe_pass", 1)


_DENIAL_EVIDENCE_TS = r"""
import postgres from 'postgres';
import { run, readConfig, type Alert } from './scripts/alert-cron';
const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const pg = postgres(url, { max: 1 });
const rollback = new Error('giga-denial-evidence-rollback');
try {
  await pg.begin(async (sql) => {
    await sql`INSERT INTO audit_events (id, action, status, metadata)
      VALUES (${crypto.randomUUID()}, 'sandbox.create.no_capacity', 'error',
        '{"resource":"ram","pool":"private-do-not-export","pool_fallback":"any","reason":"private-do-not-export"}'::jsonb)`;
    const delivered: Alert[] = [];
    const one = async (value: boolean) => {
      await sql`INSERT INTO app_config (key, value) VALUES ('flags.user_denied_evidence', ${sql.json(value)})
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
      await sql`DELETE FROM region_state WHERE key = 'alert.last_delivered'`;
      await run(sql, readConfig({}), { post: async () => {}, raise: async (a) => { delivered.push(...a); return true; } });
      const a = delivered.find((a) => a.key === 'user_denied'); delivered.length = 0;
      if (!a) throw new Error('no denial alert');
      return a;
    };
    const off = await one(false), on = await one(true);
    if (off.denialEvidence !== undefined || !on.denialEvidence?.length || on.denialEvidence.length > 5)
      throw new Error('denial evidence off/on or bound failed');
    if (JSON.stringify(on.denialEvidence).includes('private-do-not-export') || on.message !== off.message || on.count !== off.count)
      throw new Error('privacy or paging changed');
    console.log('DENIAL_EVIDENCE_PASS');
    throw rollback;
  });
} catch (e) { if (e !== rollback) throw e; }
finally { await pg.end(); }
"""


@check("ops.user_denied_evidence", "ops", kind="correctness", cost="heavy")
def user_denied_evidence(ctx):
    """The deployed cron's opt-in refusal context survives SQL and delivery; every write rolls back."""
    from urllib.parse import urlparse
    if (urlparse(ctx.t.api).hostname or "").endswith("platinum.dev") or not ctx.t.meta.get("lane"):
        raise Skip("synthetic cron fixtures only on a dedicated lane, never a platinum.dev control plane")
    code, _, _ = ctx.req("GET", "/health")
    if code != 200:
        raise Fail(f"lane health -> {code}")
    unit = shlex.quote(ctx.t.meta.get("cp_unit") or "platinum-lane-cp")
    script = r"""
set -eu
UNIT=__UNIT__
WD=$(systemctl show -p WorkingDirectory --value "$UNIT")
BUN=$(systemctl show -p ExecStart --value "$UNIT" | sed -n 's/^{ path=\([^ ;]*\).*/\1/p')
ENVS=$(systemctl show -p EnvironmentFiles --value "$UNIT" | sed 's/ (ignore_errors=[a-z]*)$//')
EP=""; for f in $ENVS; do EP="$EP -p EnvironmentFile=$f"; done
systemd-run --quiet --wait --pipe --collect -p WorkingDirectory="$WD" $EP \
  /usr/bin/env -u PT_ALERT_WEBHOOK_URL -u PT_SENTRY_DSN "$BUN" -e __TS__ 2>&1 \
  | grep -E '^DENIAL_EVIDENCE_PASS$'
""".replace("__UNIT__", unit).replace("__TS__", shlex.quote(_systemd_literal(_DENIAL_EVIDENCE_TS)))
    code, out, _ = _cp_shell(ctx, script)
    if code or out.strip() != "DENIAL_EVIDENCE_PASS":
        raise Fail(f"deployed cron denial evidence probe failed (exit {code}); inspect the lane journal")
    ctx.metric("denial_evidence_probe_pass", 1)


_DB_CAPACITY_TS = r"""
import postgres from 'postgres';
import { run, readConfig, type Alert } from './scripts/alert-cron';
import { dbCapacityCheck, sampleDb, type DbSample } from './src/dbCapacityAlert';
const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const pg = postgres(url, { max: 1 });
const rollback = new Error('giga-db-capacity-rollback');
try {
  await pg.begin(async (sql) => {
    // The deployed sampler on the lane's own database: the server's slots, and a count that includes this connection.
    const real = await sampleDb(sql as any, 2, 100);
    const s = real[real.length - 1]!;
    const usable = s.maxConn - s.reserved;
    if (!(s.maxConn > 0 && usable > 0 && s.used >= 1 && s.used <= s.maxConn && s.onCpu >= 0)) throw new Error('sampler read ' + JSON.stringify(real));
    // The whole run, with a sampler that reads 92% of those slots and 2 backends on CPU, after 14 min of the same.
    const full: DbSample[] = Array.from({ length: 5 }, () => ({ ...s, used: Math.ceil(usable * 0.92), onCpu: 2 }));
    const now = Date.now();
    const window: Array<[number, number, number]> = [14, 12, 10, 8, 6, 4, 2].map((m) => [now - m * 60_000, 10, 5]);
    await sql`DELETE FROM region_state WHERE key IN ('alert.last_delivered', 'alert.db_capacity')`;
    const delivered: Alert[] = [];
    await run(sql as any, readConfig({}), {
      post: async () => {}, raise: async (a) => { delivered.push(...a); return true; },
      dbCapacity: (q) => dbCapacityCheck(q, { label: 'lane', vcpus: { lane: 1 }, now: () => now, sample: async () => full,
        load: async () => ({ connSince: null, busy: window }) }),
    });
    const conn = delivered.find((a) => a.key === 'db_connections_high:lane');
    const busy = delivered.find((a) => a.key === 'db_busy:lane');
    if (!conn || conn.severity !== 'critical' || !conn.message.includes('FROM pg_stat_activity GROUP BY 1, 2')) throw new Error('connections alert ' + JSON.stringify(conn ?? delivered.map((a) => a.key)));
    if (!busy || busy.severity !== 'critical' || !busy.message.includes('200% of its 1 vCPU')) throw new Error('busy alert ' + JSON.stringify(busy ?? delivered.map((a) => a.key)));
    const [row] = await sql`SELECT value FROM region_state WHERE key = 'alert.db_capacity'`;
    if (!(row?.value?.lane?.busy?.length === 8 && row.value.lane.connSince === now)) throw new Error('state ' + JSON.stringify(row?.value));
    console.log(`DB_CAPACITY_PASS used=${s.used} usable=${usable}`);
    throw rollback;
  });
} catch (e) { if (e !== rollback) throw e; }
finally { await pg.end(); }
"""


@check("ops.db_capacity_alerts", "ops", kind="correctness", cost="heavy")
def db_capacity_alerts(ctx):
    """The deployed cron samples the lane database's connection slots, and a database at 92% of them with 2 backends
    on CPU for 14 min (a synthetic sampler) pages db_connections_high and db_busy through its real run() and state;
    every write rolls back."""
    from urllib.parse import urlparse
    if (urlparse(ctx.t.api).hostname or "").endswith("platinum.dev") or not ctx.t.meta.get("lane"):
        raise Skip("synthetic cron fixtures only on a dedicated lane, never a platinum.dev control plane")
    code, _, _ = ctx.req("GET", "/health")
    if code != 200:
        raise Fail(f"lane health -> {code}")
    unit = shlex.quote(ctx.t.meta.get("cp_unit") or "platinum-lane-cp")
    script = r"""
set -eu
UNIT=__UNIT__
WD=$(systemctl show -p WorkingDirectory --value "$UNIT")
BUN=$(systemctl show -p ExecStart --value "$UNIT" | sed -n 's/^{ path=\([^ ;]*\).*/\1/p')
ENVS=$(systemctl show -p EnvironmentFiles --value "$UNIT" | sed 's/ (ignore_errors=[a-z]*)$//')
EP=""; for f in $ENVS; do EP="$EP -p EnvironmentFile=$f"; done
OUT=$(systemd-run --quiet --wait --pipe --collect -p WorkingDirectory="$WD" $EP \
  /usr/bin/env -u PT_ALERT_WEBHOOK_URL -u PT_SENTRY_DSN "$BUN" -e __TS__ 2>&1) || true
printf '%s\n' "$OUT" | grep -E '^DB_CAPACITY_PASS ' || printf 'FAILED %s\n' "$(printf '%s' "$OUT" | tail -c 600)"
""".replace("__UNIT__", unit).replace("__TS__", shlex.quote(_systemd_literal(_DB_CAPACITY_TS)))
    code, out, _ = _cp_shell(ctx, script)
    m = re.match(r"^DB_CAPACITY_PASS used=(\d+) usable=(\d+)$", out.strip())
    if code or not m:
        raise Fail(f"deployed cron db capacity probe failed (exit {code}): {out.strip()[-300:]!r}; inspect the lane journal")
    ctx.metric("db_used_connections", int(m.group(1)))
    ctx.metric("db_usable_connections", int(m.group(2)))
