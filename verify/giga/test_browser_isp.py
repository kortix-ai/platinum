"""Offline oracle tests for browsers.isp_ip_per_profile, not live platform evidence.

A fake target answers the way a control plane with ISP mode does (one IP per profile, shown on the
browser and the profile, a release that gives it back once, the reserved key dropped), the ways one
that refuses ISP with a documented code does, and the ways a broken one does."""
import contextlib
import unittest

import checks_browser_isp as c
from core import Fail, REGISTRY


class Target:
    def __init__(self, pool=("203.0.113.9", "203.0.113.10"), refusal=None, strips=True, shared=True, release_ok=True, exit_ip=None):
        self.pool, self.refusal, self.strips, self.shared, self.release_ok = list(pool), refusal, strips, shared, release_ok
        self.exit_ip = exit_ip
        self.sandboxes, self.browsers, self.profiles, self.held = {}, {}, {}, {}
        self.notes, self.metrics, self.deleted = [], {}, []

    def create_body(self, metadata=None, **extra):
        return {"template": "pt-base", "metadata": {"giga_run": "offline", **(metadata or {})}, **extra}

    def reserve(self, n=1):
        pass

    def adopt(self, sid):
        pass

    def note(self, msg):
        self.notes.append(msg)

    def metric(self, name, value):
        self.metrics[name] = value

    def _claim(self, pid):
        if pid in self.held and self.shared:
            return self.held[pid]
        ip = self.pool.pop(0)
        self.held[pid] = ip
        return ip

    def req(self, method, path, body=None, **_):
        if method == "POST" and path == "/v1/sandboxes":
            meta = dict(body["metadata"])
            if self.strips:
                meta.pop("browser_isp_claim", None)
            sid = f"sbx_{len(self.sandboxes)}"
            self.sandboxes[sid] = {"id": sid, "metadata": meta}
            return 201, dict(self.sandboxes[sid]), 1
        if method == "GET" and path.startswith("/v1/sandboxes/"):
            return 200, dict(self.sandboxes[path.rsplit("/", 1)[1]]), 1
        if method == "POST" and path == "/v1/browsers/profiles":
            pid = f"bpf_{len(self.profiles)}"
            self.profiles[pid] = {"id": pid}
            return 201, {"id": pid}, 1
        if method == "POST" and path == "/v1/browsers":
            if self.refusal:
                return self.refusal
            ip = self._claim(body["profile_id"])
            bid = f"brw_{len(self.browsers)}"
            self.browsers[bid] = {"id": bid, "status": "running", "sandbox_id": f"sbx_b{bid}",
                                  "proxy": {"type": "isp", "country": body["proxy"]["country"], "ip": ip, "exit_ip": self.exit_ip or ip}}
            return 201, dict(self.browsers[bid]), 1
        if method == "GET" and path.startswith("/v1/browsers/profiles/"):
            pid = path.rsplit("/", 1)[1]
            ip = self.held.get(pid)
            return 200, {"id": pid, "isp": {"ip": ip, "country": "US"} if ip else None}, 1
        if method == "GET" and path.startswith("/v1/browsers/"):
            return 200, dict(self.browsers[path.rsplit("/", 1)[1]]), 1
        if method == "DELETE" and path.endswith("/isp-ip"):
            pid = path.split("/")[-2]
            ip = self.held.pop(pid, None) if self.release_ok else self.held.get(pid)
            return 200, {"profile_id": pid, "released": ip is not None, "ip": ip}, 1
        if method == "DELETE":
            self.deleted.append(path)
            return 200, {}, 1
        raise AssertionError(f"unexpected {method} {path}")


def run(t):
    c.browsers_on = lambda ctx: contextlib.nullcontext()
    c.browsers_isp_ip_per_profile(t)


class IspIpPerProfile(unittest.TestCase):
    def test_registered_as_a_heavy_serial_correctness_check(self):
        chk = REGISTRY["browsers.isp_ip_per_profile"]
        self.assertEqual((chk.kind, chk.cost, chk.category), ("correctness", "heavy", "browsers"))

    def test_passes_where_one_profile_keeps_one_ip(self):
        t = Target()
        run(t)
        self.assertEqual(t.metrics, {"isp_distinct_ips_per_profile": 1, "isp": "claimed"})
        # Both browsers and the profile were cleaned up.
        self.assertEqual(sorted(t.deleted), ["/v1/browsers/brw_0", "/v1/browsers/brw_1", "/v1/browsers/profiles/bpf_0"])

    def test_fails_where_two_browsers_of_one_profile_get_two_ips(self):
        with self.assertRaisesRegex(Fail, "two browsers from one profile left from 203.0.113.9 and 203.0.113.10"):
            run(Target(shared=False))

    def test_fails_where_the_exit_is_not_the_claimed_ip(self):
        with self.assertRaisesRegex(Fail, "exit lookup through the ISP IP saw 198.51.100.1"):
            run(Target(exit_ip="198.51.100.1"))

    def test_fails_where_a_release_gives_nothing_back(self):
        with self.assertRaisesRegex(Fail, "a second release"):
            run(Target(release_ok=False))

    def test_fails_where_a_caller_can_set_the_claim(self):
        with self.assertRaisesRegex(Fail, "kept the caller's browser_isp_claim"):
            run(Target(strips=False))

    def test_a_documented_refusal_leaves_nothing_behind(self):
        for code, name in [(400, "isp_unavailable"), (402, "isp_requires_payment"), (409, "isp_claim_limit"), (503, "isp_pool_exhausted")]:
            t = Target(refusal=(code, {"error": "x", "code": name}, 1))
            run(t)
            self.assertEqual(t.metrics, {"isp": name})
            self.assertEqual(t.browsers, {})

    def test_an_undocumented_refusal_fails(self):
        with self.assertRaisesRegex(Fail, "ISP create -> 500"):
            run(Target(refusal=(500, {"error": "boom"}, 1)))


if __name__ == "__main__":
    unittest.main()
