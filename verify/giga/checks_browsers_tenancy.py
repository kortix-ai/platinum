"""Browsers for a platform customer that runs all of its users under one organization: sealed
(non-exportable) profiles, and owner tags (metadata) with the metadata[key]=value list filters.

`browsers.profile_tenancy` makes no sandbox. A profile created sealed takes an upload but refuses
its state with 403 profile_sealed, to the run's key and, where the target gives one, to its operator
(admin) credential; an exportable profile sealed later does the same; neither can be made exportable
again (409 profile_sealed); its owner can delete it. Metadata reads back, a malformed tag or filter
is a 400, and GET /v1/browsers/profiles?metadata[...] lists exactly the tagged profiles, page by page.

`browsers.tenancy` starts a browser from a sealed profile: it is running, save-profile into the
profile answers 200, and the state still refuses a download. The browser's tags read back, and
GET /v1/browsers?metadata[...] lists exactly that browser.
"""
import os
import urllib.parse

from checks_browsers import _create_running, _operator_key, browsers_on, failure_metric
from core import Fail, check

_STATE = {
    "cookies": [{"name": "giga_sid", "value": "s-tenancy", "domain": "tenancy.giga.example", "path": "/", "expires": -1,
                 "httpOnly": True, "secure": True, "sameSite": "Lax"}],
    "origins": [{"origin": "https://tenancy.giga.example", "localStorage": [{"name": "giga_token", "value": "t-tenancy"}]}],
}


def _q(match):
    return urllib.parse.urlencode({f"metadata[{k}]": v for k, v in match.items()})


def _ids(ctx, path, match, extra=""):
    code, b, _ = ctx.req("GET", f"{path}?{_q(match)}{extra}")
    if code != 200 or not isinstance(b, dict) or not isinstance(b.get("rows"), list):
        raise Fail(f"GET {path} filtered -> {code}: {str(b)[:200]}")
    return b


def _refuses_download(ctx, pid, who, headers=None):
    code, b, _ = ctx.req("GET", f"/v1/browsers/profiles/{pid}/state", retry_503=False, headers=headers)
    leaked = code == 200 or "s-tenancy" in str(b) or "t-tenancy" in str(b)
    if leaked or code != 403 or not isinstance(b, dict) or b.get("code") != "profile_sealed":
        raise Fail(f"download of a sealed profile with {who} -> {code}: {str(b)[:160] if not leaked else 'the state'}")


@check("browsers.profile_tenancy", "browsers", kind="correctness", cost="light", serial=True)
def browsers_profile_tenancy(ctx):
    """A sealed profile refuses its state to every key and stays sealed; metadata[k]=v lists exactly the tagged profiles."""
    # Profiles need no browser, so no browser template either.
    with browsers_on(ctx, template=False), failure_metric(ctx):
        _profile_tenancy(ctx)


def _profile_tenancy(ctx):
    tag = os.urandom(4).hex()
    made = []
    try:
        code, sealed, _ = ctx.req("POST", "/v1/browsers/profiles",
                                  {"name": f"giga-{tag}-sealed", "exportable": False, "metadata": {"giga_run": tag, "owner": "u1"}})
        if code != 201 or not isinstance(sealed, dict) or sealed.get("exportable") is not False:
            raise Fail(f"create a sealed profile -> {code}: {str(sealed)[:200]}")
        made.append(sealed["id"])
        if sealed.get("metadata") != {"giga_run": tag, "owner": "u1"}:
            raise Fail(f"the profile's metadata reads {sealed.get('metadata')!r}")
        code, p, _ = ctx.req("PUT", f"/v1/browsers/profiles/{sealed['id']}/state", _STATE)
        if code != 200 or p.get("cookie_count") != 1:
            raise Fail(f"upload into a sealed profile -> {code}: {str(p)[:200]}")

        refused = ["the run's key"]
        _refuses_download(ctx, sealed["id"], "the run's key")
        key = _operator_key(ctx)
        if key:
            _refuses_download(ctx, sealed["id"], "the operator credential", headers={"Authorization": f"Bearer {key}"})
            refused.append("the operator credential")
        ctx.metric("sealed_download_refused_for", refused)

        code, b, _ = ctx.req("PATCH", f"/v1/browsers/profiles/{sealed['id']}", {"exportable": True}, retry_503=False)
        if code != 409 or b.get("code") != "profile_sealed":
            raise Fail(f"unseal -> {code}: {str(b)[:160]}")

        # An exportable profile, sealed later, gives up its state until then and never after.
        code, later, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": f"giga-{tag}-later", "metadata": {"giga_run": tag, "owner": "u2"}})
        if code != 201 or later.get("exportable") is not True:
            raise Fail(f"create an exportable profile -> {code}: {str(later)[:200]}")
        made.append(later["id"])
        ctx.req("PUT", f"/v1/browsers/profiles/{later['id']}/state", _STATE)
        code, s, _ = ctx.req("GET", f"/v1/browsers/profiles/{later['id']}/state")
        if code != 200 or s != _STATE:
            raise Fail(f"download of an exportable profile -> {code}")
        code, b, _ = ctx.req("PATCH", f"/v1/browsers/profiles/{later['id']}", {"exportable": False})
        if code != 200 or b.get("exportable") is not False:
            raise Fail(f"seal -> {code}: {str(b)[:160]}")
        _refuses_download(ctx, later["id"], "the run's key, after the seal")

        code, b, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": f"giga-{tag}-bad", "metadata": {"a b": "x"}}, retry_503=False)
        if code != 400:
            raise Fail(f"a malformed metadata key -> {code}: {str(b)[:160]}")
        code, third, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": f"giga-{tag}-u1b", "metadata": {"giga_run": tag, "owner": "u1"}})
        if code != 201:
            raise Fail(f"create a third profile -> {code}: {str(third)[:160]}")
        made.append(third["id"])

        want = sorted([sealed["id"], third["id"]])
        got = _ids(ctx, "/v1/browsers/profiles", {"giga_run": tag, "owner": "u1"})
        if got.get("total") != 2 or sorted(r["id"] for r in got["rows"]) != want:
            raise Fail(f"metadata[owner]=u1 listed {[r['id'] for r in got['rows']]} of total {got.get('total')}, want {want}")
        one = _ids(ctx, "/v1/browsers/profiles", {"giga_run": tag, "owner": "u1"}, "&limit=1")
        two = _ids(ctx, "/v1/browsers/profiles", {"giga_run": tag, "owner": "u1"}, "&limit=1&offset=1")
        if [len(one["rows"]), one["has_more"], len(two["rows"]), two["has_more"]] != [1, True, 1, False] \
                or sorted([one["rows"][0]["id"], two["rows"][0]["id"]]) != want:
            raise Fail("the filtered list does not page through exactly the tagged profiles")
        code, b, _ = ctx.req("GET", "/v1/browsers/profiles?metadata=u1", retry_503=False)
        if code != 400:
            raise Fail(f"a malformed filter -> {code}: {str(b)[:160]}")
        ctx.metric("filtered_profiles", got.get("total"))
    finally:
        for pid in made:
            ctx.req("DELETE", f"/v1/browsers/profiles/{pid}")
    for pid in made:
        code, _, _ = ctx.req("GET", f"/v1/browsers/profiles/{pid}")
        if code != 404:
            raise Fail(f"a deleted profile still reads ({code})")


@check("browsers.tenancy", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_tenancy(ctx):
    """A browser starts from a sealed profile and saves into it, which still refuses a download; metadata[k]=v lists it."""
    with browsers_on(ctx), failure_metric(ctx):
        _tenancy(ctx)


def _tenancy(ctx):
    tag = os.urandom(4).hex()
    code, p, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": f"giga-{tag}-sealed", "exportable": False})
    if code != 201 or p.get("exportable") is not False:
        raise Fail(f"create a sealed profile -> {code}: {str(p)[:200]}")
    pid = p["id"]
    bid = None
    try:
        code, p, _ = ctx.req("PUT", f"/v1/browsers/profiles/{pid}/state", _STATE)
        if code != 200:
            raise Fail(f"upload into a sealed profile -> {code}: {str(p)[:200]}")
        bid, _, _ = _create_running(ctx, {"profile_id": pid, "metadata": {"giga_run": tag, "owner": "u1"}})
        code, b, _ = ctx.req("GET", f"/v1/browsers/{bid}")
        if code != 200 or b.get("metadata") != {"giga_run": tag, "owner": "u1"}:
            raise Fail(f"the browser's metadata reads {b.get('metadata') if isinstance(b, dict) else b!r}")
        got = _ids(ctx, "/v1/browsers", {"giga_run": tag, "owner": "u1"})
        if got.get("total") != 1 or [r["id"] for r in got["rows"]] != [bid]:
            raise Fail(f"metadata[owner]=u1 listed {[r['id'] for r in got['rows']]} of total {got.get('total')}, want [{bid}]")
        if _ids(ctx, "/v1/browsers", {"giga_run": tag, "owner": "u2"}).get("total") != 0:
            raise Fail("metadata[owner]=u2 lists the u1 browser")

        code, s, _ = ctx.req("POST", f"/v1/browsers/{bid}/save-profile", {"profile_id": pid}, timeout=120)
        if code != 200 or s.get("exportable") is not False or "https://tenancy.giga.example" not in (s.get("origins") or []):
            raise Fail(f"save-profile into a sealed profile -> {code}: {str(s)[:200]}")
        _refuses_download(ctx, pid, "the run's key, after a save")
        ctx.metric("sealed_profile_loaded_and_saved", True)
    finally:
        if bid:
            ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        ctx.req("DELETE", f"/v1/browsers/profiles/{pid}")
