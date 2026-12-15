"""Burst vCPUs (org override `sandboxBurstVcpus`, off for every org; apps/api config.ts sandboxBurstVcpusFor,
seedBaker.ts burstSnapshotConfigs; hosts/host-agent cpu_burst.go).

An org granted N gets its creates of fewer vCPUs restored from a capture of the same stateful template taken at
N vCPUs. The guest has N vCPUs; the sandbox row, placement and billing keep the cpu it asked for, and the host
weighs the VM's scope as that cpu (its share on a busy host) and caps it at N (what it may take from idle cores).

sandbox.burst_vcpus builds a stateful template of the target's base image at 1 vCPU, grants the check's org
BURST vCPUs with the target's operator credential (put back as it was after), and creates from the template until
a create restores the burst capture (its seed baker takes it on each host once the grant is seen): that sandbox's
guest must report nproc = BURST while the API reports its cpu as 1. Then the grant is put back and a create that
restores must report nproc = 1 again. It times burst_vcpus_bake_wait_ms (grant to the first burst restore) and
reports burst_vcpus_parallel_ratio: two busy loops at once over one alone in the burst guest (about 1 with a second
core to run on, about 2 squeezed onto one), not judged, since a busy target host shares its cores.
No operator credential: Skip (the grant is per org and off by default).
"""
import os
import time

import gutil as g
from checks_deep_template import BASE_IMAGE, create_bare, drop_template, wait_template
from core import Fail, Skip, check, clock

FIELD = "sandboxBurstVcpus"
BURST = 2
SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
BAKE_WAIT_S = 900  # the plain capture, then the burst one, each on the placed host
POLL_S = 75  # between creates while a capture is baked: MAX_CREATES x POLL_S covers BAKE_WAIT_S
MAX_CREATES = (12, 12, 6)  # per phase (plain capture, burst capture, plain again): inside the 40-sandbox budget
LOOP = "i=0; while [ $i -lt 300000 ]; do i=$((i+1)); done"
_sleep = time.sleep  # a seam for the offline run (test_sandbox_burst_vcpus.py)


def _operator_key(ctx):
    """The target's operator credential (meta.admin_key_file), read, never printed; None without one."""
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    with open(os.path.expanduser(p)) as f:
        return f.read().strip() or None


def _patch(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def _nproc(ctx, sid):
    out, _, _ = ctx.exec(sid, "nproc", timeout_ms=30000)
    try:
        return int(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        raise Fail(f"{sid}: nproc printed {out!r}")


def _loops_ms(ctx, sid, n):
    """ms for n busy shell loops run at once in the guest, by the guest's own clock."""
    cmd = ("s=$(date +%s%N); " + " ".join(f"( {LOOP} ) &" for _ in range(n)) + " wait; e=$(date +%s%N); echo $(( (e - s) / 1000000 ))")
    out, _, _ = ctx.exec(sid, cmd, timeout_ms=120000)
    return int(out.strip().splitlines()[-1])


def _restored(ctx, name, want_nproc, deadline, max_creates):
    """(sandbox id, ms waited, creates) of the first create of `name` that restores with want_nproc vCPUs,
    creating and deleting until deadline or max_creates (a create on a host without the capture yet restores
    the plain one, or boots cold)."""
    t0, tries = clock(), 0
    while True:
        tries += 1
        sid, sb = create_bare(ctx, name)
        if sb.get("via") == "restore" and _nproc(ctx, sid) == want_nproc:
            return sid, (clock() - t0) * 1000, tries
        ctx.delete(sid)
        if clock() > deadline or tries >= max_creates:
            raise Fail(f"no create of {name} restored with nproc={want_nproc} in {round(clock() - t0)} s "
                       f"({tries} creates): the {'burst' if want_nproc > 1 else 'plain'} capture was never used")
        _sleep(POLL_S)


def _burst_hosts(ctx, admin):
    """How many of the target's hosts advertise burst VMs (metadata.cpuBurstV, host-agent cpu_burst.go); None
    when the operator's host list cannot be read."""
    code, b, _ = ctx.req("GET", "/v1/admin/hosts", timeout=30, retry_503=False, headers={"Authorization": f"Bearer {admin}"})
    rows = b.get("hosts", b.get("rows", b.get("data", b))) if isinstance(b, dict) else b
    if code != 200 or not isinstance(rows, list):
        return None
    return sum(1 for h in rows if isinstance(h, dict) and isinstance((h.get("metadata") or {}).get("cpuBurstV"), int)
               and (h.get("metadata") or {}).get("cpuBurstV") >= 1)


def _put_back(ctx, admin, org, old):
    """The org's sandboxBurstVcpus as it was before the check (old: the PATCH's `old` entry; None when its
    answer was lost, so unset, the value every org has unless granted)."""
    prev = (old or {}).get(FIELD)
    _patch(ctx, admin, org, {"set": {FIELD: prev}} if isinstance(prev, int) else {"unset": [FIELD]})


@check("sandbox.burst_vcpus", "sandbox", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def sandbox_burst_vcpus(ctx):
    """With sandboxBurstVcpus granted, a 1 vCPU create of a stateful template restores with BURST vCPUs in its
    guest while the API keeps its cpu at 1; with the grant put back it restores with 1 again."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file): sandboxBurstVcpus is per org and off by default")
    if ctx.created + sum(MAX_CREATES) > ctx.t.budget_sandboxes:
        raise Skip("sandbox budget")
    code, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
    org = (me or {}).get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/auth/me -> {code}: {str(me)[:160]}")
    # The control plane and the host agents roll separately: until a host's agent advertises cpuBurstV, no
    # burst capture is baked or restored there, and the check has nothing to see.
    if _burst_hosts(ctx, admin) == 0:
        raise Skip("no host advertises cpuBurstV yet (its agent predates burst vCPUs): roll the hosts")
    name = f"giga-burst-{ctx.run_id.lower()}"[:64]
    code, b, _ = ctx.req("POST", "/v1/templates/from-spec", {
        "name": name, "base_image": BASE_IMAGE, "entrypoint": "exec sleep 2147483647", "size_mb": 1024,
        "default_cpu": 1, "default_ram_mb": 512, "capture": "stateful", "capture_condition": {"cmd": "true", "timeoutSec": 120},
    }, timeout=120)
    tid = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 202) or not tid:
        raise Fail(f"from-spec -> {code}: {str(b)[:200]}")
    granted, old = False, None
    try:
        if wait_template(ctx, tid, 900) != "ready":
            raise Fail("the stateful template's build did not end ready")
        # The plain capture first: a 1 vCPU restore before the grant.
        sid, _, _ = _restored(ctx, name, 1, clock() + BAKE_WAIT_S, MAX_CREATES[0])
        ctx.delete(sid)
        granted = True  # before the PATCH: a grant whose answer is lost (code 0, a 5xx) is still put back
        code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", {"set": {FIELD: BURST}},
                             retry_503=False, headers={"Authorization": f"Bearer {admin}"})
        if 400 <= code < 500:
            granted = False  # refused with an answer: nothing was set, and a grant the org had stays
        if code != 200 or not isinstance(b, dict):
            raise Fail(f"PATCH /internal/admin/org-overrides/{org} set {FIELD} -> {code}: {str(b)[:200]}")
        old = b.get("old") or {}
        _sleep(SETTLE_S)
        sid, waited, tries = _restored(ctx, name, BURST, clock() + BAKE_WAIT_S, MAX_CREATES[1])
        ctx.metric("burst_vcpus_bake_wait_ms", round(waited))
        ctx.metric("burst_vcpus_creates_before_burst", tries - 1)
        code, sb, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=30)
        if code != 200 or not isinstance(sb, dict) or sb.get("cpu") != 1:
            raise Fail(f"the burst sandbox {sid} reads cpu={(sb or {}).get('cpu') if isinstance(sb, dict) else sb!r}, "
                       "want 1: a burst is charged the cpu it asked for")
        one, two = _loops_ms(ctx, sid, 1), _loops_ms(ctx, sid, 2)
        ctx.metric("burst_vcpus_parallel_ratio", round(two / max(one, 1), 2))
        ctx.delete(sid)
        # The grant put back: the next restore is the plain capture again.
        _put_back(ctx, admin, org, old)
        granted = False
        _sleep(SETTLE_S)
        sid, _, _ = _restored(ctx, name, 1, clock() + 300, MAX_CREATES[2])
        ctx.delete(sid)
    finally:
        if granted:
            _put_back(ctx, admin, org, old)
        drop_template(ctx, tid)
