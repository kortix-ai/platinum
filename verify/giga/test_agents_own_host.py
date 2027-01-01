"""Local tests for which host agents.secret_on_own_host binds its secret to; they do not replace the live check.

The check binds a model secret to the host the session's worker calls home to. A secret's allow list takes exact
hostnames only (POST /v1/secrets refuses an IP and a CIDR), so where the worker calls home to an IP, as on the load
lane (http://<ip>:3000), the check asserts that refusal instead of failing on it. On a named host the whole session
runs as before.
"""
import types
import unittest
import urllib.parse
from unittest.mock import patch

import checks_agents as ca
from core import Fail

LANE_REFUSAL = {"error": '"78.232.61.154" looks like an IP — pass it as a CIDR, not a domain', "code": "bad_request"}


class FakeCtx:
    """Answers the calls agents.secret_on_own_host makes; `secret` is the answer to POST /v1/secrets."""

    def __init__(self, api, secret, meta=None):
        self.t = types.SimpleNamespace(api=api, key="giga-test-key", meta=dict(meta or {}))
        self.secret = secret
        self.calls = []
        self.notes = []
        self.secret_body = None

    def req(self, method, path, body=None, **kw):
        self.calls.append((method, path))
        if method == "GET" and path.startswith("/v1/agents"):
            return 200, {"data": []}, {}
        if method == "POST" and path == "/v1/secrets":
            self.secret_body = body
            return (*self.secret, {})
        if method == "POST" and path == "/v1/agents":
            return 201, {"id": "agt_1"}, {}
        if method == "POST" and path == "/v1/sessions":
            return 201, {"id": "ses_1"}, {}
        if method == "DELETE" and path.startswith("/v1/sessions/"):
            return 204, None, {}
        return 200, {}, {}

    def note(self, msg):
        self.notes.append(msg)

    def metric(self, name, value):
        pass


def answers_its_mark(ctx, sid, text, client_id=None):
    return {"seq": 1}, f"done: {text.split()[-1]}"


def run(ctx):
    with patch.object(ca, "_turn", side_effect=answers_its_mark):
        ca.agents_secret_on_own_host(ctx)


class IsIpHost(unittest.TestCase):
    def test_ipv4_and_ipv6_literals_are_ips(self):
        for host in ("78.232.61.154", "127.0.0.1", "2001:db8::1", "[2001:db8::1]", "::1",
                     urllib.parse.urlparse("http://78.232.61.154:3000").hostname,
                     urllib.parse.urlparse("http://[2001:db8::1]:3000").hostname):
            self.assertTrue(ca.is_ip_host(host), host)

    def test_names_are_not(self):
        for host in ("api-dev.platinum.dev", "api.platinum.dev", "localhost", "78.232.61.154.sslip.io", "", None):
            self.assertFalse(ca.is_ip_host(host), host)


class SecretOnOwnHost(unittest.TestCase):
    def test_lane_ip_refusal_is_asserted_not_failed(self):
        # The pre-prod gate's load lane: this is the answer that failed gate 32d3c6be0.
        ctx = FakeCtx("http://78.232.61.154:3000", (400, LANE_REFUSAL))
        run(ctx)
        self.assertEqual(ctx.secret_body["allow"], ["78.232.61.154"])
        self.assertNotIn(("POST", "/v1/agents"), ctx.calls)
        self.assertIn("78.232.61.154", ctx.notes[0])

    def test_ipv6_refusal_is_asserted(self):
        refusal = {"error": 'invalid domain "2001:db8::1" — ASCII letters, digits, \'-\' and \'.\' only', "code": "bad_request"}
        ctx = FakeCtx("http://[2001:db8::1]:3000", (400, refusal))
        run(ctx)
        self.assertEqual(ctx.secret_body["allow"], ["2001:db8::1"])
        self.assertNotIn(("POST", "/v1/sessions"), ctx.calls)

    def test_worker_host_meta_wins_over_the_api_host(self):
        ctx = FakeCtx("https://api-dev.platinum.dev", (400, {"error": '"10.0.0.5" looks like an IP', "code": "bad_request"}),
                      meta={"agents_worker_host": "10.0.0.5"})
        run(ctx)
        self.assertEqual(ctx.secret_body["allow"], ["10.0.0.5"])

    def test_a_named_host_runs_the_whole_session(self):
        ctx = FakeCtx("https://api-dev.platinum.dev", (201, {"id": "sec_1", "name": "giga-own-host"}))
        run(ctx)
        self.assertEqual(ctx.secret_body["allow"], ["api-dev.platinum.dev"])
        for call in [("POST", "/v1/agents"), ("POST", "/v1/sessions"), ("DELETE", "/v1/sessions/ses_1"),
                     ("DELETE", "/v1/secrets/sec_1")]:
            self.assertIn(call, ctx.calls)
        self.assertEqual(ctx.notes, [])

    def test_an_ip_the_platform_accepts_runs_the_whole_session(self):
        ctx = FakeCtx("http://78.232.61.154:3000", (201, {"id": "sec_1", "name": "giga-own-host"}))
        run(ctx)
        self.assertIn(("POST", "/v1/sessions"), ctx.calls)
        self.assertIn(("DELETE", "/v1/secrets/sec_1"), ctx.calls)

    def test_a_refused_name_still_fails(self):
        ctx = FakeCtx("https://api-dev.platinum.dev", (400, {"error": "allow must be an array of hostnames", "code": "bad_request"}))
        with self.assertRaises(Fail):
            run(ctx)

    def test_an_ip_refused_for_another_reason_fails(self):
        ctx = FakeCtx("http://78.232.61.154:3000", (400, {"error": "headers must name at least one request header", "code": "bad_request"}))
        with self.assertRaises(Fail):
            run(ctx)

    def test_an_ip_answered_5xx_fails(self):
        ctx = FakeCtx("http://78.232.61.154:3000", (503, {"error": "unavailable"}))
        with self.assertRaises(Fail):
            run(ctx)


if __name__ == "__main__":
    unittest.main()
