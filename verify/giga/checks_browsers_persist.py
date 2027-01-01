"""Persist profiles and load-profile: a saved profile as a browser's identity that it keeps up to date.

`browsers.profile_persist_contract` makes no browser: `persist` without `profile_id` is a 400 that says
so, `persist` with an unknown profile a 404, load-profile into an unknown browser a 404 and without
`profile_id` a 400, and browser reads carry `persist`, `profile_id` and `last_persist_error`.

`browsers.profile_persist` makes a storage-state profile and a browser that persists into it. The
browser holds the profile: a second persist create, and a load-profile of the profile into another
running browser, are refused with profile_in_use naming it, and `persist` without `profile_id` is a
400. A page stores a cookie and localStorage in it (served inside the guest by CDP's Fetch domain, so
no site is needed); the pause saves them into the profile first (last_persist_at set, the profile's
cookie count and origin). The persist browser refuses another profile with persist_profile_mismatch.
Deleting it releases the profile: the second browser, made without the profile, then gets the saved
state with load-profile (Chromium restarts on it), and a new persist create on it succeeds.
"""
import json
import os

from checks_browsers import _create_running, browsers_on, failure_metric
from checks_browsers_full_profile import ORIGIN, _drive
from core import Fail, check


@check("browsers.profile_persist_contract", "browsers", kind="correctness", cost="light", serial=True)
def browsers_profile_persist_contract(ctx):
    """persist and load-profile refuse what they must before any browser is made or touched."""
    with browsers_on(ctx, template=False), failure_metric(ctx):
        _profile_persist_contract(ctx)


def _profile_persist_contract(ctx):
    tag = os.urandom(4).hex()
    code, p, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": f"giga-{tag}-contract"})
    if code != 201:
        raise Fail(f"create a profile -> {code}: {str(p)[:200]}")
    try:
        code, r, _ = ctx.req("POST", "/v1/browsers", {"persist": True}, retry_503=False)
        if code != 400 or not isinstance(r, dict) or "persist: needs profile_id" not in str(r.get("error")):
            raise Fail(f"persist without profile_id -> {code}: {str(r)[:160]}")
        code, r, _ = ctx.req("POST", "/v1/browsers", {"persist": True, "profile_id": f"bpf_giga{tag}missing"}, retry_503=False)
        if code != 404 or not isinstance(r, dict) or r.get("code") != "not_found":
            raise Fail(f"persist with an unknown profile -> {code}: {str(r)[:160]}")
        code, r, _ = ctx.req("POST", f"/v1/browsers/brw_giga{tag}missing/load-profile", {"profile_id": p["id"]}, retry_503=False)
        if code != 404 or not isinstance(r, dict) or r.get("code") != "not_found":
            raise Fail(f"load-profile into an unknown browser -> {code}: {str(r)[:160]}")
        code, r, _ = ctx.req("POST", f"/v1/browsers/brw_giga{tag}missing/load-profile", {"profile": p["id"]}, retry_503=False)
        if code != 400 or not isinstance(r, dict) or r.get("code") != "bad_request":
            raise Fail(f"load-profile without profile_id -> {code}: {str(r)[:160]}")
        code, page, _ = ctx.req("GET", "/v1/browsers?limit=5")
        for row in (page or {}).get("rows", []) if code == 200 and isinstance(page, dict) else []:
            if "persist" not in row or "profile_id" not in row or "last_persist_error" not in row:
                raise Fail(f"a browser read lacks persist, profile_id or last_persist_error: {sorted(row)[:20]}")
    finally:
        ctx.req("DELETE", f"/v1/browsers/profiles/{p['id']}")


@check("browsers.profile_persist", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_profile_persist(ctx):
    """A persist browser is its profile's one writer and saves into it when paused; load-profile puts the profile into a running browser."""
    with browsers_on(ctx), failure_metric(ctx):
        _profile_persist(ctx)


def _profile_persist(ctx):
    tag = os.urandom(4).hex()
    profiles, made = [], []
    try:
        code, p, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": f"giga-{tag}-persist"})
        if code != 201:
            raise Fail(f"create a profile -> {code}: {str(p)[:200]}")
        pid = p["id"]
        profiles.append(pid)
        code, r, _ = ctx.req("POST", "/v1/browsers", {"persist": True}, retry_503=False)
        if code != 400 or not isinstance(r, dict) or r.get("code") != "bad_request":
            raise Fail(f"persist without profile_id -> {code}: {str(r)[:160]}")

        holder, sid, _ = _create_running(ctx, {"profile_id": pid, "persist": True})
        made.append(holder)
        code, b, _ = ctx.req("GET", f"/v1/browsers/{holder}")
        if code != 200 or b.get("persist") is not True or b.get("profile_id") != pid or b.get("last_persist_at") is not None:
            raise Fail(f"a persist browser reads {str({k: b.get(k) for k in ('persist', 'profile_id', 'last_persist_at')})}")
        code, r, _ = ctx.req("POST", "/v1/browsers", {"profile_id": pid, "persist": True}, timeout=240, retry_503=False)
        if isinstance(r, dict) and r.get("sandbox_id"):
            ctx.adopt(r["sandbox_id"])
            made.append(r.get("id"))
        if code != 409 or not isinstance(r, dict) or r.get("code") != "profile_in_use" or r.get("browser_id") != holder:
            raise Fail(f"a second persist create on the profile -> {code}: {str(r)[:200]}")

        if _drive(ctx, sid, "set") != "stored":
            raise Fail("the page could not store its sign-in")
        code, paused, _ = ctx.req("POST", f"/v1/browsers/{holder}/pause", {}, timeout=240)
        if code != 200 or paused.get("status") not in ("paused", "pausing") or not paused.get("last_persist_at") or paused.get("last_persist_error"):
            raise Fail(f"pause of a persist browser -> {code}: {str({k: paused.get(k) for k in ('status', 'last_persist_at', 'last_persist_error')})}")
        code, prof, _ = ctx.req("GET", f"/v1/browsers/profiles/{pid}")
        if code != 200 or prof.get("cookie_count", 0) < 1 or ORIGIN not in (prof.get("origins") or []):
            raise Fail(f"the pause did not save the browser into its profile: {str(prof)[:200]}")

        code, other, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": f"giga-{tag}-other"})
        if code != 201:
            raise Fail(f"create a second profile -> {code}")
        profiles.append(other["id"])
        code, r, _ = ctx.req("POST", f"/v1/browsers/{holder}/load-profile", {"profile_id": other["id"]})
        if code != 409 or not isinstance(r, dict) or r.get("code") != "persist_profile_mismatch":
            raise Fail(f"a persist browser loading another profile -> {code}: {str(r)[:160]}")

        # One browser per held profile: it does not load into a second one until its holder is deleted.
        reader, rsid, _ = _create_running(ctx)
        made.append(reader)
        code, r, _ = ctx.req("POST", f"/v1/browsers/{reader}/load-profile", {"profile_id": pid}, timeout=240)
        if code != 409 or not isinstance(r, dict) or r.get("code") != "profile_in_use" or r.get("browser_id") != holder:
            raise Fail(f"load-profile of a held profile into another browser -> {code}: {str(r)[:200]}")

        if ctx.req("DELETE", f"/v1/browsers/{holder}", timeout=240)[0] != 200:
            raise Fail("delete of the persist browser failed")
        made.remove(holder)
        code, loaded, _ = ctx.req("POST", f"/v1/browsers/{reader}/load-profile", {"profile_id": pid}, timeout=240)
        if code != 200 or loaded.get("id") != pid or loaded.get("chromium_restarted") is not True:
            raise Fail(f"load-profile -> {code}: {str(loaded)[:200]}")
        if "s-full" in json.dumps(loaded):
            raise Fail("a load-profile answer carries a stored value")
        got = _drive(ctx, rsid, "get")
        if got.get("cookie") != "giga_sid=s-full" or got.get("localStorage") != "l-full":
            raise Fail(f"after load-profile the browser reads {got}")
        nxt, _, _ = _create_running(ctx, {"profile_id": pid, "persist": True})
        made.append(nxt)
    finally:
        for b in made:
            if b:
                ctx.req("DELETE", f"/v1/browsers/{b}", timeout=240)
        for pid_ in profiles:
            ctx.req("DELETE", f"/v1/browsers/profiles/{pid_}")
