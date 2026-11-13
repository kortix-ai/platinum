"""network.preview_token_paths must not race a 3 s token against the edge learning a new port.

2026-11-13 #3264 lane roll: "ttl 3s token while fresh: edge never answered 200 in 20s (last 404)". The
check exposed a port the edge had never routed with ttl_seconds=3, then waited up to 20 s for a 200. When
the route took longer than 3 s to reach the edge, the token was dead before it could ever be served, and
every retry read 404. A fake edge on a virtual clock models the two real delays: a port is routed some
seconds after its first expose, and a token is refused once its expiry passes.

Run from verify/giga: python3 -m unittest test_preview_token_ttl
"""
import types
import unittest
import urllib.parse
from unittest.mock import patch

import checks_deep_network as nw
import gutil as g
from core import Fail

ROUTE_DELAY_S = 4.0     # longer than the 3 s token: the case that failed on the lane


class Edge:
    def __init__(self, route_delay=ROUTE_DELAY_S):
        self.now = 1000.0
        self.route_delay = route_delay
        self.routed_at = {}
        self.tokens = {}     # token -> (port, expires_at)
        self.n = 0

    # the parts of time / clock the check and gutil read
    def time(self):
        return self.now

    def sleep(self, s):
        self.now += s

    def clock(self):
        return self.now

    def expose(self, ctx, sid, port, ttl_seconds=None, public=False):
        self.routed_at.setdefault(port, self.now + self.route_delay)
        if public:
            return {"url": f"https://p{port}.edge.test/", "token": None}
        self.n += 1
        tok = f"tok{self.n}x{port}AAAAZ"
        self.tokens[tok] = (port, self.now + (ttl_seconds or 3600))
        return {"url": f"https://p{port}.edge.test/?t={tok}", "token": tok}

    def edge(self, url, method="GET", data=None, headers=None, timeout=30):
        u = urllib.parse.urlsplit(url)
        port = int(u.hostname.split(".")[0][1:])
        if self.now < self.routed_at.get(port, float("inf")):
            return 404, {}, b"<!doctype html><title>404</title>"
        if port == 8084:                                  # the public one
            return 200, {}, f"m{port}".encode()
        tok = urllib.parse.parse_qs(u.query).get("t", [None])[0] or (headers or {}).get("x-pt-preview-token")
        got = self.tokens.get(tok)
        if not got or got[0] != port or self.now >= got[1]:
            return 404, {}, b"<!doctype html><title>404</title>"
        return 200, {}, f"m{port}".encode()


class PreviewTokenTtl(unittest.TestCase):
    def run_check(self, edge):
        ctx = types.SimpleNamespace(time=lambda *a, **k: None, metric=lambda *a, **k: None)
        fake_time = types.SimpleNamespace(time=edge.time, sleep=edge.sleep)
        with patch.object(nw, "time", fake_time), patch.object(g, "time", fake_time), \
                patch.object(nw, "clock", edge.clock), \
                patch.object(nw, "_new", lambda ctx: ("sbx_t", None)), \
                patch.object(nw, "_serve", lambda *a, **k: None), \
                patch.object(nw, "_need_edge", lambda url: None), \
                patch.object(nw, "_expose", edge.expose), patch.object(nw, "_edge", edge.edge):
            nw.preview_token_paths(ctx)

    def test_a_slow_route_does_not_kill_the_short_token(self):
        self.run_check(Edge(route_delay=ROUTE_DELAY_S))

    def test_a_fast_route_still_passes(self):
        self.run_check(Edge(route_delay=0.2))

    def test_a_token_that_never_expires_still_fails(self):
        edge = Edge(route_delay=0.2)
        real = edge.expose

        def immortal(ctx, sid, port, ttl_seconds=None, public=False):
            return real(ctx, sid, port, None, public)      # the API ignores ttl_seconds
        edge.expose = immortal
        with self.assertRaisesRegex(Fail, "ttl_seconds=3 token expiring"):
            self.run_check(edge)

    def test_a_short_token_the_edge_never_honours_still_fails(self):
        edge = Edge(route_delay=0.2)
        real_edge = edge.edge

        def no_short(url, **kw):
            tok = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query).get("t", [None])[0]
            got = edge.tokens.get(tok)
            if got and got[1] - edge.now < 60:              # a short-lived token: refused even while fresh
                return 404, {}, b"<!doctype html><title>404</title>"
            return real_edge(url, **kw)
        edge.edge = no_short
        with self.assertRaisesRegex(Fail, "ttl 3s token while fresh"):
            self.run_check(edge)


if __name__ == "__main__":
    unittest.main()
