"""One org's browser size (apps/api/src/config.ts browserVcpuFor; browsers/image.ts browserSpec).

limits.org_overrides[org].browserVcpu = 4 gives the org 4 vCPU, 4 GiB browsers, on their own template
once it is built (captured at that size, so a create restores it) and on the kind's template at that
size until then (a cold boot). Every other org's browsers stay 2 vCPU, 2 GiB. The override is set with
the target's operator credential and put back after.

- browsers.vcpu_switch (light): the admin PATCH takes 2 or 4 only, and 4 only with per-sandbox caps
  that fit it (the org's own maxCpu/maxRamMb, else its tier's); everything put back as it was.
- browsers.vcpu4 (heavy): with the size granted (and the caps it needs), a browser's guest has 4 CPUs
  and about 4 GiB, GET /v1/browsers/limits says browser_size 4 vCPU and 4096 MB, and a page loads in
  it; timed as browser_vcpu4_create and browser_vcpu4_commit.
No operator credential: Skip.
"""
import time

import gutil as g
from core import Fail, Skip, check
from checks_browsers import _Cdp, _operator_key, _resolves, browsers_on, failure_metric

FIELD = "browserVcpu"
CAPS = ("maxCpu", "maxRamMb")


def _as(key):
    return {"Authorization": f"Bearer {key}"}


def _override(ctx, admin, org, body, expect=200):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, retry_503=False, headers=_as(admin))
    if code != expect:
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code} (wanted {expect}): {str(b)[:240]}")
    return b if isinstance(b, dict) else {}


def _org(ctx):
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: {str(me)[:160]}")
    return org


def _restore(ctx, admin, org, old):
    """The org's entry back to `old` for the size and the caps: each field set to what it was, or unset."""
    patch = {"set": {}, "unset": []}
    for f in (FIELD, *CAPS):
        if f in old:
            patch["set"][f] = old[f]
        else:
            patch["unset"].append(f)
    if not patch["set"]:
        del patch["set"]
    if not patch["unset"]:
        del patch["unset"]
    back = _override(ctx, admin, org, patch).get("entry") or {}
    wrong = {f: back.get(f) for f in (FIELD, *CAPS) if back.get(f) != old.get(f)}
    if wrong:
        raise Fail(f"after the restore the org reads {wrong}, not {({f: old.get(f) for f in wrong})}")


@check("browsers.vcpu_switch", "browsers", kind="correctness", cost="light", serial=True)
def browsers_vcpu_switch(ctx):
    """The browser size override: 2 or 4 only, 4 only with caps that fit it, put back after."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target: the browser size is set per org by an override")
    org = _org(ctx)
    # The entry as it is: a no-op PATCH of a field the org surely has room for answers it.
    first = _override(ctx, admin, org, {"set": {FIELD: 2}})
    old = {k: v for k, v in (first.get("old") or {}).items() if k in (FIELD, *CAPS)}
    try:
        for bad in (3, 8, "4", 2.5):
            _override(ctx, admin, org, {"set": {FIELD: bad}}, expect=400)
        # 4 with caps below it: refused (the org's own caps at 2 vCPU, 2048 MB here).
        _override(ctx, admin, org, {"set": {FIELD: 4, "maxCpu": 2, "maxRamMb": 2048}}, expect=400)
        r = _override(ctx, admin, org, {"set": {FIELD: 4, "maxCpu": 4, "maxRamMb": 4096}})
        if (r.get("entry") or {}).get(FIELD) != 4:
            raise Fail(f"the org's entry does not read {FIELD} 4 after the PATCH: {str(r.get('entry'))[:200]}")
        # Its caps never drop below the size while it has it.
        _override(ctx, admin, org, {"set": {"maxRamMb": 2048}}, expect=400)
    finally:
        _restore(ctx, admin, org, old)


@check("browsers.vcpu4", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_vcpu4(ctx):
    """An org granted 4 vCPU browsers gets 4 CPUs and 4 GiB in the guest, and the limits say so."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target: the browser size is set per org by an override")
    with browsers_on(ctx), failure_metric(ctx):
        org = _org(ctx)
        first = _override(ctx, admin, org, {"set": {FIELD: 4, "maxCpu": 4, "maxRamMb": 4096}})
        old = {k: v for k, v in (first.get("old") or {}).items() if k in (FIELD, *CAPS)}
        made = []
        try:
            code, lim, _ = ctx.req("GET", "/v1/browsers/limits")
            size = (lim or {}).get("browser_size") if isinstance(lim, dict) else None
            if code != 200 or not size or (size.get("cpu"), size.get("ram_mb")) != (4, 4096):
                raise Fail(f"GET /v1/browsers/limits -> {code}: browser_size {size}, not 4 vCPU / 4096 MB")
            t = time.monotonic()
            code, b, _ = ctx.req("POST", "/v1/browsers", {"name": "giga-vcpu4", "idle_timeout_minutes": 5}, timeout=240, retry_503=False)
            ms = int((time.monotonic() - t) * 1000)
            if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
                raise Fail(f"create a 4 vCPU browser -> {code}: {str(b)[:200]}")
            made.append(b["id"])
            ctx.time("browser_vcpu4_create", ms)
            out = ctx.exec(b["sandbox_id"], "nproc; awk '/MemTotal/ {print $2}' /proc/meminfo", timeout_ms=20000)[0]
            lines = [x.strip() for x in str(out).splitlines() if x.strip()]
            cpus, mem_kb = (int(lines[0]), int(lines[1])) if len(lines) >= 2 and all(x.isdigit() for x in lines[:2]) else (None, None)
            # MemTotal is what the guest kernel keeps for itself less: 4 GiB less a few hundred MB.
            if cpus != 4 or not mem_kb or not 3_400_000 <= mem_kb <= 4_300_000:
                raise Fail(f"a 4 vCPU browser's guest has {cpus} CPUs and {mem_kb} kB of memory (wanted 4 and about 4 GiB): {str(out)[:120]!r}")
            if not _resolves(b["cdp_url"]):
                raise Skip("the browser's preview host does not resolve from this runner")
            cdp = _Cdp(b["cdp_url"])
            try:
                tid = (cdp.call("Target.createTarget", {"url": "about:blank"}) or {}).get("targetId")
                ses = tid and (cdp.call("Target.attachToTarget", {"targetId": tid, "flatten": True}) or {}).get("sessionId")
                if not ses:
                    raise Fail("could not open and attach a tab in the 4 vCPU browser")
                t = time.monotonic()
                r = cdp.call("Page.navigate", {"url": "https://example.com/"}, session=ses, timeout=60, error=True)
                if not r or r.get("error") or r.get("errorText"):
                    raise Fail(f"the 4 vCPU browser's navigation failed: {str(r)[:160]}")
                ctx.time("browser_vcpu4_commit", int((time.monotonic() - t) * 1000))
            finally:
                cdp.close()
        finally:
            for bid in made:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
            _restore(ctx, admin, org, old)
