"""A guest runs without the SRSO Safe RET thunk only when the control plane asked for it, and never in a browser.

On AMD Zen 3/4 hosts the guest kernel's default SRSO mitigation (Safe RET) makes every syscall in a
guest about 3x dearer: a 512 B read+write pair 882 ns on an EU guest (EPYC 8534P) against 298 ns with
spec_rstack_overflow=microcode (the same kernel booted nested on an EPYC 8434P, 2026-12-11). The control
plane asks for that mode per boot (apps/api hostCommandPolicy.ts withGuestSrso: an org's
guestSrsoMicrocode override, else flags.guest_srso_microcode; never a browser), and the host adds the
token to a cold boot's command line when it has the microcode or is not affected (host-agent
guest_srso.go). A restore keeps the mode its snapshot booted with.

guest.srso_follows_cmdline (light, read only): on a default sandbox, the guest's command line token, its
SRSO state, its CPU and one syscall pair's cost; the state must follow the command line both ways.

guest.srso_org_override (heavy, the operator key): with the check's org's override off, then on, a cold
boot (skipWarmPool) of a plain sandbox carries the token only when on; with it on, a browser's guest
does not; the org's old value is put back. The browser leg is a regression guard on what a user sees: a
browser restores from a platform template, whose mode the org override never sets, so the exclusion
itself is proven by the control plane's unit tests (hostCommandPolicy.guestSrso.test.ts).
"""
import os
import re

import gutil as g
from core import Fail, Skip, check, request_pause

PAIRS = 200000
SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node
FIELD = "guestSrsoMicrocode"
GUEST_SRSO = (
    "tr ' ' '\\n' < /proc/cmdline | grep '^spec_rstack_overflow=' | tail -1 | sed 's/^/token=/'; "
    "echo \"state=$(cat /sys/devices/system/cpu/vulnerabilities/spec_rstack_overflow 2>/dev/null)\"; "
    "echo \"cpu=$(grep -m1 '^vendor_id' /proc/cpuinfo | cut -d: -f2 | tr -d ' ')/"
    "$(grep -m1 '^cpu family' /proc/cpuinfo | cut -d: -f2 | tr -d ' ')/"
    "$(grep -m1 '^model name' /proc/cpuinfo | cut -d: -f2 | sed 's/^ *//')\"; "
    f"s=$(date +%s%N); dd if=/dev/zero of=/dev/null bs=512 count={PAIRS} 2>/dev/null; e=$(date +%s%N); "
    f"echo pair_ns=$(( (e - s) / {PAIRS} ))"
)


def parse(out):
    """{'token': 'microcode'|'', 'state': str, 'cpu': str, 'pair_ns': int|None} from GUEST_SRSO's output."""
    got = {"token": "", "state": "", "cpu": "", "pair_ns": None}
    for line in str(out).splitlines():
        m = re.fullmatch(r"(token|state|cpu|pair_ns)=(.*)", line.strip())
        if not m:
            continue
        k, v = m.group(1), m.group(2).strip()
        if k == "token":
            got[k] = v.split("=", 1)[1] if "=" in v else v
        elif k == "pair_ns":
            got[k] = int(v) if v.isdigit() else None
        else:
            got[k] = v
    return got


def verdict(d):
    """None when the guest's SRSO state follows its command line, else why not."""
    state = d["state"]
    if not state:
        return "the guest reports no spec_rstack_overflow state"
    if d["token"] == "microcode":
        ok = state in ("Vulnerable: Microcode, no safe RET", "Not affected") or (
            state.startswith("Mitigation:") and "safe ret" not in state.lower())
        if not ok:
            return f"the command line asks for spec_rstack_overflow=microcode but the guest reports {state!r}"
        return None
    if d["token"] in ("", "safe-ret") and state.startswith("Vulnerable: Microcode"):
        return f"the guest runs without Safe RET ({state!r}) although its command line did not ask for it"
    return None


def host_refuses(d):
    """True when the guest's own state says its host has no microcode, where the host adds no token by design."""
    return "no microcode" in d["state"].lower() or d["state"] == "Vulnerable"


def _read(ctx, sid, tag):
    out, _, _ = ctx.exec(sid, GUEST_SRSO, timeout_ms=60000)
    d = parse(out)
    ctx.metric(f"{tag}_srso_token", d["token"] or "none")
    ctx.metric(f"{tag}_srso_state", d["state"])
    if d["pair_ns"] is not None:
        ctx.metric(f"{tag}_syscall_pair_ns", d["pair_ns"])
    why = verdict(d)
    if why:
        raise Fail(f"{tag}: {why}")
    return d


@check("guest.srso_follows_cmdline", "guest", kind="correctness", cost="light")
def guest_srso_follows_cmdline(ctx):
    """On a default 1 vCPU / 512 MB sandbox: the guest's spec_rstack_overflow= token, its SRSO state and
    CPU are read; a microcode token never leaves the guest on Safe RET or with no defence, and no token
    never leaves it on the microcode-only mitigation. Metrics: the token, the state, the CPU, and one 512 B
    read+write pair's cost in ns (200,000 pairs)."""
    sid, _ = ctx.create(shape=(1, 512, 2))
    d = _read(ctx, sid, "default")
    ctx.metric("cpu", d["cpu"])


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    return open(os.path.expanduser(p)).read().strip() if p and os.path.exists(os.path.expanduser(p)) else None


@check("guest.srso_org_override", "guest", kind="correctness", cost="heavy", serial=True)
def guest_srso_org_override(ctx):
    """The check's org's guestSrsoMicrocode override, off then on (SETTLE_S each for the config to reach every
    control plane node): a cold-booted (skipWarmPool) 1 vCPU / 512 MB plain sandbox's command line carries
    spec_rstack_overflow=microcode only when on, and its SRSO state follows it; with it on, a browser's guest
    carries no token and is not on the microcode-only mitigation. A host without the microcode adds no token
    by design (the guest then reports no microcode): skipped. The org's old value is put back."""
    admin = _admin(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file): the override is per org and off by default")
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: named no orgId")

    def patch(body):
        c, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, timeout=30,
                          retry_503=False, headers={"Authorization": f"Bearer {admin}"})
        if c != 200 or not isinstance(b, dict) or not b.get("ok"):
            raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {c}: {str(b)[:200]}")
        return b

    old = (patch({"set": {FIELD: False}}).get("old") or {}).get(FIELD)
    ctx.metric("srso_override_old", old if isinstance(old, bool) else "unset")
    try:
        request_pause(ctx, SETTLE_S)
        sid, _ = ctx.create(shape=(1, 512, 2), skipWarmPool=True)
        off = _read(ctx, sid, "off")
        if off["token"] == "microcode":
            raise Fail("override off: the cold boot still carries spec_rstack_overflow=microcode")
        ctx.delete(sid)

        patch({"set": {FIELD: True}})
        request_pause(ctx, SETTLE_S)
        sid, _ = ctx.create(shape=(1, 512, 2), skipWarmPool=True)
        on = _read(ctx, sid, "on")
        ctx.metric("cpu", on["cpu"])
        if on["token"] != "microcode":
            if host_refuses(on):
                raise Skip(f"the host has no IBPB-extending microcode ({on['state']!r}): it adds no token by design")
            raise Fail(f"override on: the cold boot carries no spec_rstack_overflow=microcode (guest reports {on['state']!r})")
        ctx.delete(sid)

        from checks_browsers import browsers_on
        with browsers_on(ctx):
            ctx.reserve()
            c, made, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-srso-{os.urandom(4).hex()}"}, timeout=240, retry_503=False)
            if c == 503 and isinstance(made, dict) and made.get("code") == "browser_template_unavailable":
                raise Skip("the browser template is not ready on this target")
            bsid = made.get("sandbox_id") if isinstance(made, dict) else None
            if bsid:
                ctx.adopt(bsid)
            if c != 201 or not bsid:
                raise Fail(f"browser create -> {c}: {str(made)[:200]}")
            try:
                br = _read(ctx, bsid, "browser")
                if br["token"] == "microcode" or br["state"].startswith("Vulnerable: Microcode"):
                    raise Fail(f"a browser's guest must keep Safe RET: token {br['token']!r}, state {br['state']!r}")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{made.get('id')}", timeout=120)
    finally:
        with ctx.cleanup_phase():
            for s in list(ctx.sandboxes):
                ctx.delete(s)
            # Put the org back even when a delete failed; a failed put-back is noted, not raised over the
            # check's own verdict.
            try:
                patch({"set": {FIELD: old}} if isinstance(old, bool) else {"unset": [FIELD]})
            except Fail as e:
                ctx.note(f"the org's {FIELD} was not put back ({e}); set it by hand")
