"""Browsers: start_url on create, and the guarded save-profile.

`browsers.start_url_contract` (light) makes no browser: a start_url that is not http(s) is a 400,
a restricted browser's start_url on a loopback or private address is a 400 naming the public web,
a well-formed start_url is taken by the body (a create refused for another field names that field),
a save-profile with a malformed guard (require_origins, min_cookies) is a 400, and one with a
well-formed guard gets past the body to the profile's lookup (404 for an unknown one).

`browsers.start_url_guarded_save` (heavy) creates a browser with start_url and asserts that its
start tab holds that page when the create answers. It sets a cookie for the page's origin, saves
the browser into a profile with require_origins naming that origin (saved), clears the browser's
cookies and saves again with the same guard: the save is refused with 409 profile_save_refused,
naming the origin, and the profile still holds what the first save wrote. A create whose
start_url does not resolve fails with 422 start_url_failed and leaves no running browser.
"""
import contextlib
import os
import urllib.parse

from checks_browsers import _Cdp, browsers_on, failure_metric
from core import Fail, check, clock

ORIGIN = "https://example.com"


@check("browsers.start_url_contract", "browsers", kind="correctness", cost="light", serial=True)
def browsers_start_url_contract(ctx):
    with browsers_on(ctx, template=False), failure_metric(ctx):
        for body, want in (({"start_url": "ftp://example.com/"}, "http"),
                           ({"start_url": "http://127.0.0.1:8080/", "cdp_access": "restricted"}, "public web"),
                           ({"start_url": "http://169.254.169.254/", "cdp_access": "restricted"}, "public web")):
            code, b, _ = ctx.req("POST", "/v1/browsers", body, retry_503=False)
            if code != 400 or want not in str((b or {}).get("error", "")):
                raise Fail(f"create {body} -> {code}: {str(b)[:200]} (want 400 naming {want!r})")
        # Taken by the body: refused for the other field, before anything is made.
        code, b, _ = ctx.req("POST", "/v1/browsers", {"start_url": "https://example.com/login", "idle_timeout_minutes": -1}, retry_503=False)
        if code != 400 or "start_url" in str((b or {}).get("error", "")) or "idle_timeout_minutes" not in str((b or {}).get("error", "")):
            raise Fail(f"create with a well-formed start_url and a bad idle_timeout_minutes -> {code}: {str(b)[:200]} "
                       "(want 400 naming idle_timeout_minutes only)")
        for guard in ({"require_origins": ["https://example.com/path"]}, {"require_origins": []}, {"min_cookies": 0}):
            code, b, _ = ctx.req("POST", "/v1/browsers/brw_00000000000000000000000000/save-profile",
                                 {"profile_id": "bpf_00000000000000000000000000", **guard}, retry_503=False)
            if code != 400:
                raise Fail(f"save-profile with guard {guard} -> {code}: {str(b)[:200]} (want 400)")
        guard = {"require_origins": ["https://example.com"], "min_cookies": 2}
        code, b, _ = ctx.req("POST", "/v1/browsers/brw_00000000000000000000000000/save-profile",
                             {"profile_id": "bpf_00000000000000000000000000", **guard}, retry_503=False)
        if code != 404:
            raise Fail(f"save-profile with a well-formed guard for an unknown profile -> {code}: {str(b)[:200]} (want 404: the guard is taken)")


def _page_urls(cdp):
    infos = (cdp.call("Target.getTargets") or {}).get("targetInfos") or []
    return [t.get("url", "") for t in infos if t.get("type") == "page"]


@check("browsers.start_url_guarded_save", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_start_url_guarded_save(ctx):
    with browsers_on(ctx), failure_metric(ctx):
        _start_url_guarded_save(ctx)


def _start_url_guarded_save(ctx):
    tag = os.urandom(4).hex()
    start = f"{ORIGIN}/?giga={tag}"
    pid = None
    made = []
    try:
        code, p, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": f"giga-start-{tag}"})
        if code != 201 or not str((p or {}).get("id", "")).startswith("bpf_"):
            raise Fail(f"create profile -> {code}: {str(p)[:200]}")
        pid = p["id"]

        ctx.reserve()
        t0 = clock()
        code, b, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-start-{tag}", "start_url": start},
                             timeout=240, retry_503=False)
        if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
            raise Fail(f"create with start_url -> {code}: {str(b)[:200]}")
        ctx.time("browser_create_start_url", (clock() - t0) * 1000)
        made.append(b["id"])
        if b.get("sandbox_id"):
            ctx.adopt(b["sandbox_id"])

        cdp = _Cdp(b["cdp_url"])
        try:
            urls = _page_urls(cdp)
            if start not in urls:
                raise Fail(f"the start tab is not on start_url when the create answered: pages {urls}")
            ok = cdp.call("Storage.setCookies", {"cookies": [
                {"name": "giga_sid", "value": tag, "domain": urllib.parse.urlparse(ORIGIN).hostname, "path": "/",
                 "secure": True, "httpOnly": True, "expires": 4102444800}]}, error=True)
            if ok is None or "error" in ok:
                raise Fail(f"Storage.setCookies -> {ok}")

            code, s, _ = ctx.req("POST", f"/v1/browsers/{b['id']}/save-profile",
                                 {"profile_id": pid, "require_origins": [ORIGIN]}, timeout=120)
            if code != 200 or (s or {}).get("cookie_count", 0) < 1:
                raise Fail(f"guarded save of a signed-in browser -> {code}: {str(s)[:200]}")
            code, good, _ = ctx.req("GET", f"/v1/browsers/profiles/{pid}/state")
            if code != 200 or not any(c.get("name") == "giga_sid" for c in (good or {}).get("cookies", [])):
                raise Fail(f"the saved profile lacks the cookie: {code}")

            # Signed out: every cookie gone. The guard refuses the save and the profile keeps its state.
            if cdp.call("Storage.clearCookies", error=True) is None:
                raise Fail("Storage.clearCookies got no answer")
        finally:
            cdp.close()
        code, r, _ = ctx.req("POST", f"/v1/browsers/{b['id']}/save-profile",
                             {"profile_id": pid, "require_origins": [ORIGIN]}, timeout=120)
        if code != 409 or (r or {}).get("code") != "profile_save_refused" or (r or {}).get("missing_origins") != [ORIGIN]:
            raise Fail(f"guarded save of a signed-out browser -> {code}: {str(r)[:200]} (want 409 profile_save_refused)")
        if tag in str(r):
            raise Fail("the refusal carries a cookie value")
        code, after, _ = ctx.req("GET", f"/v1/browsers/profiles/{pid}/state")
        if code != 200 or after != good:
            raise Fail("a refused guarded save changed the profile")

        # A start_url that does not resolve fails the create, and no browser is left running.
        ctx.reserve()
        code, bad, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-start-bad-{tag}", "start_url": "https://no-such-host.invalid/",
                                                        "metadata": {"giga_start_url": tag}}, timeout=240, retry_503=False)
        if code != 422 or (bad or {}).get("code") != "start_url_failed" or "net::ERR_NAME_NOT_RESOLVED" not in str(bad):
            raise Fail(f"create with an unresolvable start_url -> {code}: {str(bad)[:200]} (want 422 start_url_failed)")
        code, rows, _ = ctx.req("GET", "/v1/browsers?" + urllib.parse.urlencode({"metadata[giga_start_url]": tag}))
        live = [x for x in (rows or {}).get("rows", []) if x.get("status") not in ("failed", "deleted")]
        made += [x["id"] for x in (rows or {}).get("rows", [])]
        if live:
            raise Fail(f"a failed start_url create left a browser {live[0].get('status')}")
    finally:
        for bid in made:
            with contextlib.suppress(Exception):
                ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
        if pid:
            with contextlib.suppress(Exception):
                ctx.req("DELETE", f"/v1/browsers/profiles/{pid}")
