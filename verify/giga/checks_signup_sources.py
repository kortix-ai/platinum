"""Signup source boundaries and a new user's answer, against the live API."""
import secrets
from checks_referrals import _req
from core import Fail, Skip, check

@check("signup_sources.session_boundary", "account", kind="correctness", cost="light")
def session_boundary(ctx):
    for method, path in (("POST", "/v1/signup-source/presentation"), ("POST", "/v1/signup-source")):
        status, _, _, _ = _req(ctx, method, path, {"heard_from": "ChatGPT"}, token=ctx.t.key)
        if status not in (401, 403):
            raise Fail(f"org key accessed personal signup source: {status}")

@check("signup_sources.new_user", "account", kind="correctness", cost="light")
def new_user(ctx):
    if "api.platinum.dev" in ctx.t.api:
        raise Skip("never creates accounts on Production")
    email = "pdev-source-" + secrets.token_hex(8) + "@example.com"
    password = "giga source check password 123"
    status, body, _, cookies = _req(ctx, "POST", "/api/auth/sign-up/email", {
        "email": email, "password": password, "name": "Source check",
        "signup_context": {"utm_source": "giga", "utm_medium": "test", "utm_campaign": "source", "referrer_host": "chatgpt.com"}})
    if status != 200:
        raise Skip(f"test signup unavailable: HTTP {status}")
    cookie = "; ".join(cookies)
    try:
        status, body, _, _ = _req(ctx, "POST", "/v1/signup-source/presentation", {}, cookie=cookie)
        if status == 404:
            raise Skip("signup sources flag is off")
        if status != 200 or body != {"pending": True}:
            raise Fail(f"new user prompt: {status} {body}")
        status, body, _, _ = _req(ctx, "POST", "/v1/signup-source/presentation", {}, cookie=cookie)
        if body != {"pending": False}:
            raise Fail("prompt repeated")
        for answer, expected in (("invalid", 400), ("ChatGPT", 200), ("Claude", 409)):
            status, _, _, _ = _req(ctx, "POST", "/v1/signup-source", {"heard_from": answer}, cookie=cookie)
            if status != expected:
                raise Fail(f"answer {answer}: HTTP {status}, wanted {expected}")
    finally:
        _req(ctx, "POST", "/api/auth/delete-user", {"password": password}, cookie=cookie)
