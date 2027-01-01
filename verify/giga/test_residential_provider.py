"""Offline oracle tests for network.residential_provider_recorded, not live platform evidence.

A fake target answers the way a control plane with the provider record does (the caller's
residentialProvider dropped on create, the serving provider recorded after a proxied request), and the
ways one without it, or with a broken proxy, does."""
import unittest

import checks_residential_provider as c
from core import Fail, REGISTRY


class Target:
    """A fake deployment: `strips` the reserved key on create; `records` a provider once traffic flows."""

    def __init__(self, residential=True, strips=True, records="brightdata", same_ip=False, refusal=None):
        self.residential, self.strips, self.records, self.same_ip, self.refusal = residential, strips, records, same_ip, refusal
        self.boxes, self.notes, self.metrics, self.bodies = {}, [], {}, []

    def create_body(self, metadata=None, **extra):
        return {"template": "pt-base", "metadata": {"giga_run": "offline", **(metadata or {})}, **extra}

    def reserve(self, n=1):
        pass

    def adopt(self, sid):
        pass

    def wait_state(self, sid, states, timeout=0):
        pass

    def req(self, method, path, body=None, **_):
        if method == "POST":
            self.bodies.append(body)
            if body.get("network") and not self.residential:
                return self.refusal
            meta = dict(body["metadata"])
            if self.strips:
                meta.pop("residentialProvider", None)
            sid = f"sbx_{len(self.boxes)}"
            self.boxes[sid] = {"id": sid, "metadata": meta, "residential": bool(body.get("network"))}
            return 201, dict(self.boxes[sid]), 1
        sid = path.rsplit("/", 1)[1]
        return 200, dict(self.boxes[sid]), 1

    def exec(self, sid, cmd, timeout_ms=0, check_rc=True):
        box = self.boxes[sid]
        if self.records and box["residential"]:
            box["metadata"] = {**box["metadata"], "residentialProvider": self.records}
        return ("203.0.113.9\n\n" + ("203.0.113.9" if self.same_ip else "51.15.0.4") + "\n"), "", 0

    def note(self, msg):
        self.notes.append(msg)

    def metric(self, name, value):
        self.metrics[name] = value


class ResidentialProviderRecorded(unittest.TestCase):
    def test_registered_as_a_light_correctness_check(self):
        chk = REGISTRY["network.residential_provider_recorded"]
        self.assertEqual((chk.kind, chk.cost, chk.category), ("correctness", "light", "network"))

    def test_passes_where_the_provider_is_recorded_and_the_caller_value_dropped(self):
        t = Target()
        c.residential_provider_recorded(t)
        self.assertEqual(t.metrics, {"residential_provider": "brightdata"})
        self.assertEqual(t.bodies[0]["network"], {"residential_proxy": {"bypass": ["checkip.amazonaws.com"]}})
        self.assertEqual(t.bodies[0]["metadata"]["residentialProvider"], c.PICK)

    def test_fails_where_the_create_keeps_the_caller_value(self):
        with self.assertRaisesRegex(Fail, "kept the caller's residentialProvider"):
            c.residential_provider_recorded(Target(strips=False))

    def test_fails_where_no_provider_is_recorded(self):
        with self.assertRaisesRegex(Fail, "residentialProvider=None"):
            c.residential_provider_recorded(Target(records=None))

    def test_fails_where_the_proxied_request_leaves_from_the_host(self):
        with self.assertRaisesRegex(Fail, "host's own address"):
            c.residential_provider_recorded(Target(same_ip=True))

    def test_a_documented_refusal_still_checks_the_caller_value_on_a_plain_sandbox(self):
        for refusal in [(400, {"code": "residential_proxy_unavailable"}, 1), (402, {"code": "residential_proxy_requires_payment"}, 1),
                        (503, {"code": "residential_proxy_budget_exhausted"}, 1)]:
            t = Target(residential=False, refusal=refusal)
            c.residential_provider_recorded(t)
            self.assertEqual(len(t.bodies), 2)
            self.assertNotIn("network", t.bodies[1])
            self.assertEqual(t.metrics, {"residential_provider": refusal[1]["code"]})
            with self.assertRaisesRegex(Fail, "kept the caller's residentialProvider"):
                c.residential_provider_recorded(Target(residential=False, refusal=refusal, strips=False))

    def test_an_undocumented_refusal_fails(self):
        with self.assertRaisesRegex(Fail, "residential create -> 500"):
            c.residential_provider_recorded(Target(residential=False, refusal=(500, {"error": "boom"}, 1)))


if __name__ == "__main__":
    unittest.main()
