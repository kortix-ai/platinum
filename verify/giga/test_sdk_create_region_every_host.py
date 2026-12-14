"""Local tests for sdk.create_region_every_host against fake hosts: which GET /v1/regions api_urls the check asks
(the hosts the TypeScript SDK's region map would hold, regional.ts regionalHost()), that it never sends the key
elsewhere, that a single-region API passes on the default host alone, and that two hosts naming different create
regions fail. They do not replace the live check."""
import os
import re
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import checks_sdk_create_region as cr
from core import Fail

HOME = "https://api.platinum.dev"
US = "https://us-east.api.platinum.dev"


class FakeHosts:
    def __init__(self, api, regions, me):
        self.t = SimpleNamespace(api=api, key="k_test")
        self.regions, self.me = regions, me
        self.asked, self.times, self.metrics, self.notes = [], {}, {}, []

    def req(self, method, path, body=None, base_url=None, headers=None, **_):
        origin = base_url or self.t.api
        if base_url is not None:
            assert headers == {"Authorization": "Bearer k_test"}
        if path == "/v1/regions":
            return 200, self.regions, 5.0
        self.asked.append(origin)
        answer = self.me[origin]
        return (answer(len(self.asked)) if callable(answer) else (200, answer)) + (7.0,)

    def time(self, name, ms):
        self.times.setdefault(name, []).append(ms)

    def metric(self, name, value):
        self.metrics[name] = value

    def note(self, msg):
        self.notes.append(msg)


def me(create=None, browser=None, org="org_1"):
    return {"orgId": org, "role": "org", **({"create_region": create} if create else {}),
            **({"browser_create_region": browser} if browser else {})}


class EveryHost(unittest.TestCase):
    def run_check(self, ctx):
        with patch.object(cr, "request_pause", lambda ctx, s: None):
            cr.create_region_every_host(ctx)

    def test_two_hosts_that_agree_pass(self):
        ctx = FakeHosts(HOME, [{"region": "eu-west", "api_url": HOME}, {"region": "us-east", "api_url": US}],
                        {HOME: me("us-east", "us-east"), US: me("us-east", "us-east")})
        self.run_check(ctx)
        self.assertEqual(ctx.asked, [HOME, US])
        self.assertEqual(ctx.metrics, {"create_region_hosts": 2, "create_region": "us-east", "browser_create_region": "us-east"})

    def test_single_region_passes_on_the_default_host_alone(self):
        lane = "http://10.0.0.5:3000"
        ctx = FakeHosts(lane, [{"region": "eu-west", "api_url": lane}], {lane: me("eu-west")})
        self.run_check(ctx)
        self.assertEqual(ctx.asked, [lane])
        self.assertIn("one host", ctx.notes[-1])

    def test_no_regions_listed_still_reads_the_default_host(self):
        dev = "https://api-dev.platinum.dev"
        ctx = FakeHosts(dev, [], {dev: me()})
        self.run_check(ctx)
        self.assertEqual(ctx.asked, [dev])

    def test_the_hosted_seed_is_read_when_regions_leaves_it_out(self):
        ctx = FakeHosts(HOME, [{"region": "eu-west", "api_url": HOME}], {HOME: me("us-east"), US: me("us-east")})
        self.run_check(ctx)
        self.assertEqual(ctx.asked, [HOME, US])

    def test_an_unreachable_regional_host_is_noted_after_a_second_try(self):
        ctx = FakeHosts(HOME, [], {HOME: me("us-east"), US: lambda n: (0, {"error": "connection refused"})})
        self.run_check(ctx)
        self.assertEqual(ctx.asked, [HOME, US, US])
        self.assertIn("could not be reached", ctx.notes[0])
        self.assertEqual(ctx.metrics["create_region_hosts"], 1)

    def test_an_unreachable_default_host_fails(self):
        ctx = FakeHosts(HOME, [], {HOME: lambda n: (0, {"error": "connection refused"}), US: me("us-east")})
        with self.assertRaisesRegex(Fail, "HTTP 0"):
            self.run_check(ctx)

    def test_hosts_the_sdk_refuses_are_never_asked(self):
        refused = ["https://evil.example", "https://sa-east.platinum.dev", "http://us-west.api.platinum.dev",
                   "https://eu-north.api.platinum.dev:8443", "https://u:p@ap.api.platinum.dev"]
        ctx = FakeHosts(HOME, [{"region": f"r{i}", "api_url": u} for i, u in enumerate([US] + refused)],
                        {HOME: me("us-east"), US: me("us-east")})
        self.run_check(ctx)
        self.assertEqual(ctx.asked, [HOME, US])
        self.assertIn("never sends a credential", ctx.notes[0])
        self.assertEqual(sorted(cr._SEED[HOME]), [US])

    def test_a_field_one_host_leaves_out_decides_nothing(self):
        ctx = FakeHosts(HOME, [{"region": "us-east", "api_url": US}], {HOME: me("us-east", "us-east"), US: me(browser="us-east")})
        self.run_check(ctx)

    def test_two_hosts_naming_different_regions_fail_after_two_more_reads(self):
        ctx = FakeHosts(HOME, [{"region": "us-east", "api_url": US}], {HOME: me("eu-west"), US: me("us-east")})
        with self.assertRaisesRegex(Fail, "differently"):
            self.run_check(ctx)
        self.assertEqual(ctx.asked, [HOME, US] * 3)

    def test_a_disagreement_that_heals_on_the_second_read_passes(self):
        ctx = FakeHosts(HOME, [{"region": "us-east", "api_url": US}],
                        {HOME: me("us-east"), US: lambda n: (200, me("eu-west" if n <= 2 else "us-east"))})
        self.run_check(ctx)
        self.assertEqual(len(ctx.asked), 4)

    def test_a_host_that_does_not_answer_fails(self):
        ctx = FakeHosts(HOME, [{"region": "us-east", "api_url": US}], {HOME: me("us-east"), US: lambda n: (401, {"code": "unauthorized"})})
        with self.assertRaisesRegex(Fail, "HTTP 401"):
            self.run_check(ctx)

    def test_a_value_that_is_not_a_region_name_fails(self):
        ctx = FakeHosts(HOME, [], {HOME: me("https://evil.example")})
        with self.assertRaisesRegex(Fail, "not a region name"):
            self.run_check(ctx)

    def test_another_org_on_a_regional_host_fails(self):
        ctx = FakeHosts(HOME, [{"region": "us-east", "api_url": US}], {HOME: me("us-east"), US: me("us-east", org="org_2")})
        with self.assertRaisesRegex(Fail, "not the same caller"):
            self.run_check(ctx)

    def test_seed_mirrors_the_sdk(self):
        src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "packages", "sdk-ts", "src", "regional.ts")).read()
        block = re.search(r"KNOWN_REGIONAL_HOSTS[^=]*= Object\.freeze\(\{(.*?)\}\)", src, re.S).group(1)
        hosts = set(re.findall(r"'(https://[^']+)'", block))
        self.assertEqual(set(cr._SEED[HOME]), hosts - {HOME})

    def test_sdk_host_mirrors_regional_host(self):
        self.assertEqual(cr._sdk_host(HOME, US + "/"), US)
        self.assertIsNone(cr._sdk_host(HOME, "https://evil.example"))
        self.assertIsNone(cr._sdk_host(HOME, "https://sa-east.platinum.dev"))
        self.assertIsNone(cr._sdk_host(HOME, "http://us-east.api.platinum.dev"))
        self.assertIsNone(cr._sdk_host(HOME, "https://us-east.api.platinum.dev:8443"))
        self.assertEqual(cr._sdk_host("http://127.0.0.1:3000", "http://localhost:4000"), "http://localhost:4000")
        self.assertIsNone(cr._sdk_host("http://10.0.0.5:3000", "http://10.0.0.6:3000"))


if __name__ == "__main__":
    unittest.main()
