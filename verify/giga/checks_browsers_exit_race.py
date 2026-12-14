"""The exit race of a managed-proxy browser (apps/api/src/browsers/exitRace.ts, flags.browser_exit_race).

With the race on for the org (limits.org_overrides[org].browserExitRace, which the check sets with the
target's operator credential and puts back after), a managed-proxy create without a profile is given
the first of two residential sessions whose CONNECT + TLS through the exit finished: its sandbox
records the winner (metadata.residentialExitKey, 16 hex) and the race's end, its exit answers the
create's check (proxy.exit_ip), and a TLS handshake through it from the guest succeeds (timed as
exit_race_first_tls). A browser from a saved profile is never raced: the profile keeps its exit.
A target with no residential provider, or an org that may not use it, skips.

`browsers.exit_race_switch` makes no sandbox: it is the per-org switch an operator turns the race on
with for one org (the Kortix enable call). With the target's operator credential it sets
limits.org_overrides[org].browserExitRace to true and reads it back from the answer's entry, sees a
value that is not a boolean refused with 400 (the field is a validated switch, not free JSON), and
puts the org's value back as it was. Before this feature the field was not patchable: the first
PATCH answered 400. No operator credential: Skip.
"""
import re
import time

import gutil as g
from core import Fail, Skip, check
from checks_browsers import _operator_key, browsers_on, failure_metric

_KEY = re.compile(r"^[0-9a-f]{16}$")
# From the guest: CONNECT + TLS through its exit, as Chromium's first connection, then nothing.
_PROBE_JS = ("const t=require('tls');const a=Date.now();const s=t.connect({host:'ipinfo.io',port:443,servername:'ipinfo.io'});"
             "s.setTimeout(15000,()=>{console.log('timeout');process.exit(0)});"
             "s.on('secureConnect',()=>{console.log(Date.now()-a);process.exit(0)});s.on('error',e=>{console.log('error '+e.code);process.exit(0)});")


def _metadata(ctx, sid):
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /v1/sandboxes/{sid} -> {code}: {str(b)[:160]}")
    return b.get("metadata") or {}


def _settled(ctx, sid, timeout=10):
    """The sandbox's metadata once its race is over (residentialExitRaceUntil gone or 0)."""
    end = time.monotonic() + timeout
    while True:
        m = _metadata(ctx, sid)
        if not m.get("residentialExitRaceUntil"):
            return m
        if time.monotonic() > end:
            raise Fail(f"the exit race of {sid} is still open {timeout} s after the create answered: {m.get('residentialExitRaceUntil')}")
        time.sleep(0.5)


def _managed(ctx, name, **extra):
    code, b, ms = ctx.req("POST", "/v1/browsers", {"name": name, "proxy": {"type": "managed", "country": "US"}, **extra},
                          timeout=240, retry_503=False)
    if (code, (b or {}).get("code") if isinstance(b, dict) else None) in (
            (400, "residential_proxy_unavailable"), (402, "residential_proxy_requires_payment")):
        raise Skip(f"no managed proxy for this org here: {code} {b.get('code')}")
    if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
        raise Fail(f"managed create ({name}) -> {code}: {str(b)[:200]}")
    return b, ms


@check("browsers.exit_race", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_exit_race(ctx):
    """A managed-proxy browser gets the exit that won its race, recorded on its sandbox; a profile's does not."""
    from checks_load_cp import admin_req
    if not g.admin_token(ctx):
        raise Skip("no operator credential for this target: the exit race is turned on per org by an override")
    with browsers_on(ctx), failure_metric(ctx):
        org = (ctx.req("GET", "/v1/me")[1] or {}).get("orgId")
        if not org:
            raise Fail("GET /v1/me named no orgId")
        r = admin_req(ctx, "PATCH", f"/internal/admin/org-overrides/{g.q(org)}", {"set": {"browserExitRace": True}})
        if not isinstance(r, dict) or not r.get("ok"):
            raise Fail(f"PATCH org-overrides browserExitRace=true -> {str(r)[:200]}")
        old = (r.get("old") or {}).get("browserExitRace")
        made, profile = [], None
        try:
            b, ms = _managed(ctx, "giga-exit-race")
            made.append(b["id"])
            ctx.time("exit_race_create", ms)
            sid = b["sandbox_id"]
            m = _settled(ctx, sid)
            key = m.get("residentialExitKey")
            if not isinstance(key, str) or not _KEY.match(key):
                raise Fail(f"the browser's sandbox records no race winner: residentialExitKey={key!r}")
            if not (b.get("proxy") or {}).get("exit_ip"):
                raise Fail(f"the create's exit check through the winning session saw no exit IP: {b.get('proxy')}")
            out = ctx.exec(sid, f"node -e \"{_PROBE_JS}\"", timeout_ms=30000, check_rc=False)[0].strip().splitlines()
            took = out[-1] if out else ""
            if not took.isdigit():
                raise Fail(f"a TLS handshake through the browser's exit failed: {took!r}")
            ctx.time("exit_race_first_tls", int(took))
            ctx.metric("exit_race_provider", m.get("residentialProvider"))

            # A saved profile keeps its own exit: never raced.
            code, p, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": f"giga-exit-race-{int(time.time())}"})
            if code != 201 or not isinstance(p, dict) or not p.get("id"):
                raise Fail(f"POST /v1/browsers/profiles -> {code}: {str(p)[:160]}")
            profile = p["id"]
            state = {"cookies": [{"name": "giga", "value": "1", "domain": ".example.com", "path": "/", "expires": int(time.time()) + 86400,
                                  "httpOnly": False, "secure": True, "sameSite": "Lax"}], "origins": []}
            code, s, _ = ctx.req("PUT", f"/v1/browsers/profiles/{profile}/state", state)
            if code >= 300:
                raise Fail(f"PUT profile state -> {code}: {str(s)[:160]}")
            pb, _ = _managed(ctx, "giga-exit-race-profile", profile_id=profile)
            made.append(pb["id"])
            pm = _metadata(ctx, pb["sandbox_id"])
            if pm.get("residentialExitKey") or pm.get("residentialExitRaceUntil"):
                raise Fail(f"a profile's browser was raced: {({k: pm.get(k) for k in ('residentialExitKey', 'residentialExitRaceUntil')})}")
        finally:
            for bid in made:
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
            if profile:
                ctx.req("DELETE", f"/v1/browsers/profiles/{profile}", timeout=60)
            patch = {"set": {"browserExitRace": old}} if isinstance(old, bool) else {"unset": ["browserExitRace"]}
            back = admin_req(ctx, "PATCH", f"/internal/admin/org-overrides/{g.q(org)}", patch)
            if not isinstance(back, dict) or not back.get("ok"):
                ctx.note(f"the org override browserExitRace was not restored: {str(back)[:200]}")


def _patch(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    return code, b if isinstance(b, dict) else {"raw": str(b)[:200]}


@check("browsers.exit_race_switch", "browsers", kind="correctness", cost="light", serial=True)
def browsers_exit_race_switch(ctx):
    """The exit race's per-org switch: browserExitRace is set and read back, a non-boolean is refused, the old value comes back."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target: the exit race is turned on per org by an override")
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: {str(me)[:160]}")
    code, r = _patch(ctx, admin, org, {"set": {"browserExitRace": True}})
    if code != 200 or not r.get("ok"):
        raise Fail(f"PATCH org-overrides {{set: {{browserExitRace: true}}}} -> {code}: {str(r)[:200]}")
    old = (r.get("old") or {}).get("browserExitRace")
    try:
        if (r.get("entry") or {}).get("browserExitRace") is not True:
            raise Fail(f"the org's override entry does not read browserExitRace true after the PATCH: {str(r.get('entry'))[:200]}")
        code, bad = _patch(ctx, admin, org, {"set": {"browserExitRace": "yes"}})
        if code != 400:
            raise Fail(f"a non-boolean browserExitRace was not refused: {code} {str(bad)[:200]}")
    finally:
        patch = {"set": {"browserExitRace": old}} if isinstance(old, bool) else {"unset": ["browserExitRace"]}
        code, back = _patch(ctx, admin, org, patch)
        if code != 200 or not back.get("ok"):
            raise Fail(f"the org override browserExitRace was not restored: {code} {str(back)[:200]}")
        if (back.get("entry") or {}).get("browserExitRace") != (old if isinstance(old, bool) else None):
            raise Fail(f"after the restore the org reads browserExitRace={(back.get('entry') or {}).get('browserExitRace')!r}, not {old!r}")
