"""Browser profile accounts: a platform that runs one saved profile per user account names each by its
own account id (external_id), so a create retried after a lost answer finds the profile it made.

`browsers.profile_external_id` makes no sandbox. The feature is off unless the org has the
browserAccounts grant (limits.org_overrides[org].browserAccounts). Without it, every external_id input
is refused with 403 browser_accounts_not_enabled and nothing is made; the check then grants it with the
target's operator credential (meta.admin_key_file), waits for the config to reach every node, and puts
the grant back as it was. With it: a create names the profile after the id (201, created: true); the
same id again answers that profile as it is (200, created: false, nothing applied); five creates of one
new id at once answer one profile id, exactly one of them created; GET /v1/browsers/profiles?external_id=
lists exactly that profile; a PATCH to an id another profile holds is 409 external_id_taken naming it;
null clears it. No operator credential and no grant: Skip.

`browsers.profile_exclusive` starts real browsers, with the same grant: an exclusive create from a profile
holds it (the profile reads exclusive_browser_id), and a second create from it, exclusive or not, is 409
profile_in_use naming the holder. Once the holder is deleted the profile is free; its GET keeps answering
with usage.final turning true within FINAL_WAIT_S; the profile's usage (GET /v1/browsers/profiles/{id}/usage)
counts that browser and at least its egress bytes; and GET /v1/billing/events?include=browser names the
browser and its profile on its sandbox's charges when the feed has one (a charge settles some minutes after
it is metered, so a feed without one is noted, not failed).
"""
import concurrent.futures as cf
import os
import time
import urllib.parse

from checks_browsers import _create_running, _operator_key, browsers_on, failure_metric
from core import Fail, Skip, check

SETTLE_S = 60  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
FINAL_WAIT_S = 360  # usage.final: 2 min after the delete at the soonest, then a quiet meter and the compute close-out
OFF = "browser_accounts_not_enabled"


def _org(ctx):
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: {str(me)[:160]}")
    return org


def _lookup(ctx, xid):
    return ctx.req("GET", f"/v1/browsers/profiles?external_id={urllib.parse.quote(xid, safe='')}", retry_503=False)


def _grant(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{org}", body, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def _on_everywhere(ctx, probe):
    """The grant read as on by SETTLE_S, several answers in a row (several control-plane nodes)."""
    end, streak = time.monotonic() + SETTLE_S, 0
    while time.monotonic() < end:
        streak = streak + 1 if _lookup(ctx, probe)[0] == 200 else 0
        if streak >= 6:
            return
        time.sleep(1)
    raise Fail(f"GET /v1/browsers/profiles?external_id= still refused {SETTLE_S} s after the browserAccounts grant")


@check("browsers.profile_external_id", "browsers", kind="correctness", cost="light", serial=True)
def browsers_profile_external_id(ctx):
    """external_id: off without the grant; with it, an idempotent create, five racing creates make one profile, ?external_id= finds it, 409 external_id_taken."""
    with browsers_on(ctx, template=False), failure_metric(ctx):
        _external_id(ctx)


def _external_id(ctx):
    tag = os.urandom(4).hex()
    org = _org(ctx)
    admin = _operator_key(ctx)
    probe = f"giga-{tag}-probe"
    code, b, _ = _lookup(ctx, probe)
    granted_before = code == 200
    if not granted_before:
        if code != 403 or not isinstance(b, dict) or b.get("code") != OFF:
            raise Fail(f"GET ?external_id= without the grant -> {code}: {str(b)[:160]} (wanted 403 {OFF})")
        if not admin:
            raise Skip("this org has no browserAccounts grant and the target gives no operator credential "
                       "(meta.admin_key_file) to grant one for the check")
    made = []
    res = None
    try:
        if not granted_before:
            # The off contract: refused, nothing made.
            code, b, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": f"giga-{tag}-off", "external_id": f"giga-{tag}-off"}, retry_503=False)
            if isinstance(b, dict) and b.get("id"):
                made.append(b["id"])
            if code != 403 or not isinstance(b, dict) or b.get("code") != OFF:
                raise Fail(f"create with external_id without the grant -> {code}: {str(b)[:160]} (wanted 403 {OFF})")
            ctx.metric("refused_without_grant", True)
            res = _grant(ctx, admin, org, {"set": {"browserAccounts": True}})
            _on_everywhere(ctx, probe)

        xid = f"giga-{tag}:acct-1"
        t0 = time.monotonic()
        code, first, _ = ctx.req("POST", "/v1/browsers/profiles", {"external_id": xid, "exportable": False, "metadata": {"giga_run": tag}})
        ctx.time("create_with_external_id", (time.monotonic() - t0) * 1000)
        if code != 201 or not isinstance(first, dict) or not first.get("id"):
            raise Fail(f"create with external_id -> {code}: {str(first)[:200]}")
        made.append(first["id"])
        if [first.get("external_id"), first.get("name"), first.get("created"), first.get("exportable")] != [xid, xid, True, False]:
            raise Fail(f"the new profile reads {str(first)[:240]}")

        t0 = time.monotonic()
        code, again, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": f"giga-{tag}-other", "external_id": xid, "exportable": True})
        ctx.time("create_existing_external_id", (time.monotonic() - t0) * 1000)
        if code != 200 or not isinstance(again, dict) or again.get("id") != first["id"] or again.get("created") is not False \
                or again.get("name") != xid or again.get("exportable") is not False:
            raise Fail(f"the same external_id again -> {code}: {str(again)[:240]} (wanted 200, {first['id']} as it was, created: false)")

        burst = f"giga-{tag}:burst"
        with cf.ThreadPoolExecutor(5) as ex:
            answers = list(ex.map(lambda i: ctx.req("POST", "/v1/browsers/profiles", {"name": f"giga-{tag}-b{i}", "external_id": burst}), range(5)))
        ids = {b.get("id") for _, b, _ in answers if isinstance(b, dict) and b.get("id")}
        made.extend(sorted(ids))
        bad = [(c, str(b)[:100]) for c, b, _ in answers if c not in (200, 201)]
        if bad:
            raise Fail(f"{len(bad)} of 5 racing creates of one external_id failed: {bad[:2]}")
        created = sum(1 for _, b, _ in answers if isinstance(b, dict) and b.get("created") is True)
        if len(ids) != 1 or created != 1:
            raise Fail(f"5 racing creates of one external_id answered {len(ids)} profiles, {created} created (wanted 1 and 1): {sorted(ids)}")
        ctx.metric("racing_creates_answered_one_id", f"{sum(1 for _, b, _ in answers if b.get('id') in ids)}/5")

        code, page, _ = _lookup(ctx, xid)
        if code != 200 or page.get("total") != 1 or [r.get("id") for r in page.get("rows", [])] != [first["id"]]:
            raise Fail(f"?external_id= -> {code}: {str(page)[:200]} (wanted exactly {first['id']})")
        code, page, _ = _lookup(ctx, f"giga-{tag}:nobody")
        if code != 200 or page.get("total") != 0:
            raise Fail(f"?external_id= of no profile -> {code}: {str(page)[:160]}")

        bid = next(iter(ids))
        code, clash, _ = ctx.req("PATCH", f"/v1/browsers/profiles/{bid}", {"external_id": xid}, retry_503=False)
        if code != 409 or not isinstance(clash, dict) or clash.get("code") != "external_id_taken" or clash.get("profile_id") != first["id"]:
            raise Fail(f"PATCH to another profile's external_id -> {code}: {str(clash)[:200]} (wanted 409 external_id_taken, profile_id {first['id']})")
        code, cleared, _ = ctx.req("PATCH", f"/v1/browsers/profiles/{bid}", {"external_id": None})
        if code != 200 or cleared.get("external_id") is not None:
            raise Fail(f"PATCH external_id null -> {code}: {str(cleared)[:160]}")
        if _lookup(ctx, burst)[1].get("total") != 0:
            raise Fail("a cleared external_id still finds its profile")
    finally:
        for pid in made:
            with ctx.cleanup_phase():
                ctx.req("DELETE", f"/v1/browsers/profiles/{pid}")
        if res is not None:
            old = res.get("old") if isinstance(res.get("old"), dict) else None
            prev = (old or {}).get("browserAccounts")
            _grant(ctx, admin, org, {"unset": ["browserAccounts"]} if prev is None else {"set": {"browserAccounts": prev}})


def _granted(ctx, tag):
    """(admin, org, the PATCH answer or None when the org already had the grant). Skip without a way to grant."""
    org = _org(ctx)
    admin = _operator_key(ctx)
    probe = f"giga-{tag}-probe"
    if _lookup(ctx, probe)[0] == 200:
        return admin, org, None
    if not admin:
        raise Skip("this org has no browserAccounts grant and the target gives no operator credential "
                   "(meta.admin_key_file) to grant one for the check")
    res = _grant(ctx, admin, org, {"set": {"browserAccounts": True}})
    _on_everywhere(ctx, probe)
    return admin, org, res


@check("browsers.profile_exclusive", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_profile_exclusive(ctx):
    """exclusive: one browser holds a profile, a second create is 409 naming it, the delete frees it; usage.final turns true; the profile's usage counts it; include=browser names it."""
    with browsers_on(ctx), failure_metric(ctx):
        _exclusive(ctx)


def _exclusive(ctx):
    tag = os.urandom(4).hex()
    admin, org, res = _granted(ctx, tag)
    pid = None
    bid = None
    try:
        code, p, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": f"giga-{tag}-held", "exportable": False})
        if code != 201 or not isinstance(p, dict):
            raise Fail(f"create a profile -> {code}: {str(p)[:160]}")
        pid = p["id"]
        bid, sid, _ = _create_running(ctx, {"profile_id": pid, "exclusive": True, "metadata": {"giga_run": tag}})
        code, p, _ = ctx.req("GET", f"/v1/browsers/profiles/{pid}")
        if p.get("exclusive_browser_id") != bid:
            raise Fail(f"the held profile reads exclusive_browser_id {p.get('exclusive_browser_id')!r}, wanted {bid}")
        for body in ({"profile_id": pid, "exclusive": True}, {"profile_id": pid}):
            code, b, _ = ctx.req("POST", "/v1/browsers", body, timeout=60, retry_503=False)
            if isinstance(b, dict) and b.get("sandbox_id"):
                ctx.adopt(b["sandbox_id"])
            if code != 409 or not isinstance(b, dict) or b.get("code") != "profile_in_use" or b.get("browser_id") != bid:
                raise Fail(f"a second create from the held profile {body} -> {code}: {str(b)[:200]} (wanted 409 profile_in_use naming {bid})")
        code, _, _ = ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=90)
        if code != 200:
            raise Fail(f"DELETE the holder -> {code}")
        deleted_at = time.monotonic()
        code, p, _ = ctx.req("GET", f"/v1/browsers/profiles/{pid}")
        if p.get("exclusive_browser_id") is not None:
            raise Fail(f"after the holder's delete the profile reads exclusive_browser_id {p.get('exclusive_browser_id')!r}")

        final_s = None
        while time.monotonic() - deleted_at < FINAL_WAIT_S:
            code, b, _ = ctx.req("GET", f"/v1/browsers/{bid}")
            usage = (b or {}).get("usage") if isinstance(b, dict) else None
            if code != 200 or not isinstance(usage, dict) or "final" not in usage:
                raise Fail(f"GET a deleted browser -> {code}: usage {str(usage)[:160]} (wanted usage with final)")
            if usage["final"] is True:
                final_s = time.monotonic() - deleted_at
                break
            time.sleep(10)
        if final_s is None:
            raise Fail(f"usage.final still false {FINAL_WAIT_S} s after the delete")
        ctx.metric("usage_final_after_delete_s", round(final_s))

        # The profile's network use counts its deleted browser, and at least that browser's bytes.
        code, pu, _ = ctx.req("GET", f"/v1/browsers/profiles/{pid}/usage")
        if code != 200 or not isinstance(pu, dict) or pu.get("profile_id") != pid:
            raise Fail(f"GET /v1/browsers/profiles/{pid}/usage -> {code}: {str(pu)[:160]}")
        if not isinstance(pu.get("browsers"), int) or pu["browsers"] < 1:
            raise Fail(f"the profile's usage counts {pu.get('browsers')!r} browsers, wanted at least its deleted holder")
        for k in ("egress_bytes", "residential_bytes"):
            if not isinstance(pu.get(k), int) or pu[k] < int(usage.get(k) or 0):
                raise Fail(f"the profile's usage {k}={pu.get(k)!r} is less than its one browser's {usage.get(k)!r}")
        ctx.metric("profile_usage_browsers", pu["browsers"])

        code, feed, _ = ctx.req("GET", "/v1/billing/events?include=browser&limit=500")
        if code != 200 or not isinstance(feed, dict) or not isinstance(feed.get("events"), list):
            raise Fail(f"GET /v1/billing/events?include=browser -> {code}: {str(feed)[:160]}")
        named = [e for e in feed["events"] if e.get("sandbox_id") == sid]
        if any(e.get("browser") != {"id": bid, "metadata": {"giga_run": tag}, "profile_id": pid} for e in named):
            raise Fail(f"a charge of the browser's sandbox names {named[0].get('browser')!r}, wanted {bid} with its tags and profile {pid}")
        if not named:
            ctx.note("no settled charge of the browser's sandbox in the first page of the feed yet")
        ctx.metric("browser_charges_named", len(named))
        bid = None
    finally:
        if bid:
            with ctx.cleanup_phase():
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=90)
        if pid:
            with ctx.cleanup_phase():
                ctx.req("DELETE", f"/v1/browsers/profiles/{pid}")
        if res is not None:
            old = res.get("old") if isinstance(res.get("old"), dict) else None
            prev = (old or {}).get("browserAccounts")
            _grant(ctx, admin, org, {"unset": ["browserAccounts"]} if prev is None else {"set": {"browserAccounts": prev}})
