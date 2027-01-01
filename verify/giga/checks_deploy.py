"""Deploy to Platinum, end to end: GET /v1/deploy/plan reads a public repository's
platinum.json (this repository's own fixture, verify/giga/fixtures/deploy-button)
without a key, and the plan's requests, sent as the /deploy page and `pt deploy`
send them, start the app behind a private link whose process holds the key as a
placeholder, never the value."""
from __future__ import annotations

import os
import re
import secrets as pysecrets
import time
import urllib.error
import urllib.parse
import urllib.request

import gutil as g
from checks_deep_account import TMP, Undo, call, expect, has_code, hide, mutating
from core import Fail, Skip, check

# GIGA_DEPLOY_REF: the branch that holds the fixture, before it is on main.
REPO, DIR, REF = "kortix-ai/platinum", "verify/giga/fixtures/deploy-button", os.environ.get("GIGA_DEPLOY_REF", "main")
PLACEHOLDER = re.compile(r"^pt_secret_[0-9A-HJKMNP-TV-Z]{26}$")


def fetch(url, timeout=30):
    """(status, body text) of a plain GET, as a browser opening the link."""
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "giga-eval/1"}), timeout=timeout) as r:
            return r.status, r.read(4000).decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, ""
    except Exception as e:  # noqa: BLE001
        return 0, str(e)[:200]


@check("deploy.button_runs_repo", "deploy", kind="correctness", cost="heavy")
def button_runs_repo(ctx):
    """The plan of a repository with a platinum.json is answered without a key, at
    a commit, with the manifest's image, command, size, sleep and key hosts in the
    create body; a repository without one is 404 manifest_missing and a bad name
    400 invalid_repo. Sending the plan (secret in placeholder mode, create with
    an Idempotency-Key, expose) gives a running sandbox whose private link serves
    the app; the link without its token does not; the app's process sees the
    manifest's env and the key as pt_secret_…, never the value."""
    mutating(ctx)
    q = urllib.parse.urlencode({"repo": REPO, "ref": REF, "dir": DIR})
    code, plan, ms = call(ctx, "GET", f"/v1/deploy/plan?{q}", key=False)
    if code == 502 and has_code(plan) and plan["code"] == "github_unreachable":
        raise Skip(f"GitHub could not be reached from this deployment: {plan.get('error')}")
    expect(code, plan, 200, "GET /v1/deploy/plan without a key")
    ctx.time("plan", ms)
    if not re.fullmatch(r"[0-9a-f]{40}", str(plan.get("commit"))):
        raise Fail(f"the plan names no commit: {plan.get('commit')!r}")
    sb = plan.get("sandbox") or {}
    want = {"image": {"base_image": "python:3.13-alpine", "entrypoint": plan.get("command")}, "cpu": 1, "ram_mb": 512, "disk_gb": 2, "auto_stop_minutes": 5, "env": {"DEPLOY_CHECK": "yes"}}
    got = {k: sb.get(k) for k in want}
    if got != want or not plan.get("command") or (sb.get("metadata") or {}).get("deploy", {}).get("commit") != plan["commit"]:
        raise Fail(f"the plan's create body is {got}, wanted {want} with the commit in metadata.deploy")
    if [(s.get("env"), s.get("hosts")) for s in plan.get("secrets") or []] != [("DEPLOY_CHECK_KEY", ["httpbin.org"])]:
        raise Fail(f"the plan's keys are {plan.get('secrets')}")
    if plan.get("expose") != {"port": 8080, "ttl_seconds": 31536000}:
        raise Fail(f"the plan's link is {plan.get('expose')}")

    code, b, _ = call(ctx, "GET", f"/v1/deploy/plan?{urllib.parse.urlencode({'repo': REPO, 'ref': REF})}", key=False)
    if code != 404 or (b or {}).get("code") != "manifest_missing":
        raise Fail(f"a repository with no platinum.json at its root -> {code} {b}")
    code, b, _ = call(ctx, "GET", "/v1/deploy/plan?repo=..%2Fetc", key=False)
    if code != 400 or (b or {}).get("code") != "invalid_repo":
        raise Fail(f"repo=../etc -> {code} {b}")

    with Undo(ctx) as undo:
        name = f"{TMP}-deploy-{ctx.run_id}-{pysecrets.token_hex(2)}".lower()[:50]
        value = hide("giga" + pysecrets.token_urlsafe(24).replace("-", "a").replace("_", "b"))
        sec_name = f"{name}-deploy-check-key"
        code, sec, _ = call(ctx, "POST", "/v1/secrets", {"name": sec_name, "value": value, "allow": plan["secrets"][0]["hosts"], "mode": "placeholder"})
        if code == 503 and has_code(sec) and sec["code"] == "secrets_unavailable":
            raise Skip("secrets are not configured on this deployment (secrets_unavailable)")
        expect(code, sec, 201, "POST /v1/secrets (the plan's key)")
        undo.add(f"delete secret {sec['id']}", lambda: call(ctx, "DELETE", f"/v1/secrets/{sec['id']}", record=False))

        ctx.reserve()
        body = {**sb, "name": name, "secrets": [{"secret": sec_name, "env": "DEPLOY_CHECK_KEY"}]}
        idem = {"Idempotency-Key": f"giga-deploy-{pysecrets.token_hex(8)}"}
        t0, sbx = time.time(), None
        while time.time() - t0 < 600:
            code, sbx, _ = call(ctx, "POST", "/v1/sandboxes?wait_for_state=running&wait_timeout_ms=60000", body, headers=idem, timeout=180, retry=False)
            # A 429 rate_limited is a shed (the org write limit, hit while the gate's heavy phase writes in parallel:
            # gate 174b17e44): it is refused before the route runs, so the same Idempotency-Key retries it and still
            # makes one sandbox. A 429 quota (pool_exceeded) fails at once, as before.
            shed = code == 429 and (sbx or {}).get("code") == "rate_limited"
            if (code == 503 and (sbx or {}).get("code") == "image_build_pending") or shed or code in (0, 502, 504):
                time.sleep(5)
                continue
            break
        expect(code, sbx, (200, 201, 202), "POST /v1/sandboxes with the plan's body")
        sid = sbx["id"]
        undo.add(f"delete {sid}", lambda: call(ctx, "DELETE", f"/v1/sandboxes/{sid}", record=False))
        g.until(lambda: call(ctx, "GET", f"/v1/sandboxes/{sid}", record=False)[1].get("state") == "running", 180, 1, "the sandbox running")
        ctx.time("create_to_running", (time.time() - t0) * 1000)

        code, ex, _ = call(ctx, "POST", f"/v1/sandboxes/{sid}/expose", plan["expose"])
        expect(code, ex, (200, 201), "POST /v1/sandboxes/{id}/expose (the plan's link)")
        if ex.get("public") is not False or not ex.get("url"):
            raise Fail(f"the plan's link is public={ex.get('public')!r} url={bool(ex.get('url'))}: it must be private")
        url = hide(ex["url"])
        # https://8080-<id>.<region>.sbx.<domain>/?t=<token>: the same token on another path of the same link.
        parts = urllib.parse.urlsplit(url)
        env_url = urllib.parse.urlunsplit((parts.scheme, parts.netloc, "/env.txt", parts.query, ""))
        page = g.until(lambda: (lambda r: r if r[0] == 200 and "check=" in r[1] else None)(fetch(env_url)),
                       120, 2, "the private link serving the app")[1]
        ctx.time("create_to_link_200", (time.time() - t0) * 1000)
        if value in page:
            raise Fail("the key's VALUE is in the app's environment")
        m = re.search(r"check=(\S*) key=(\S*)", page)
        if not m or m.group(1) != "yes":
            raise Fail(f"the app's process did not get the manifest's env: {page[:80]!r}")
        if not PLACEHOLDER.match(m.group(2)):
            raise Fail(f"the app's process holds DEPLOY_CHECK_KEY as {len(m.group(2))} bytes that are not a placeholder")
        bare, _ = fetch(urllib.parse.urlunsplit((parts.scheme, parts.netloc, "/env.txt", "", "")))
        if bare == 200:
            raise Fail("the link without its token serves the app: it must be private")
        ctx.metric("placeholder_in_app_env", True)
