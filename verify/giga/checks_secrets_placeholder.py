"""Org secrets, placeholder mode, end to end: the guest reads pt_secret_… from its
env, an unmodified client sends it, and the egress proxy swaps it for the value
on the allowed host only. Proven against a public header-echo service with
on_echo=redact, so the echo itself shows where the credential landed without the
value ever reaching the guest (or this runner's logs)."""
from __future__ import annotations

import json
import re
import secrets as pysecrets

import gutil as g
from checks_deep_account import ECHO_HOSTS, TMP, Undo, call, expect, has_code, hide, mutating
from core import Fail, Skip, check

PLACEHOLDER = re.compile(r"^pt_secret_[0-9A-HJKMNP-TV-Z]{26}$")
REDACTED = "[pt-secret-redacted]"
ENV = "GIGA_PM_KEY"

# Reads the key from its OWN environment, as an SDK would, and sends it the
# three ways that matter: a Bearer header (OpenAI, gh), Basic auth (git over
# HTTPS) and a header the secret does not name (must not be substituted).
ECHO_PY = r"""
import base64, os, sys, urllib.error, urllib.request
key = os.environ.get("GIGA_PM_KEY", "")
h = {"User-Agent": "giga-eval", "X-Giga-Other": key or "-"}
if sys.argv[2] == "bearer":
    h["Authorization"] = "Bearer " + key
elif sys.argv[2] == "basic":
    h["Authorization"] = "Basic " + base64.b64encode(("x-access-token:" + key).encode()).decode()
try:
    r = urllib.request.urlopen(urllib.request.Request(sys.argv[1], headers=h), timeout=20)
    print("STATUS", r.status); print(r.read().decode("utf-8", "replace")[:6000])
except urllib.error.HTTPError as e:
    print("STATUS", e.code); print(e.read().decode("utf-8", "replace")[:2000])
except Exception as e:
    print("ERR", type(e).__name__, str(e)[:300])
"""


def echo(ctx, sid, host, how):
    """(raw output, status, the request headers the echo service saw, lower-cased)."""
    out, _, _ = ctx.exec(sid, f"python3 /root/giga_pm_echo.py https://{host}/headers {how}", check_rc=False, timeout_ms=60000)
    first, _, rest = out.partition("\n")
    status = int(first.split()[1]) if first.startswith("STATUS ") else None
    try:
        hdrs = {k.lower(): v for k, v in (json.loads(rest).get("headers") or {}).items()}
    except (ValueError, AttributeError):
        hdrs = {}
    return out, status, hdrs


@check("secrets.placeholder_env_substituted_on_egress", "secrets", kind="correctness", cost="heavy")
def placeholder_env_substituted(ctx):
    """A placeholder-mode secret attached to a running sandbox appears in its env
    as pt_secret_… (never the value); a request built from that variable reaches
    the allowed host with the credential in Authorization, as Bearer and as Basic
    (the echo shows the redaction marker where it landed); the same token in a
    header the secret does not name goes out unchanged; detaching removes the
    variable and the token resolves nothing afterwards."""
    mutating(ctx)
    with Undo(ctx) as undo:
        sid, _ = ctx.create()
        g.put_file(ctx, sid, "/root/giga_pm_echo.py", ECHO_PY.encode())
        host, probe = None, ""
        for h in ECHO_HOSTS:
            probe, st, hd = echo(ctx, sid, h, "none")
            if st == 200 and hd:
                host = h
                break
        if not host:
            raise Skip(f"guest egress to an echo service failed before any secret: {probe.strip()[:160]}")

        value = hide("giga" + pysecrets.token_urlsafe(30).replace("-", "a").replace("_", "b"))
        name = f"{TMP}-pm-{ctx.run_id}".lower()[:60]
        code, sec, _ = call(ctx, "POST", "/v1/secrets",
                            {"name": name, "value": value, "allow": [host], "mode": "placeholder", "on_echo": "redact"})
        if code == 503 and has_code(sec) and sec["code"] == "secrets_unavailable":
            raise Skip("secrets are not configured on this deployment (secrets_unavailable)")
        expect(code, sec, 201, "POST /v1/secrets mode=placeholder")
        undo.add(f"delete secret {sec['id']}", lambda: call(ctx, "DELETE", f"/v1/secrets/{sec['id']}", record=False))
        if sec.get("mode") != "placeholder" or sec.get("headers") != ["authorization", "x-api-key"]:
            raise Fail(f"placeholder-mode create answered mode={sec.get('mode')!r} headers={sec.get('headers')!r}")
        if value in json.dumps(sec):
            raise Fail("the create response carries the value")

        code, view, ms = call(ctx, "PUT", f"/v1/sandboxes/{sid}/secrets", {"secrets": [{"secret": name, "env": ENV}]})
        if code == 409 and has_code(view) and view["code"] == "secrets_unsupported_host":
            raise Skip("this sandbox's host does not advertise the placeholder-mode datapath (secretsV 3)")
        if code == 403 and has_code(view) and view["code"] == "insufficient_scope":
            raise Skip("this key may not attach secrets (secrets:use / manager)")
        expect(code, view, 200, "PUT /v1/sandboxes/{id}/secrets (placeholder mode)")
        ctx.time("attach", ms)

        def armed():
            c, b, _ = call(ctx, "GET", f"/v1/sandboxes/{sid}/secrets", record=False)
            return b if c == 200 and isinstance(b, dict) and b.get("state") == "armed" else None
        view = g.until(armed, 90, 0.5, "the placeholder-mode binding armed")
        row = (view.get("secrets") or [{}])[0]
        if row.get("mode") != "placeholder" or row.get("env") != ENV or "pt_secret_" in json.dumps(view):
            raise Fail(f"GET /secrets for a placeholder binding: mode={row.get('mode')!r} env={row.get('env')!r}")

        env_out, _, _ = ctx.exec(sid, f"printenv {ENV}", check_rc=False)
        token = env_out.strip()
        if value in env_out:
            raise Fail("the secret VALUE is in the guest's env")
        if not PLACEHOLDER.match(token):
            raise Fail(f"{ENV} in the guest is {len(token)} bytes and not a placeholder")

        out, st, hd = echo(ctx, sid, host, "bearer")
        if value in out:
            raise Fail(f"the value reached the guest in {host}'s echo (bearer)")
        if st != 200 or hd.get("authorization") != f"Bearer {REDACTED}":
            raise Fail(f"bearer: status {st}, the origin saw Authorization={'<placeholder>' if token in hd.get('authorization', '') else hd.get('authorization', '<none>')[:40]!r} "
                       "— want the credential (echoed back redacted)")
        if hd.get("x-giga-other") != token:
            raise Fail("a header the secret does not name was rewritten; it must carry the placeholder verbatim")
        ctx.metric("bearer_substituted", True)

        out, st, hd = echo(ctx, sid, host, "basic")
        if value in out:
            raise Fail(f"the value reached the guest in {host}'s echo (basic)")
        if st != 200 or hd.get("authorization") != f"Basic {REDACTED}":
            raise Fail(f"basic: status {st}, Authorization echo={hd.get('authorization', '<none>')[:60]!r}, want the encoded credential redacted")
        ctx.metric("basic_substituted", True)

        code, d, _ = call(ctx, "DELETE", f"/v1/sandboxes/{sid}/secrets/{ENV}")
        expect(code, d, 200, "DELETE /v1/sandboxes/{id}/secrets/{alias}")
        gone, _, _ = ctx.exec(sid, f"printenv {ENV} || true", check_rc=False)
        if gone.strip():
            raise Fail(f"{ENV} is still in new commands' env after detach")

        # The stale token, sent by hand, now resolves nothing: the host is no
        # longer a credential destination, so the origin sees it verbatim.
        def stale_verbatim():
            o, s2, h2 = echo(ctx, sid, host, "none_with_token")
            return s2 == 200
        g.until(stale_verbatim, 30, 2, "the echo host reachable after detach")
        out, _, _ = ctx.exec(sid, f"env {ENV}={token} python3 /root/giga_pm_echo.py https://{host}/headers bearer", check_rc=False, timeout_ms=60000)
        if value in out:
            raise Fail("after detach the stale placeholder still resolved to the value")
        if token not in out:
            raise Fail("after detach the stale placeholder did not reach the origin verbatim")
