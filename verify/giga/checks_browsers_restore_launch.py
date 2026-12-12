"""A burst of browser restores hands each restore its Cloud Hypervisor without waiting on systemd (PT_RESTORE_PRELAUNCH).

A template restore started CH through `systemd-run --scope` at its spawn, and PID 1 answers every concurrent
systemd-run connection, so a burst of restores queued there: on Dev host 62.210.94.136 (2026-12-11) 50 scopes asked for
at once took 582 ms p50 / 628 ms p99 from systemd-run's start to its exec, 14 / 32 ms of it the launcher's own wait for
a CPU; on a prod us-east host in a 100-browser burst, CH was exec'd 879 ms (p99) after its scope started. With
PT_RESTORE_PRELAUNCH=1 in a host's host.env, a restore starts CH's launcher behind a gate as soon as its jail exists,
the agent admits the gate into its pt-vm-* scope over its own PID 1 connection while the rootfs is cloned, and the
spawn only releases it (hosts/host-agent chprelaunch.go).

N fresh browsers at once (console_events: no warm-pool bucket serves them, so each is a template restore). Every one
must answer running. With host access, each restore's `restoreClone TOTAL` line is read from its host's journal. On a
host whose agent runs with the flag in effect (PT_RESTORE_PRELAUNCH=1, and neither PT_CH_PRELAUNCH=0 nor
PT_CH_UID_PER_VM=1, which keep the classic launch), every restore must say scope=native or scope=systemd-run (its gate
was released, not a classic launch), and launch= (the spawn: what the release still waited for) must be at most
LAUNCH_P50_MAX_MS at p50 and LAUNCH_P95_MAX_MS at p95 (nearest rank: of 12, one outlier is the max, not the p95). A
classic launch is one systemd-run and its scope job, ~17 ms on an idle host, 37 ms p50 / 54 ms p95 in a 40-browser
burst on Dev. A host without the flag reports its classic launch= as the baseline.

The flag is a host.env knob read when the agent starts, so the check reads it and does not switch it: an agent restart
during the gate would fail the other checks' commands in flight.
"""
import re
import shlex
import threading

import gutil as g
from core import Fail, Skip, check
from checks_browsers import _create_running, browsers_on, failure_metric

N = 12
LAUNCH_P50_MAX_MS = 10
LAUNCH_P95_MAX_MS = 40
# "on" or "off": the flag in effect as the running agent read host.env, then the agent's restore TOTAL lines.
HOST_READ = ("pid=$(systemctl show -p MainPID --value platinum-host-agent); env=$(tr '\\0' '\\n' < /proc/$pid/environ); "
             "if echo \"$env\" | grep -qx 'PT_RESTORE_PRELAUNCH=1' && ! echo \"$env\" | grep -qx 'PT_CH_PRELAUNCH=0' "
             "&& ! echo \"$env\" | grep -qx 'PT_CH_UID_PER_VM=1'; then echo on; else echo off; fi; "
             "journalctl -u platinum-host-agent --since '-20min' --no-pager -o cat | grep -F 'restoreClone TOTAL=' || true")
SID = re.compile(r"(sbx_[0-9A-Za-z]+) restoreClone TOTAL=")
LAUNCH = re.compile(r" launch=(\d+)ms")
SCOPE = re.compile(r" scope=(\S+)")


def _pct(v, p):
    v = sorted(v)
    return v[min(len(v) - 1, int(round(p / 100 * (len(v) - 1))))]


def parse_host(out, sids):
    """(flag on?, {sid: (launch ms, scope)}) for the burst's restores in one host's HOST_READ output. A line from an
    agent older than the scope= field is a classic launch."""
    lines = (out or "").splitlines()
    if not lines or lines[0].strip() not in ("on", "off"):
        raise Fail(f"host read answered {(out or '')[:80]!r}: want on/off, then the TOTAL lines")
    found = {}
    for line in lines[1:]:
        m, launch = SID.search(line), LAUNCH.search(line)
        if not m or not launch or m.group(1) not in sids:
            continue
        scope = SCOPE.search(line)
        found[m.group(1)] = (int(launch.group(1)), scope.group(1) if scope else "classic")
    return lines[0].strip() == "on", found


def judge(per_host):
    """Metrics for {host: (flag on?, {sid: (launch, scope)})}, or Fail when a flagged host's restores were not
    released from their gate or still waited."""
    on = {s: v for flag, found in per_host.values() if flag for s, v in found.items()}
    off = {s: v for flag, found in per_host.values() if not flag for s, v in found.items()}
    out = {"restores": len(on) + len(off), "flag_on_restores": len(on), "flag_off_restores": len(off)}
    for name, group in (("on", on), ("off", off)):
        if group:
            ms = [v[0] for v in group.values()]
            out[f"launch_p50_ms_flag_{name}"], out[f"launch_p95_ms_flag_{name}"] = _pct(ms, 50), _pct(ms, 95)
    classic = sorted(s for s, (_, scope) in on.items() if scope not in ("native", "systemd-run"))
    if classic:
        raise Fail(f"{len(classic)} restores on a PT_RESTORE_PRELAUNCH=1 host launched classic (no gate): {classic[:3]}")
    if on and (out["launch_p50_ms_flag_on"] > LAUNCH_P50_MAX_MS or out["launch_p95_ms_flag_on"] > LAUNCH_P95_MAX_MS):
        raise Fail(f"with the flag on, launch= p50 {out['launch_p50_ms_flag_on']} / p95 {out['launch_p95_ms_flag_on']} ms "
                   f"over {len(on)} restores: want at most {LAUNCH_P50_MAX_MS} / {LAUNCH_P95_MAX_MS}")
    return out


@check("browsers.restore_launch_burst", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_restore_launch_burst(ctx):
    """N browsers at once all answer running. With host access, on a host whose agent runs with
    PT_RESTORE_PRELAUNCH=1 every restore was released from its prelaunched gate and its launch= is at most
    10 ms p50 / 40 ms p95; a host without it reports its classic launch= as the baseline."""
    with browsers_on(ctx), failure_metric(ctx):
        made, errs, skips = [None] * N, [], []

        def one(i):
            try:
                made[i] = _create_running(ctx, {"console_events": True})
            except Skip as e:  # the browser template is still being built on this target
                skips.append(str(e))
            except Exception as e:  # noqa: BLE001 - reported below as the check's failure
                errs.append(f"browser {i}: {e}")

        ts = [threading.Thread(target=one, args=(i,)) for i in range(N)]
        for t in ts:
            t.start()
        for t in ts:
            t.join()
        try:
            if skips and not errs:
                raise Skip(skips[0])
            if errs:
                raise Fail(f"{len(errs)} of {N} browsers of the burst did not come up running: " + "; ".join(errs[:3]))
            hosts = g.target_hosts(ctx)
            if not hosts:
                ctx.note("no host access: the burst's launch= and its scope mode were not read")
                return {"browsers": N, "restores": -1}
            sids = {m[1] for m in made}
            per_host = {}
            for host, key in hosts:
                r = g._ssh(host, key, f"sudo -n sh -c {shlex.quote(HOST_READ)}", 60)
                if r.returncode != 0:
                    raise Fail(f"{host}: the host read exited {r.returncode}: {(r.stderr or '').strip()[:200]}")
                per_host[host] = parse_host(r.stdout, sids)
            if not any(found for _, found in per_host.values()):
                raise Skip(f"none of the {N} browsers logged a template restore (restoreClone TOTAL) on the target's hosts")
            out = judge(per_host)
            for k, v in out.items():
                ctx.metric(k, v)
            ctx.note(f"{out['restores']} of {N} browsers were template restores; flag on for {out['flag_on_restores']}")
            return {"browsers": N, **out}
        finally:
            for m in made:
                if m:
                    ctx.req("DELETE", f"/v1/browsers/{m[0]}", timeout=120)
