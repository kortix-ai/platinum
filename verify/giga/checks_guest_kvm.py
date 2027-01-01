"""/dev/kvm exists in a guest whose CPU advertises virtualization while flags.guest_kvm is on.

A guest's CPU shows svm (AMD hosts) or vmx (Intel hosts) in /proc/cpuinfo, but nothing in a microVM boot loads the
kvm module, so there was no /dev/kvm. With the flag on, the guest baseline (host-agent guest_kvm.go, after every
cold boot, restore and resume) loads kvm_amd or kvm_intel when /dev/kvm is missing.

guest.kvm (heavy, serial, the operator key): off production, a control sandbox created with the flag off (its
/dev/kvm is a metric; one already there is noted, as the check then cannot discriminate), then the flag on (SETTLE_S
for the config and the next heartbeat); a new 1 vCPU / 512 MB sandbox whose CPU advertises svm or vmx must have
/dev/kvm as a character device that root opens read-write within BASELINE_WAIT_S, and again after a stop and start (a
resume from memory keeps the module, a boot runs the baseline again; a metric says which). A CPU with neither flag
skips. A flag already on is only observed; one that was off is turned on for the check and its stored row removed
afterwards (off again), before the sandboxes are deleted. The flag is global: for the check's ~2 minutes every guest
that boots, restores or resumes on the target takes it. On production the check never changes the flag: it runs only
when the operator key reads it on, and skips otherwise. Without the operator key it skips.
"""
import os
import re
import time

import gutil as g
from core import Fail, Skip, check, request_pause

FLAG = "flags.guest_kvm"
SETTLE_S = 45         # app_config refreshes every 20 s on every control-plane node; hosts read it every 5 s
BASELINE_WAIT_S = 30  # the baseline runs in the background right after the restore, resume or boot
UNDO_PAUSE_S = 2      # between tries of the flag's undo: 2, 4 s
SHAPE = (1, 512, 4)

# The CPU's virtualization flag (the same match as the baseline's), who runs the probe, whether /dev/kvm is a
# character device and opens read-write, its device numbers (10:232 is the kernel's KVM_MINOR) and the kvm modules
# loaded.
PROBE = (
    "c=none; if grep -Eqs '^flags[[:space:]]*:.* svm( |$)' /proc/cpuinfo; then c=svm; "
    "elif grep -Eqs '^flags[[:space:]]*:.* vmx( |$)' /proc/cpuinfo; then c=vmx; fi; echo cpu=$c; "
    "echo uid=$(id -u); "
    "if [ -c /dev/kvm ]; then echo dev=char; else echo dev=none; fi; "
    "if [ -c /dev/kvm ] && (exec 3<>/dev/kvm) 2>/dev/null; then echo open=rw; else echo open=no; fi; "
    "echo devno=$(stat -c %t:%T /dev/kvm 2>/dev/null); "
    "echo mods=$(grep -oE '^kvm(_amd|_intel)? ' /proc/modules 2>/dev/null | tr -d ' ' | tr '\\n' ,)"
)


def parse(out):
    """{'cpu', 'uid', 'dev', 'open', 'devno', 'mods'} from PROBE's output ('' for a line it did not print)."""
    got = {k: "" for k in ("cpu", "uid", "dev", "open", "devno", "mods")}
    for line in str(out).splitlines():
        m = re.fullmatch(r"(cpu|uid|dev|open|devno|mods)=(.*)", line.strip())
        if m:
            got[m.group(1)] = m.group(2).strip()
    return got


def verdict(d):
    """None when /dev/kvm is there and root opens it read-write, else why not. Call only where the CPU nests."""
    if d["dev"] != "char":
        return f"no /dev/kvm although the CPU has {d['cpu']} (kvm modules loaded: {d['mods'].strip(',') or 'none'})"
    if d["open"] != "rw":
        return "/dev/kvm is there but root cannot open it read-write"
    return None


def _is_prod(ctx):
    host = str(ctx.t.api).split("://")[-1].split("/")[0]
    return ctx.t.name.startswith("prod") or host == "api.platinum.dev" or host.endswith(".api.platinum.dev")


def _as(key):
    return {"Authorization": f"Bearer {key}"}


def _admin(ctx):
    p = os.path.expanduser(ctx.t.meta.get("admin_key_file") or "")
    if not p or not os.path.exists(p):
        return None
    with open(p) as f:
        return f.read().strip() or None


def _flag_now(ctx, key):
    """The flag's effective value as the control plane reads it (True/False)."""
    code, cfg, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False, headers=_as(key))
    rows = (cfg or {}).get("config") if isinstance(cfg, dict) else None
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(cfg)[:160]}")
    return {r.get("key"): r.get("value") for r in rows if isinstance(r, dict)}.get(FLAG) is True


def _flag_on(ctx, key):
    code, b, _ = ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": True}, retry_503=False, headers=_as(key))
    if code not in (200, 204) or not isinstance(b, dict):
        raise Fail(f"PUT /internal/admin/config/{FLAG} true -> {code}: {str(b)[:160]}")


def _flag_back(ctx, key, tries=3):
    """The flag back to its code default (off) with no stored row; None, or the last error after `tries` tries (a
    lost answer or a 503 must not leave it on)."""
    last = None
    for i in range(tries):
        code, b, _ = ctx.req("DELETE", f"/internal/admin/config/{FLAG}", None, retry_503=False, headers=_as(key))
        if code in (200, 204):
            return None
        last = f"DELETE /internal/admin/config/{FLAG} -> {code}: {str(b)[:160]}"
        if i + 1 < tries:
            time.sleep(UNDO_PAUSE_S * (i + 1))
    return last


# A file in /tmp that only a resume from memory keeps (every boot recreates /tmp empty).
MARK = "echo giga > /tmp/.giga-kvm-mark && test -s /tmp/.giga-kvm-mark && echo marked"
MARKED = "test -f /tmp/.giga-kvm-mark && echo kept || echo gone"


def _usable(d, tag):
    """Skip where no kvm module can load or the probe is not root's; a probe that printed nothing is a failure."""
    if not d["cpu"]:
        raise Fail(f"the probe printed no cpu= line ({tag}): its output was lost")
    if d["cpu"] not in ("svm", "vmx"):
        raise Skip(f"the guest's CPU advertises neither svm nor vmx here: no kvm module can load ({tag})")
    if d["uid"] != "0":
        raise Skip(f"exec runs as uid {d['uid'] or '?'} here, not root: /dev/kvm is root's ({tag})")


def _read(ctx, sid, tag):
    """PROBE until /dev/kvm opens (the baseline runs in the background) or BASELINE_WAIT_S passes."""
    deadline = time.monotonic() + BASELINE_WAIT_S
    first = None
    while True:
        out, _, _ = ctx.exec(sid, PROBE, timeout_ms=30000)
        d = parse(out)
        _usable(d, tag)
        first = first or d
        why = verdict(d)
        if why is None or time.monotonic() > deadline:
            break
        time.sleep(2)
    ctx.metric(f"{tag}_cpu", d["cpu"])
    ctx.metric(f"{tag}_first_probe_dev", first["dev"])
    ctx.metric(f"{tag}_kvm_modules", d["mods"].strip(","))
    if why:
        raise Fail(f"{tag}: {why}")
    ctx.metric(f"{tag}_dev_kvm", d["devno"])
    return d


def _off_control(ctx):
    """The flag still off: a new sandbox's /dev/kvm, expected none. A CPU without svm or vmx, or a probe that is not
    root's, skips here, before the flag is touched. A /dev/kvm already there means the probe with the flag on cannot
    tell this agent from one that ignores the flag: a note says so."""
    sid, _ = ctx.create(shape=SHAPE)
    out, _, _ = ctx.exec(sid, PROBE, timeout_ms=30000)
    d = parse(out)
    _usable(d, "flag off")
    ctx.metric("off_dev_kvm", d["dev"] or "unknown")
    if d["dev"] == "char":
        ctx.note("with the flag off a new sandbox already has /dev/kvm: its template carries the module, or hosts still "
                 f"apply the flag from a run less than {SETTLE_S} s ago; the probe with the flag on does not "
                 "discriminate here")


def _observe(ctx):
    """A new sandbox has /dev/kvm; after a stop and start it has it again (a resume from memory keeps the module, a
    boot runs the baseline again: the metric says which)."""
    sid, _ = ctx.create(shape=SHAPE)
    _read(ctx, sid, "create")
    out, _, _ = ctx.exec(sid, MARK, timeout_ms=30000)
    marked = out.strip() == "marked"
    g.stop(ctx, sid)
    g.start(ctx, sid)
    _read(ctx, sid, "start")
    if marked:
        out, _, _ = ctx.exec(sid, MARKED, timeout_ms=30000)
        ctx.metric("start_resumed_from_memory", out.strip() == "kept")


def _delete_all(ctx):
    for s in list(ctx.sandboxes):
        ctx.delete(s)


@check("guest.kvm", "guest", kind="correctness", cost="heavy", serial=True)
def guest_kvm(ctx):
    """flags.guest_kvm on: a new sandbox whose CPU advertises svm or vmx has /dev/kvm, a character device root opens
    read-write, and has it again after a stop and start. A CPU with neither flag skips. Off production a flag that is
    off is turned on for the check and off again after it, and a sandbox created before it is turned on is the
    control; on production the check only observes, and only when the flag is already on."""
    key = _admin(ctx)
    if not key:
        raise Skip(f"needs the operator key (meta.admin_key_file): {FLAG} is global and off by default")
    before = _flag_now(ctx, key)
    ctx.metric("flag_old", before)
    if before or _is_prod(ctx):
        if not before:
            raise Skip(f"production with {FLAG} off: the check never changes a production flag")
        try:
            _observe(ctx)
        finally:
            with ctx.cleanup_phase():
                _delete_all(ctx)
        return
    failed, put = None, False
    try:
        _off_control(ctx)
        # From here the undo runs whatever happens to the PUT: one that commits but whose answer is lost is undone.
        put = True
        _flag_on(ctx, key)
        request_pause(ctx, SETTLE_S)
        _observe(ctx)
    except BaseException as e:
        failed = e
        raise
    finally:
        with ctx.cleanup_phase():
            # The flag before the deletes: slow deletes can spend the cleanup budget, and a flag left on reaches
            # every guest on the target.
            err = None
            if put:
                try:
                    err = _flag_back(ctx, key)
                except Exception as e:  # noqa: BLE001 - a cleanup deadline or transport error still reports the flag
                    err = f"{type(e).__name__}: {e}"
            try:
                _delete_all(ctx)
            finally:
                # A flag left on outranks every other outcome but a failure of the check itself.
                if err:
                    if failed is None or (isinstance(failed, Exception) and not isinstance(failed, Fail)):
                        raise Fail(f"{FLAG} was not put back off ({err}): set it off by hand")
                    ctx.note(f"{FLAG} was not put back off ({err}): set it off by hand")
