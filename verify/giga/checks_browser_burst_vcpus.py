"""Browser burst vCPUs (org override `browserBurstVcpus`, off for every org; apps/api config.ts browserBurstVcpusFor,
seedBaker.ts browserBurstSnapshotConfigs and burstVcpusForTemplate; hosts/host-agent cpu_burst.go).

An org granted N gets its browsers restored from a capture of the same platform browser template taken at N vCPUs.
The guest has N vCPUs; the browser's sandbox row, placement and billing keep the browser's 2 vCPUs, and the host
weighs the VM's scope as 2 and caps it at N.

browsers.burst_vcpus creates a browser of the check's org before any grant (its guest must report nproc 2, the
browser's size: else Skip, the org's browsers are another size here), grants the org BURST browser vCPUs with the
target's operator credential (put back as it was after), and creates browsers until one restores the burst capture
(its seed baker takes it on each host once the grant is seen): that browser's guest must report nproc = BURST while
the API reports its sandbox's cpu as 2, and its CDP URL must answer Browser.getVersion. A browser cold-booted under
the grant (a host with no capture of the template) has BURST vCPUs too: nproc tells the grant applied, not which
of the two paths gave it. The org's warm pool, if it has one, keys on the grant (warmPool.ts poolClass), so a claim
never hands out a browser filled under the other setting. Then the grant is put back,
and a browser created after must report nproc 2 again. It times browser_burst_vcpus_bake_wait_ms (grant to the first
burst browser) and browser_burst_create_ms (that browser's create, POST to answer).
No operator credential, or no host whose agent runs burst VMs: Skip.
"""
import time

import gutil as g
from checks_browsers import _cdp_version, _operator_key, _resolves, browsers_on
from checks_sandbox_burst_vcpus import _burst_hosts
from core import Fail, Skip, check, clock

FIELD = "browserBurstVcpus"
BURST = 4
BROWSER_VCPUS = 2  # a browser's size (apps/api browsers/image.ts DEFAULT_BROWSER_VCPU)
SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
BAKE_WAIT_S = 900  # the burst capture of the browser template, on the placed host
POLL_S = 60  # between browsers while the capture is baked
MAX_CREATES = (2, 14, 4)  # per phase (before, burst, after)
_sleep = time.sleep  # a seam for the offline run (test_browser_burst_vcpus.py)


def _patch(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def _put_back(ctx, admin, org, old):
    """The org's browserBurstVcpus as it was before the check (old: the PATCH's `old` entry; None when its answer
    was lost, so unset, the value every org has unless granted)."""
    prev = (old or {}).get(FIELD)
    _patch(ctx, admin, org, {"set": {FIELD: prev}} if isinstance(prev, int) else {"unset": [FIELD]})


def _nproc(ctx, sid):
    out, _, _ = ctx.exec(sid, "nproc", timeout_ms=30000)
    try:
        return int(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        raise Fail(f"{sid}: nproc printed {out!r}")


def _browser(ctx, made, name):
    """One browser of the check's org: (browser, sandbox id, create ms). Deleted by the check's finally."""
    t0 = clock()
    code, b, _ = ctx.req("POST", "/v1/browsers", {"name": name}, timeout=240, retry_503=False)
    ms = (clock() - t0) * 1000
    if code == 503 and isinstance(b, dict) and b.get("code") == "browser_template_unavailable":
        raise Skip("the browser template is still being built on this target")
    if code != 201 or not isinstance(b, dict) or not str(b.get("id", "")).startswith("brw_") or not b.get("sandbox_id"):
        raise Fail(f"POST /v1/browsers -> {code}: {str(b)[:200]}")
    made.append(b["id"])
    return b, b["sandbox_id"], ms


def _release(ctx, made, bid):
    ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    if bid in made:
        made.remove(bid)


def _until(ctx, made, want, deadline, max_creates, tag):
    """(browser, sandbox id, create ms, ms waited, creates) of the first browser whose guest reports `want` vCPUs,
    creating and releasing until deadline or max_creates (a browser on a host without the capture yet restores
    the plain one)."""
    t0, tries = clock(), 0
    while True:
        tries += 1
        b, sid, ms = _browser(ctx, made, f"giga-burst-{tag}-{tries}")
        if _nproc(ctx, sid) == want:
            return b, sid, ms, (clock() - t0) * 1000, tries
        _release(ctx, made, b["id"])
        if clock() > deadline or tries >= max_creates:
            raise Fail(f"no browser restored with nproc={want} in {round(clock() - t0)} s ({tries} browsers): "
                       f"the {'burst' if want > BROWSER_VCPUS else 'plain'} capture was never used")
        _sleep(POLL_S)


@check("browsers.burst_vcpus", "browsers", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def browsers_burst_vcpus(ctx):
    """With browserBurstVcpus granted, a browser restores with BURST vCPUs in its guest while the API keeps its
    sandbox at 2 and its CDP answers; with the grant put back it restores with 2 again."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file): browserBurstVcpus is per org and off by default")
    if ctx.created + sum(MAX_CREATES) > ctx.t.budget_sandboxes:
        raise Skip("sandbox budget")
    with browsers_on(ctx):
        code, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
        org = (me or {}).get("orgId") if code == 200 and isinstance(me, dict) else None
        if not org:
            raise Fail(f"GET /v1/auth/me -> {code}: {str(me)[:160]}")
        # The control plane and the host agents roll separately: until a host's agent advertises cpuBurstV, no
        # burst capture is baked or restored there, and the check has nothing to see.
        if _burst_hosts(ctx, admin) == 0:
            raise Skip("no host advertises cpuBurstV yet (its agent predates burst vCPUs): roll the hosts")
        made, granted, old = [], False, None
        try:
            # Before the grant: the org's browsers are the default size here (an org given 4 vCPU browsers is not).
            b, sid, _ = _browser(ctx, made, "giga-burst-before")
            n = _nproc(ctx, sid)
            if n != BROWSER_VCPUS:
                raise Skip(f"this org's browsers have {n} vCPUs here (browserVcpu), not {BROWSER_VCPUS}: nothing to burst at {BURST}")
            _release(ctx, made, b["id"])
            granted = True  # before the PATCH: a grant whose answer is lost (code 0, a 5xx) is still put back
            code, r, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", {"set": {FIELD: BURST}},
                                 retry_503=False, headers={"Authorization": f"Bearer {admin}"})
            if 400 <= code < 500:
                granted = False  # refused with an answer: nothing was set, and a grant the org had stays
            if code != 200 or not isinstance(r, dict):
                raise Fail(f"PATCH /internal/admin/org-overrides/{org} set {FIELD} -> {code}: {str(r)[:200]}")
            old = r.get("old") or {}
            _sleep(SETTLE_S)
            b, sid, ms, waited, tries = _until(ctx, made, BURST, clock() + BAKE_WAIT_S, MAX_CREATES[1], "on")
            ctx.metric("browser_burst_vcpus_bake_wait_ms", round(waited))
            ctx.metric("browser_burst_vcpus_creates_before_burst", tries - 1)
            ctx.time("browser_burst_create_ms", ms)
            code, sb, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=30)
            if code != 200 or not isinstance(sb, dict) or sb.get("cpu") != BROWSER_VCPUS:
                raise Fail(f"the burst browser's sandbox {sid} reads cpu={(sb or {}).get('cpu') if isinstance(sb, dict) else sb!r}, "
                           f"want {BROWSER_VCPUS}: a burst browser is charged its own size")
            url = b.get("cdp_url") or ""
            if url and _resolves(url):
                product = _cdp_version(url)
                if "Chrom" not in str(product):
                    raise Fail(f"the burst browser's CDP answered Browser.getVersion with {str(product)[:120]!r}")
            else:
                ctx.note("the browser's CDP host does not resolve from this runner: its CDP is not asked")
            _release(ctx, made, b["id"])
            # The grant put back: the next browser restores the plain capture again.
            _put_back(ctx, admin, org, old)
            granted = False
            _sleep(SETTLE_S)
            b, _, _, _, _ = _until(ctx, made, BROWSER_VCPUS, clock() + 300, MAX_CREATES[2], "after")
            _release(ctx, made, b["id"])
        finally:
            # The browsers first: a put-back that fails (a 5xx) must not leave them running.
            try:
                for bid in list(made):
                    ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
            finally:
                if granted:
                    _put_back(ctx, admin, org, old)
