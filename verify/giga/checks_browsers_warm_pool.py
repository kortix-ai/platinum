"""The browser warm pool (apps/api/src/browsers/warmPool.ts; grant browserWarmPool, browsers.warm_pool_size).

With the pool on for the check's own org (limits.org_overrides[org].browserWarmPool = true, and
browsers.warm_pool_size = 1 over the buckets "headless,headless:US", set with the target's operator
credential and put back after), the region's leader fills one ready browser per bucket: restored,
its managed exit checked, Chromium answering. A plain create of the org then claims it:

- claimed: the create answers running, and its sandbox was made before the create (by the fill);
- fresh claims: five plain claims in a row, each of the fill made after the one before, taken as soon as
  it is claimable, each navigating at once (warm_pool_fresh_claim_commit): a fill proves its browser
  resolves a name before it is claimable;
  timed as warm_pool_claim_create (POST to answer), warm_pool_claim_cdp (to CDP answering) and
  warm_pool_claim_commit (to a first navigation committed);
- isolation: until the claim, the org's own sandbox list did not show that sandbox, though it ran;
- never reused: two claims are two different sandboxes, and the first is gone once deleted;
- restricted: a cdp_access "restricted" create is served from the restricted bucket, answers
  cdp_access "restricted", its CDP refuses the cookie jar (Storage.getCookies, Network.getAllCookies)
  as a cold one's, and a public page commits through it (warm_pool_claim_commit_restricted);
- camouflage: the two claimed browsers carry different fingerprints (their guests' PT_BROWSER_ env
  differs), with the same fingerprint keys as a cold create's of the same kind; a claimed managed
  browser's page timezone is the one its exit check found (proxy.timezone).

- settings a claim serves: a create whose fingerprint names only the pool's platform
  (browsers.default_platform) is claimed (warm_pool_claim_create_fingerprint); one with the built-in
  CAPTCHA solving (`captcha`) is claimed too, its row answering the solving it asked for, the agent
  installed at the claim (warm_pool_claim_create_captcha). No solver on this API: that half is skipped
  and said so;
- a viewport at the claim: a create with a viewport is claimed and its windows sized before it is
  handed out: the page open at the claim and a new tab both read the viewport (innerWidth,
  innerHeight), timed as warm_pool_claim_create_viewport.

A create that asks for anything a pooled browser lacks (here a fingerprint `timezone`) takes the regular
path: its sandbox is made after its create began. No operator credential: Skip. No managed proxy for
the org here: the managed half is skipped and said so.
"""
import time

import gutil as g
from core import Fail, Skip, check
from checks_browsers import _Cdp, _operator_key, _resolves, browsers_on, failure_metric

SIZE_KEY, BUCKETS_KEY = "browsers.warm_pool_size", "browsers.warm_pool_buckets"
PLATFORM_KEY = "browsers.default_platform"
# One org's own size in its override entry, 0 to 64 (config.ts browserWarmPoolSizeFor).
OWN_SIZE_FIELD = "browserWarmPoolSize"
BUCKETS = "headless,headless:US,headless:restricted"
WAIT_S = 240
# Claims in a row right after their fills, each navigating at once (lane 2026-12-07: a plain claim 1.2 s
# after its fill's restore resolved no name; a fill now proves its browser resolves one first).
FRESH_CLAIMS = 5
_ENV = "grep -E '^PT_BROWSER_' /etc/pt-env | LC_ALL=C sort"
# Seed-free lines: the same for every browser of a kind and place (the rest is drawn from the seed).
_SAME_FOR_ALL = ("PT_BROWSER_START", "PT_BROWSER_SUM")


def _as(key):
    return {"Authorization": f"Bearer {key}"}


def _iso_ms(s):
    import datetime
    return datetime.datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp() * 1000


def _config(ctx, admin):
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", retry_503=False, headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:160]}")
    rows = {r.get("key"): r.get("value") for r in b.get("config") or [] if isinstance(r, dict)}
    if SIZE_KEY not in rows:
        raise Skip(f"{SIZE_KEY} is not a config key on this API: it has no browser warm pool")
    return rows


def _put(ctx, admin, key, value):
    code, b, _ = ctx.req("PUT", f"/internal/admin/config/{key}", {"value": value}, retry_503=False, headers=_as(admin))
    if code != 200:
        raise Fail(f"PUT /internal/admin/config/{key} {value!r} -> {code}: {str(b)[:160]}")


def _override(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, retry_503=False, headers=_as(admin))
    if code != 200 or not isinstance(b, dict) or not b.get("ok"):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def _sandbox_ids(ctx):
    code, b, _ = ctx.req("GET", "/v1/sandboxes?limit=500")
    rows = b if isinstance(b, list) else (b or {}).get("rows") or (b or {}).get("data") or (b or {}).get("sandboxes") or []
    if code != 200:
        raise Fail(f"GET /v1/sandboxes -> {code}: {str(b)[:160]}")
    return {r.get("id") for r in rows if isinstance(r, dict)}


def claimed_from_pool(browser_created_at, sandbox_created_at):
    """A claimed browser's sandbox was made by its fill, before the create began; a cold create's after."""
    return _iso_ms(sandbox_created_at) + 1000 < _iso_ms(browser_created_at)


def env_lines(out):
    return dict(line.split("=", 1) for line in out.splitlines() if "=" in line)


def camo_problems(a, b, cold):
    """Why two claimed browsers' fingerprints and a cold one's do not look like one distribution, or []."""
    out = []
    seeded = lambda e: {k: v for k, v in e.items() if k not in _SAME_FOR_ALL}  # noqa: E731
    if not seeded(a) or seeded(a) == seeded(b):
        out.append("two claimed browsers present the same fingerprint")
    if set(a) != set(cold):
        out.append(f"a claimed browser's fingerprint keys differ from a cold create's: {sorted(set(a) ^ set(cold))}")
    return out


def _create(ctx, body, name):
    t = time.monotonic()
    code, b, _ = ctx.req("POST", "/v1/browsers", {"name": name, "idle_timeout_minutes": 5, **body}, timeout=240, retry_503=False)
    ms = int((time.monotonic() - t) * 1000)
    if (code, (b or {}).get("code") if isinstance(b, dict) else None) in (
            (400, "residential_proxy_unavailable"), (402, "residential_proxy_requires_payment")):
        return None, ms
    if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
        raise Fail(f"create {name} -> {code}: {str(b)[:200]}")
    return b, ms


def _sandbox(ctx, sid):
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /v1/sandboxes/{sid} -> {code}: {str(b)[:160]}")
    return b


def _claim(ctx, body, name, made):
    """Creates until one is served from the pool (each cold one deleted), up to WAIT_S; the claimed
    browser, its create's ms, and whether its sandbox was in the org's list just before."""
    end = time.monotonic() + WAIT_S
    while True:
        before = _sandbox_ids(ctx)
        b, ms = _create(ctx, body, name)
        if b is None:
            return None, 0, False
        made.append(b["id"])
        s = _sandbox(ctx, b["sandbox_id"])
        if claimed_from_pool(b["created_at"], s.get("createdAt") or s.get("created_at")):
            return b, ms, b["sandbox_id"] in before
        ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)
        if time.monotonic() > end:
            raise Fail(f"no create of {body} was served from the warm pool within {WAIT_S} s of turning it on")
        time.sleep(5)


def _claim_captcha(ctx, made):
    """A create with the built-in CAPTCHA solving served from the pool, and its create's ms; (None, 0)
    when this API cannot solve (no solver set up, or the global switch off): said so, not failed."""
    end = time.monotonic() + WAIT_S
    while True:
        t = time.monotonic()
        code, b, _ = ctx.req("POST", "/v1/browsers", {"name": "giga-warm-pool-captcha", "idle_timeout_minutes": 5,
                                                      "captcha": {"solve": "auto"}}, timeout=240, retry_503=False)
        ms = int((time.monotonic() - t) * 1000)
        why = (b or {}).get("code") if isinstance(b, dict) else None
        if (code, why) in ((503, "captcha_solving_unavailable"), (403, "captcha_solving_not_enabled")):
            ctx.note(f"no CAPTCHA solving on this API ({why}): the captcha claim is not checked")
            return None, 0
        if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
            raise Fail(f"create with captcha -> {code}: {str(b)[:200]}")
        made.append(b["id"])
        s = _sandbox(ctx, b["sandbox_id"])
        if claimed_from_pool(b["created_at"], s.get("createdAt") or s.get("created_at")):
            return b, ms
        ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)
        if time.monotonic() > end:
            raise Fail(f"no create with captcha settings was served from the warm pool within {WAIT_S} s")
        time.sleep(5)


def _page_sizes(url):
    """[innerWidth, innerHeight] of the page open at the claim and of a new tab, over CDP."""
    expr = "[innerWidth, innerHeight]"
    cdp = _Cdp(url)
    try:
        out = []
        pages = [t for t in ((cdp.call("Target.getTargets") or {}).get("targetInfos") or []) if t.get("type") == "page"]
        new = (cdp.call("Target.createTarget", {"url": "about:blank"}) or {}).get("targetId")
        for tid in ([pages[0]["targetId"]] if pages else []) + ([new] if new else []):
            ses = (cdp.call("Target.attachToTarget", {"targetId": tid, "flatten": True}) or {}).get("sessionId")
            r = ses and cdp.call("Runtime.evaluate", {"expression": expr, "returnByValue": True}, session=ses)
            out.append(((r or {}).get("result") or {}).get("value"))
        return out
    finally:
        cdp.close()


def _first_commit(url):
    """ms to CDP answering, then to a first navigation committed, on a new tab."""
    t = time.monotonic()
    cdp = _Cdp(url)
    try:
        tid = (cdp.call("Target.createTarget", {"url": "about:blank"}) or {}).get("targetId")
        cdp_ms = int((time.monotonic() - t) * 1000)
        ses = tid and (cdp.call("Target.attachToTarget", {"targetId": tid, "flatten": True}) or {}).get("sessionId")
        if not ses:
            raise Fail("could not open and attach a tab in the claimed browser")
        r = cdp.call("Page.navigate", {"url": "https://example.com/"}, session=ses, timeout=60, error=True)
        if not r or r.get("error") or r.get("errorText"):
            raise Fail(f"the claimed browser's first navigation failed: {str(r)[:160]}")
        return cdp_ms, int((time.monotonic() - t) * 1000)
    finally:
        cdp.close()


def _page_zone(url):
    """The time zone a page of the browser reads (Intl), over CDP."""
    cdp = _Cdp(url)
    try:
        tid = (cdp.call("Target.createTarget", {"url": "about:blank"}) or {}).get("targetId")
        ses = tid and (cdp.call("Target.attachToTarget", {"targetId": tid, "flatten": True}) or {}).get("sessionId")
        r = ses and cdp.call("Runtime.evaluate", {"expression": "Intl.DateTimeFormat().resolvedOptions().timeZone", "returnByValue": True}, session=ses)
        return ((r or {}).get("result") or {}).get("value")
    finally:
        cdp.close()


@check("browsers.warm_pool", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_warm_pool(ctx):
    """A granted org's plain create is served from its warm pool: fast, hidden before, never reused, fingerprints as cold."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target: the warm pool is turned on per org by an override")
    with browsers_on(ctx), failure_metric(ctx):
        org = (ctx.req("GET", "/v1/me")[1] or {}).get("orgId")
        if not org:
            raise Fail("GET /v1/me named no orgId")
        old = _config(ctx, admin)
        made = []
        r = _override(ctx, admin, org, {"set": {"browserWarmPool": True, "captchaSolving": True}})
        old_grant = (r.get("old") or {}).get("browserWarmPool")
        old_captcha = (r.get("old") or {}).get("captchaSolving")
        try:
            _put(ctx, admin, BUCKETS_KEY, BUCKETS)
            _put(ctx, admin, SIZE_KEY, 1)

            a, ms, listed = _claim(ctx, {}, "giga-warm-pool-a", made)
            if listed:
                raise Fail(f"the pooled sandbox {a['sandbox_id']} was in the org's sandbox list before its claim")
            ctx.time("warm_pool_claim_create", ms)
            if not _resolves(a["cdp_url"]):
                raise Skip("the browser's preview host does not resolve from this runner")
            cdp_ms, commit_ms = _first_commit(a["cdp_url"])
            ctx.time("warm_pool_claim_cdp", ms + cdp_ms)
            ctx.time("warm_pool_claim_commit", ms + commit_ms)
            env_a = env_lines(ctx.exec(a["sandbox_id"], _ENV, timeout_ms=20000)[0])

            # Fresh claims: with a pool of one, each is the fill made after the claim before it, taken as soon
            # as it is claimable, and its first navigation runs at once: it must resolve the name.
            ages = []
            for k in range(FRESH_CLAIMS):
                f, fms, _ = _claim(ctx, {}, f"giga-warm-pool-fresh-{k}", made)
                fs = _sandbox(ctx, f["sandbox_id"])
                ages.append(int(_iso_ms(f["created_at"]) - _iso_ms(fs.get("createdAt") or fs.get("created_at"))))
                _, fcommit = _first_commit(f["cdp_url"])
                ctx.time("warm_pool_fresh_claim_commit", fms + fcommit)
                ctx.req("DELETE", f"/v1/browsers/{f['id']}", timeout=120)
            ctx.note(f"{FRESH_CLAIMS} claims right after their fills (sandbox age at the claim, ms: {ages}) all navigated")

            b, _, _ = _claim(ctx, {}, "giga-warm-pool-b", made)
            if b["sandbox_id"] == a["sandbox_id"] or b["id"] == a["id"]:
                raise Fail(f"two claims got the same browser: {a['id']} {a['sandbox_id']}")
            env_b = env_lines(ctx.exec(b["sandbox_id"], _ENV, timeout_ms=20000)[0])

            # A timezone of the caller's is another browser than any pooled one: the regular path.
            cold, _ = _create(ctx, {"fingerprint": {"timezone": "America/New_York"}}, "giga-warm-pool-cold")
            made.append(cold["id"])
            cs = _sandbox(ctx, cold["sandbox_id"])
            if claimed_from_pool(cold["created_at"], cs.get("createdAt") or cs.get("created_at")):
                raise Fail("a create with a fingerprint timezone was served from the pool")
            env_cold = env_lines(ctx.exec(cold["sandbox_id"], _ENV, timeout_ms=20000)[0])
            problems = camo_problems(env_a, env_b, env_cold)
            if problems:
                raise Fail("; ".join(problems))

            # Deleted, a claimed browser's sandbox is gone: it never goes back to a pool.
            code, _, _ = ctx.req("DELETE", f"/v1/browsers/{a['id']}", timeout=120)
            if code >= 300:
                raise Fail(f"DELETE claimed browser -> {code}")
            gone = _sandbox(ctx, a["sandbox_id"]) if ctx.req("GET", f"/v1/sandboxes/{a['sandbox_id']}")[0] == 200 else {"state": "deleted"}
            if gone.get("state") not in ("deleted", "stopping") and not gone.get("deletedAt"):
                raise Fail(f"a deleted claimed browser's sandbox is {gone.get('state')}")

            r, rms, _ = _claim(ctx, {"cdp_access": "restricted"}, "giga-warm-pool-restricted", made)
            ctx.time("warm_pool_claim_create_restricted", rms)
            if r.get("cdp_access") != "restricted":
                raise Fail(f"a restricted claim answered cdp_access={r.get('cdp_access')!r}")
            cdp = _Cdp(r["cdp_url"])
            try:
                reads = {m: cdp.call(m, error=True) for m in ("Storage.getCookies", "Network.getAllCookies")}
            finally:
                cdp.close()
            answered = [m for m, ans in reads.items() if not (isinstance(ans, dict) and ans.get("error"))]
            if answered:
                raise Fail(f"a claimed restricted browser answered {answered}: {str(reads)[:200]}")
            # And it works as a browser: a page of the public web commits through its restricted URL.
            _, rcommit = _first_commit(r["cdp_url"])
            ctx.time("warm_pool_claim_commit_restricted", rms + rcommit)

            # What a pooled browser already is: a fingerprint naming only the pool's platform is a claim.
            plat = old.get(PLATFORM_KEY) or "linux"
            plat = "mac" if plat == "macos" else plat
            f, fms, _ = _claim(ctx, {"fingerprint": {"platform": plat}}, "giga-warm-pool-fp", made)
            ctx.time("warm_pool_claim_create_fingerprint", fms)
            # The built-in CAPTCHA solving: installed at the claim, before the browser is handed out.
            c, cms = _claim_captcha(ctx, made)
            if c is not None:
                ctx.time("warm_pool_claim_create_captcha", cms)
                if (c.get("captcha") or {}).get("solve") != "auto":
                    raise Fail(f"a claimed browser with captcha settings reads captcha={c.get('captcha')!r}")

            # A viewport: the claimed browser's windows are sized to it before the hand-out, the open page's
            # and every new one's, as a cold create with this viewport opens them.
            vp = {"width": 1024, "height": 640}
            w, wms, _ = _claim(ctx, {"viewport": vp}, "giga-warm-pool-viewport", made)
            ctx.time("warm_pool_claim_create_viewport", wms)
            if w.get("viewport") != vp:
                raise Fail(f"a claimed browser with a viewport reads viewport={w.get('viewport')!r}")
            sizes = _page_sizes(w["cdp_url"])
            if len(sizes) < 2 or any(x != [vp["width"], vp["height"]] for x in sizes):
                raise Fail(f"a claimed browser's pages read {sizes} (the open one, a new tab), not the viewport {vp}")

            m, mms, _ = _claim(ctx, {"proxy": {"type": "managed", "country": "US"}}, "giga-warm-pool-us", made)
            if m is None:
                ctx.note("no managed proxy for this org here: the managed bucket is not checked")
            else:
                ctx.time("warm_pool_claim_create_managed", mms)
                tz = (m.get("proxy") or {}).get("timezone")
                if not (m.get("proxy") or {}).get("exit_ip"):
                    raise Fail(f"a claimed managed browser carries no checked exit: {m.get('proxy')}")
                page = _page_zone(m["cdp_url"])
                if tz and page != tz:
                    raise Fail(f"a claimed managed browser's page reads the zone {page!r}, not its exit's {tz!r}")
        finally:
            for bid in made:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
            for key, value in ((SIZE_KEY, old.get(SIZE_KEY, 0)), (BUCKETS_KEY, old.get(BUCKETS_KEY))):
                if value is not None:
                    try:
                        _put(ctx, admin, key, value)
                    except Fail as e:
                        ctx.note(f"{key} was not restored: {e}")
            for field, was in (("browserWarmPool", old_grant), ("captchaSolving", old_captcha)):
                patch = {"set": {field: was}} if isinstance(was, bool) else {"unset": [field]}
                try:
                    _override(ctx, admin, org, patch)
                except Fail as e:
                    ctx.note(f"the org override {field} was not restored: {e}")


@check("browsers.warm_pool_switch", "browsers", kind="correctness", cost="light", serial=True)
def browsers_warm_pool_switch(ctx):
    """The warm pool's switches: the org grant browserWarmPool, browsers.warm_pool_size and the org's own browserWarmPoolSize, each validated and put back."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target: the warm pool is turned on per org by an override")
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: {str(me)[:160]}")
    # The grant first: an API without the warm pool refuses the field (400, not patchable).
    r = _override(ctx, admin, org, {"set": {"browserWarmPool": True}})
    old_grant = (r.get("old") or {}).get("browserWarmPool")
    old = None
    # Whether the check set the org's own size, and what the org had before.
    own_set = [False, None]
    try:
        old = _config(ctx, admin)
        if (r.get("entry") or {}).get("browserWarmPool") is not True:
            raise Fail(f"the org's override entry does not read browserWarmPool true after the PATCH: {str(r.get('entry'))[:200]}")
        code, bad, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", {"set": {"browserWarmPool": "yes"}},
                               retry_503=False, headers=_as(admin))
        if code != 400:
            raise Fail(f"a non-boolean browserWarmPool was not refused: {code} {str(bad)[:200]}")
        for bad_size in (9, 1.5, -1):
            code, b, _ = ctx.req("PUT", f"/internal/admin/config/{SIZE_KEY}", {"value": bad_size}, retry_503=False, headers=_as(admin))
            if code != 400:
                raise Fail(f"{SIZE_KEY} = {bad_size} was not refused: {code} {str(b)[:160]}")
        code, b, _ = ctx.req("PUT", f"/internal/admin/config/{BUCKETS_KEY}", {"value": "headless,sideways:US"}, retry_503=False, headers=_as(admin))
        if code != 400:
            raise Fail(f"{BUCKETS_KEY} with an unknown kind was not refused: {code} {str(b)[:160]}")
        _put(ctx, admin, SIZE_KEY, 2)
        if _config(ctx, admin).get(SIZE_KEY) != 2:
            raise Fail(f"{SIZE_KEY} does not read 2 after it was set")
        # The org's own size (an org that creates in bursts): 0 to 64, above the platform key's 8.
        for bad_own in (65, 2.5, -1, "26"):
            code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", {"set": {OWN_SIZE_FIELD: bad_own}},
                                 retry_503=False, headers=_as(admin))
            if code != 400:
                raise Fail(f"{OWN_SIZE_FIELD} = {bad_own!r} was not refused: {code} {str(b)[:160]}")
        own = _override(ctx, admin, org, {"set": {OWN_SIZE_FIELD: 26}})
        own_set[:] = [True, (own.get("old") or {}).get(OWN_SIZE_FIELD)]
        if (own.get("entry") or {}).get(OWN_SIZE_FIELD) != 26:
            raise Fail(f"the org's override entry does not read {OWN_SIZE_FIELD} 26 after the PATCH: {str(own.get('entry'))[:200]}")
    finally:
        if old is not None:
            _put(ctx, admin, SIZE_KEY, old.get(SIZE_KEY, 0))
        patch = {"set": {"browserWarmPool": old_grant}} if isinstance(old_grant, bool) else {"unset": ["browserWarmPool"]}
        if own_set[0]:
            # Whatever the org had before this check, or nothing.
            if isinstance(own_set[1], int):
                patch.setdefault("set", {})[OWN_SIZE_FIELD] = own_set[1]
            else:
                patch.setdefault("unset", []).append(OWN_SIZE_FIELD)
        back = _override(ctx, admin, org, patch)
        if own_set[0] and (back.get("entry") or {}).get(OWN_SIZE_FIELD) != (own_set[1] if isinstance(own_set[1], int) else None):
            raise Fail(f"after the restore the org reads {OWN_SIZE_FIELD}={(back.get('entry') or {}).get(OWN_SIZE_FIELD)!r}, not {own_set[1]!r}")
        if (back.get("entry") or {}).get("browserWarmPool") != (old_grant if isinstance(old_grant, bool) else None):
            raise Fail(f"after the restore the org reads browserWarmPool={(back.get('entry') or {}).get('browserWarmPool')!r}, not {old_grant!r}")
