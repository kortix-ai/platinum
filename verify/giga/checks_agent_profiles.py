"""Agent profiles: a named set of AI keys and settings, picked when a sandbox is created.

With profiles off for the org (flags.agent_profiles, the default) the check asserts that nothing
shows they exist: the routes answer 404 and `profile` on a create is dropped. Where the target gives
an operator credential it then grants them to its own org, creates a sandbox with a profile and reads
the guest's env: the keys as placeholders, the model setting as plain env, never a key's value.
"""
import contextlib
import json
import re
import secrets as pysecrets
import time

import gutil as g
from checks_agents import _grant, _operator_key
from checks_deep_account import ECHO_HOSTS, Undo, call, expect, hide, mutating
from core import Fail, Skip, check

P = "/v1/secrets/profiles"
PLACEHOLDER = re.compile(r"^pt_secret_[0-9A-HJKMNP-TV-Z]{26}$")
FLAG_S = 90          # the config refresh is ~20 s on every control-plane instance
STEADY = 8           # answers in a row that agree, so every instance behind the API has it


def wait_for(ctx, want):
    end, seen = time.monotonic() + FLAG_S, 0
    while seen < STEADY:
        code = ctx.req("GET", f"{P}/catalog", retry_503=False)[0]
        seen = seen + 1 if code == want else 0
        if time.monotonic() > end:
            raise Fail(f"GET {P}/catalog still answers {code}, not {want}, after {FLAG_S} s")
        time.sleep(0.5 if seen else 2)


@contextlib.contextmanager
def granted(ctx, **fields):
    """These org overrides on for this check's org only, and back to how they were after."""
    key = _operator_key(ctx)
    if not key:
        raise Skip("agent profiles are off on this target and it gives no operator credential (meta.admin_key_file)")
    code, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/auth/me -> {code}: {str(me)[:160]}")
    old = _grant(ctx, key, org, {"set": fields})
    try:
        wait_for(ctx, 200)
        yield
    finally:
        back = {k: old[k] for k in fields if isinstance(old.get(k), bool)}
        body = {**({"set": back} if back else {}), **({"unset": [k for k in fields if k not in back]} if len(back) < len(fields) else {})}
        _grant(ctx, key, org, body)


def assert_hidden(ctx):
    """The off contract: every route a 404 that names no profile, and `profile` on a create dropped."""
    for method, path in (("GET", P), ("POST", P), ("GET", f"{P}/catalog"), ("GET", f"{P}/x"), ("PATCH", f"{P}/x"), ("DELETE", f"{P}/x")):
        code, b, _ = ctx.req(method, path, None if method == "GET" else {"name": "x"}, retry_503=False)
        if code != 404 or not isinstance(b, dict) or b.get("code") != "not_found" or "profile" in json.dumps(b).lower():
            raise Fail(f"profiles are off but {method} {path} -> {code}: {str(b)[:160]}")
    _, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
    if ((me or {}).get("features") or {}).get("agentProfilesEnabled"):
        raise Fail("profiles answer 404 but /v1/auth/me says agentProfilesEnabled")
    sid, _ = ctx.create(profile="no-such-profile")
    if (ctx.req("GET", f"/v1/sandboxes/{sid}/secrets")[1] or {}).get("secrets"):
        raise Fail("profiles are off but a create naming one attached secrets")


def store_key(ctx, undo, name, allow, headers=None):
    """A made-up key as a placeholder-mode secret: (id, value)."""
    value = hide("giga" + pysecrets.token_urlsafe(30).replace("-", "a").replace("_", "b"))
    body = {"name": f"giga-{name}-{ctx.run_id}".lower().replace(".", "-")[:60], "value": value, "allow": allow, "mode": "placeholder"}
    code, sec, _ = call(ctx, "POST", "/v1/secrets", {**body, **({"headers": headers} if headers else {})})
    expect(code, sec, 201, f"POST /v1/secrets ({name})")
    undo.add(f"delete secret {sec['id']}", lambda: call(ctx, "DELETE", f"/v1/secrets/{sec['id']}", record=False))
    return sec["id"], value


def store_profile(ctx, undo, name, **body):
    code, p, _ = call(ctx, "POST", P, {"name": f"giga-{name}-{ctx.run_id}".lower().replace(".", "-")[:60], **body})
    expect(code, p, 201, f"POST {P} ({name})")
    undo.add(f"delete profile {p['id']}", lambda: call(ctx, "DELETE", f"{P}/{p['id']}", record=False))
    return p


def guest_env(ctx, sid, keys, plain, values):
    """Asserts the guest's env: `keys` hold placeholders, `plain` these values, and no key's value is there."""
    out, _, _ = ctx.exec(sid, "env", check_rc=False)
    env = dict(line.split("=", 1) for line in out.splitlines() if "=" in line)
    if any(v in out for v in values):
        raise Fail("a key's VALUE is in the guest's env")
    bad = [k for k in keys if not PLACEHOLDER.match(env.get(k, ""))]
    if bad:
        raise Fail(f"not placeholders in the guest's env: {bad}")
    wrong = {k: env.get(k) for k, v in plain.items() if env.get(k) != v}
    if wrong:
        raise Fail(f"the profile's settings in the guest's env: {wrong}, want {plain}")
    return env


@check("profiles.create_env", "secrets", kind="correctness", cost="heavy", serial=True)
def profiles_create_env(ctx):
    """Off, profiles do not exist. On, a sandbox created with one holds its keys as placeholders and its model setting."""
    mutating(ctx)
    if ctx.req("GET", f"{P}/catalog", retry_503=False)[0] == 404:
        assert_hidden(ctx)
        if not _operator_key(ctx):
            ctx.note("profiles are off here: asserted the off contract")
            return
    with granted(ctx, agentProfiles=True), Undo(ctx) as undo:
        anthropic, v1 = store_key(ctx, undo, "anthropic", ["api.anthropic.com"])
        openai, v2 = store_key(ctx, undo, "openai", ["api.openai.com"])
        prof = store_profile(ctx, undo, "env", keys={"anthropic": anthropic, "openai": openai},
                             agents={"claude-code": {"model": "claude-opus-5-5"}})
        sid, _ = ctx.create(profile=prof["name"])
        guest_env(ctx, sid, ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY"], {"ANTHROPIC_MODEL": "claude-opus-5-5"}, [v1, v2])
        code, b, _ = ctx.req("POST", "/v1/sandboxes", {"profile": "no-such-profile"}, retry_503=False)
        if code != 404 or b.get("code") != "profile_not_found":
            raise Fail(f"a create naming a missing profile -> {code}: {str(b)[:160]}")


@check("profiles.providers_env", "secrets", kind="correctness", cost="heavy", serial=True)
def profiles_providers_env(ctx):
    """A profile's region decides the host its key must reach and the guest's AWS_REGION, and Claude Code on another provider gets that provider's endpoint and no Anthropic key."""
    mutating(ctx)
    with granted(ctx, agentProfiles=True), Undo(ctx) as undo:
        hosts = [f"{s}.eu-west-1.amazonaws.com" for s in ("bedrock-runtime", "bedrock")]
        regional, v1 = store_key(ctx, undo, "regional", hosts)
        router, v2 = store_key(ctx, undo, "router", ["openrouter.ai"])
        gemini, v3 = store_key(ctx, undo, "gemini", ["generativelanguage.googleapis.com"], ["x-goog-api-key", "authorization"])
        keys = {"amazon-bedrock": regional, "openrouter": router, "google": gemini}
        code, b, _ = ctx.req("POST", P, {"name": "giga-wrong-region", "keys": keys}, retry_503=False)
        if code != 409 or b.get("code") != "secret_wrong_host":
            raise Fail(f"a key that does not reach the default region was taken: {code} {str(b)[:160]}")
        prof = store_profile(ctx, undo, "providers", keys=keys, provider_settings={"amazon-bedrock": {"region": "eu-west-1"}},
                             agents={"claude-code": {"provider": "openrouter"}})
        sid, _ = ctx.create(profile=prof["id"])
        env = guest_env(ctx, sid, ["AWS_BEARER_TOKEN_BEDROCK", "OPENROUTER_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GEMINI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"],
                        {"AWS_REGION": "eu-west-1", "ANTHROPIC_BASE_URL": "https://openrouter.ai/api"}, [v1, v2, v3])
        if "ANTHROPIC_API_KEY" in env:
            raise Fail("Claude Code on another provider's endpoint must not be given ANTHROPIC_API_KEY")


# One request that a provider would answer with 402 Payment Required.
PAY_PY = """
import os, urllib.error, urllib.request
r = urllib.request.Request("https://%s/status/402", headers={"Authorization": "Bearer " + os.environ["GIGA_FO_KEY"], "User-Agent": "giga-eval"})
try: print(urllib.request.urlopen(r, timeout=30).status)
except urllib.error.HTTPError as e: print(e.code)
except Exception as e: print("ERR", type(e).__name__, str(e)[:200])
"""


@check("profiles.key_order", "secrets", kind="correctness", cost="heavy", serial=True)
def profiles_key_order(ctx):
    """A profile's keys keep their order and the guest sees one variable for them; a 402 on the first key sends the same request with the second."""
    mutating(ctx)
    with granted(ctx, agentProfiles=True), Undo(ctx) as undo:
        one, v1 = store_key(ctx, undo, "one", ["api.anthropic.com", *ECHO_HOSTS])
        two, v2 = store_key(ctx, undo, "two", ["api.anthropic.com", *ECHO_HOSTS])
        prof = store_profile(ctx, undo, "order", keys={"anthropic": [one, two]})
        code, b, _ = ctx.req("PATCH", f"{P}/{prof['id']}", {"keys": {"anthropic": [two, one]}}, retry_503=False)
        order = [k["secret_id"] for k in b["keys"]["anthropic"]["list"]] if code == 200 else b
        if order != [two, one]:
            raise Fail(f"reordering the keys -> {code}: {str(order)[:160]}")
        sid, _ = ctx.create(profile=prof["id"])
        env = guest_env(ctx, sid, ["ANTHROPIC_API_KEY"], {}, [v1, v2])
        if sum(v.startswith("pt_secret_") for v in env.values()) != 1:
            raise Fail("two keys of one provider must be one variable in the guest")

        # The same two keys under one alias of their own, against a host that can be asked for a 402.
        code, b, _ = call(ctx, "PUT", f"/v1/sandboxes/{sid}/secrets",
                          {"secrets": [{"secret": one, "env": "GIGA_FO_KEY"}, {"secret": two, "fallback_for": "GIGA_FO_KEY"}]})
        expect(code, b, 200, "PUT /v1/sandboxes/{id}/secrets with fallback_for")

        def secrets():
            c, v, _ = call(ctx, "GET", f"/v1/sandboxes/{sid}/secrets", record=False)
            return v if c == 200 and isinstance(v, dict) else {}
        g.until(lambda: secrets().get("state") == "armed", 90, 0.5, "both keys armed")
        for host in ECHO_HOSTS:
            g.put_file(ctx, sid, "/root/giga_pay.py", (PAY_PY % host).encode())
            out, _, _ = ctx.exec(sid, "python3 /root/giga_pay.py", check_rc=False, timeout_ms=60000)
            if out.strip() == "402":
                break
        else:
            raise Fail(f"no echo host answered the guest with a 402: {out.strip()[:160]}")
        # The host reports on its next lease. Both keys out: the one request was tried with each.
        end = time.monotonic() + 60
        while (n := sum("exhausted_until" in s for s in secrets().get("secrets") or [])) < 2 and time.monotonic() < end:
            time.sleep(2)
        ctx.metric("keys_tried_by_one_request", n)
        if n == 1:
            raise Fail("the first key was reported out of credit but the request was not sent with the second")
        if n == 0:
            ctx.note("no key was reported out of credit: this host's agent predates key switching")


@check("profiles.chatgpt_login_file", "secrets", kind="correctness", cost="heavy", serial=True)
def profiles_chatgpt_login_file(ctx):
    """ChatGPT sign-in has a switch of its own. With both on, a sandbox on a pasted ChatGPT token finds Codex's login file, which holds a placeholder."""
    mutating(ctx)
    with granted(ctx, agentProfiles=True, chatgptSignIn=False), Undo(ctx) as undo:
        token, value = store_key(ctx, undo, "chatgpt", ["chatgpt.com", "us.chatgpt.com", "auth.openai.com"])
        body = {"name": f"giga-gpt-{ctx.run_id}".lower().replace(".", "-")[:60], "keys": {"chatgpt-token": token}}
        if "chatgpt" in json.dumps(ctx.req("GET", f"{P}/catalog")[1]):
            raise Fail("the catalog lists ChatGPT while its switch is off")
        code, b, _ = ctx.req("POST", P, body, retry_503=False)
        if code != 403 or b.get("code") != "chatgpt_sign_in_off":
            raise Fail(f"a ChatGPT token was taken while its switch is off: {code} {str(b)[:160]}")
        with granted(ctx, chatgptSignIn=True):
            g.until(lambda: "chatgpt" in json.dumps(ctx.req("GET", f"{P}/catalog")[1]), FLAG_S, 2, "ChatGPT in the catalog")
            prof = store_profile(ctx, undo, "gpt", keys=body["keys"])
            sid, _ = ctx.create(profile=prof["id"])
            env = guest_env(ctx, sid, ["CHATGPT_ACCESS_TOKEN"], {}, [value])
            out, _, _ = ctx.exec(sid, "stat -c %a /root/.codex/auth.json && cat /root/.codex/auth.json", check_rc=False)
            mode, _, text = out.partition("\n")
            if value in out or mode != "600" or json.loads(text).get("personal_access_token") != env["CHATGPT_ACCESS_TOKEN"]:
                raise Fail(f"Codex's login file: mode {mode[:80]!r}, want 600 and the placeholder from the env")
