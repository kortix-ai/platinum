"""Offline oracle tests for browsers.proxy_targeting, not live platform evidence.

A fake target answers the way a control plane with managed-proxy targeting does (the 400s, the state's
zone in the page, the exit's place reported, mobile served or refused with the reason), and the way one
without it does (a strict proxy schema that refuses `state` outright)."""
import contextlib
import json
import unittest
from unittest import mock

import checks_browser_proxy_targeting as c
from checks_browser_proxy_targeting import PROVIDER_OVERRIDE, TARGETING_OVERRIDE
from core import Fail, REGISTRY


class Target:
    """providers: the ones this deployment serves, first = its own choice. place: where each provider's
    exits land for a case, {(provider, case): (city, region, asn)}; unlisted ones land in target."""
    def __init__(self, targeting=True, mobile=True, refusal=None, state_tz="America/Los_Angeles", flag=True, moscow_served=False,
                 providers=("iproyal", "brightdata", "massive"), place=None, sandbox_asn=7922):
        self.targeting, self.mobile, self.refusal, self.state_tz = targeting, mobile, refusal, state_tz
        self.flag, self.moscow_served, self.puts, self.patches = flag, moscow_served, [], []
        self.providers, self.place, self.sandbox_asn = list(providers), place or {}, sandbox_asn
        self.overrides = {}
        self.notes, self.metrics, self.deleted, self.tz, self.served = [], {}, [], {}, {}

    def reserve(self, n=1):
        pass

    def adopt(self, sid):
        pass

    def time(self, name, ms):
        pass

    def note(self, msg):
        self.notes.append(msg)

    def metric(self, name, value):
        self.metrics[name] = value

    def create_body(self, **extra):
        return {"template": "pt-base", **extra}

    def _on(self):
        return self.flag if TARGETING_OVERRIDE not in self.overrides else self.overrides[TARGETING_OVERRIDE]

    def _provider(self, proxy):
        want = self.overrides.get(PROVIDER_OVERRIDE)
        able = [p for p in self.providers if not (p == "iproyal" and proxy.get("asn"))]
        return want if want in able else able[0]

    def req(self, method, path, body=None, **_):
        if method == "PUT":
            old, self.flag = self.flag, body["value"]
            self.puts.append(body["value"])
            return 200, {"old": old}, 1
        if method == "PATCH":
            self.patches.append(body)
            old = dict(self.overrides)
            self.overrides.update(body.get("set") or {})
            for f in body.get("unset") or []:
                self.overrides.pop(f, None)
            return 200, {"ok": True, "old": old}, 1
        if method == "GET" and path == "/v1/me":
            return 200, {"orgId": "org_giga"}, 1
        if method == "GET" and path.startswith("/v1/sandboxes/"):
            return 200, {"id": path.rsplit("/", 1)[1], "metadata": {"residentialProvider": self.served.get(path.rsplit("/", 1)[1])}}, 1
        if method == "DELETE":
            self.deleted.append(path)
            return 200, {}, 1
        if path == "/v1/sandboxes":
            res = body["network"]["residential_proxy"]
            if not self._on():
                return 400, {"code": "residential_targeting_unsupported", "error": "... (residential.targeting_enabled)"}, 1
            return 201, {"id": "sbx_plain", "residential_exit": {"ip": "73.1.2.3", "country": "US", "city": "Austin", "region": "Texas",
                                                                "asn": self.sandbox_asn, "in_target": self.sandbox_asn == res["asn"]}}, 1
        proxy = body["proxy"]
        if not self.targeting and set(proxy) - {"type", "country"}:
            return 400, {"code": "invalid_request", "error": "proxy: Unrecognized key"}, 1
        if proxy.get("state") == "US-ZZ":
            return 400, {"code": "proxy_invalid", "error": "proxy: state US-ZZ is not an ISO 3166-2 subdivision of US"}, 1
        if proxy.get("city") and not proxy.get("country"):
            return 400, {"code": "proxy_invalid", "error": "proxy: city needs a country (or a state)"}, 1
        if proxy.get("state") == "California":
            return 400, {"code": "proxy_invalid", "error": "proxy: state must be an ISO 3166-2 subdivision code such as \"US-CA\""}, 1
        if proxy.get("state") == "US-CA" and proxy.get("country") == "FR":
            return 400, {"code": "proxy_invalid", "error": "proxy: state US-CA is not in country FR"}, 1
        if proxy.get("strict_target") and not (proxy.get("state") or proxy.get("city")):
            return 400, {"code": "proxy_invalid", "error": "proxy: strict_target needs a state or a city to hold the exit to"}, 1
        if proxy.get("asn") == "ASX":
            return 400, {"code": "proxy_invalid", "error": "proxy: asn must be an autonomous system number"}, 1
        if proxy.get("city") == "P\u0430ris":
            return 400, {"code": "proxy_invalid", "error": "proxy: city \"P\u0430ris\" mixes Latin and Cyrillic letters"}, 1
        if not self._on() and set(proxy) - {"type", "country"}:
            return 400, {"code": "residential_targeting_unsupported", "error": "proxy: ... switched off on this deployment (residential.targeting_enabled)"}, 1
        if proxy.get("city") == "Москва" and not self.moscow_served:
            return 400, {"code": "residential_targeting_unsupported", "error": "proxy: no residential provider ... (iproyal: a city name in Latin letters)"}, 1
        if self.refusal:
            return self.refusal[0], {"code": self.refusal[1], "error": "refused"}, 1
        if proxy.get("network") == "mobile" and not self.mobile:
            return 400, {"code": "residential_targeting_unsupported",
                         "error": "proxy: no residential provider on this deployment can target country US, the mobile pool (iproyal: no mobile pool)"}, 1
        sid = f"sbx_{len(self.tz)}"
        tz = self.state_tz if proxy.get("state") else "America/New_York"
        self.tz[sid] = tz
        provider = self._provider(proxy)
        self.served[sid] = provider
        case = "asn" if proxy.get("asn") else "city" if proxy.get("city") else "state"
        want = ("Chicago" if proxy.get("city") == "Chicago" else proxy.get("city"), "California" if proxy.get("state") else None, proxy.get("asn"))
        city, region, asn = self.place.get((provider, case), want)
        inside = all(x is None or x == y for x, y in zip(want, (city, region, asn))) if proxy.get("city") in (None, "Chicago") else False
        view = {"type": "managed", "country": "US", "state": proxy.get("state"), "city": proxy.get("city"), "asn": proxy.get("asn"),
                "network": proxy.get("network", "residential"), "exit_ip": "198.51.100.1", "exit_city": city or "Newark",
                "exit_region": region or "New Jersey", "exit_asn": asn, "exit_in_target": inside, "timezone": tz}
        return 201, {"id": f"brw_{sid}", "sandbox_id": sid, "proxy": view}, 1

    def exec(self, sid, cmd, timeout_ms=0, check_rc=True):
        return json.dumps({"tz": self.tz[sid], "language": "en-US"}) + "\n", "", 0


class ProxyTargeting(unittest.TestCase):
    def setUp(self):
        self._on, self._key = c.browsers_on, c._operator_key
        c.browsers_on = lambda ctx, template=True: contextlib.nullcontext()
        c._operator_key = lambda ctx: None
        self._sleep = mock.patch.object(c.time, "sleep", lambda s: None)
        self._sleep.start()

    def tearDown(self):
        c.browsers_on, c._operator_key = self._on, self._key
        self._sleep.stop()

    def test_registered_as_a_heavy_serial_correctness_check(self):
        chk = REGISTRY["browsers.proxy_targeting"]
        self.assertEqual((chk.category, chk.kind, chk.cost, chk.serial), ("browsers", "correctness", "heavy", True))

    def test_passes_with_targeting_and_records_the_exit_best_effort(self):
        t = Target()
        c.browsers_proxy_targeting(t)
        self.assertEqual(t.metrics["mobile"], "served")
        # New York is recorded, not asserted; the per-provider cases are asserted (here: the deployment's own choice).
        self.assertEqual(t.metrics["city_exit"]["exit_in_target"], False)
        self.assertEqual(t.metrics["per_provider"], "the deployment's own choice only: no operator credential to pin a provider")
        self.assertEqual(t.metrics["sandbox_exit"]["in_target"], True)
        self.assertEqual(len(t.deleted), 6)

    def test_mobile_refused_with_the_reason_passes(self):
        t = Target(mobile=False)
        c.browsers_proxy_targeting(t)
        self.assertTrue(t.metrics["mobile"].startswith("refused: proxy: no residential provider"))

    def test_a_documented_refusal_of_the_managed_proxy_passes_after_the_400s(self):
        t = Target(refusal=(402, "residential_proxy_requires_payment"))
        c.browsers_proxy_targeting(t)
        self.assertEqual(t.metrics["proxy_targeting"], "residential_proxy_requires_payment")

    def test_fails_without_targeting(self):
        with self.assertRaises(Fail):
            c.browsers_proxy_targeting(Target(targeting=False))

    def test_fails_when_the_state_does_not_set_the_zone(self):
        with self.assertRaisesRegex(Fail, "America/Los_Angeles"):
            c.browsers_proxy_targeting(Target(state_tz="America/New_York"))


    def test_flag_off_without_an_operator_credential_is_the_contract(self):
        t = Target(flag=False)
        c.browsers_proxy_targeting(t)
        self.assertEqual(t.metrics["proxy_targeting"], "switched off")

    def test_flag_off_is_switched_on_for_the_org_alone_and_back_never_the_flag(self):
        c._operator_key = lambda ctx: "op-key"
        t = Target(flag=False)
        c.browsers_proxy_targeting(t)
        self.assertEqual(t.puts, [], "the deployment's flag is never written")
        self.assertEqual(t.patches[0], {"set": {TARGETING_OVERRIDE: True}})
        self.assertEqual(t.patches[-1], {"unset": [TARGETING_OVERRIDE]})
        self.assertEqual(t.overrides, {}, "every override handed back")
        self.assertEqual(t.metrics["per_provider"], ["iproyal", "brightdata", "massive"])
        self.assertEqual(t.metrics["mobile"], "served")

    def test_each_provider_is_pinned_and_held_to_city_state_and_asn(self):
        c._operator_key = lambda ctx: "op-key"
        t = Target()
        c.browsers_proxy_targeting(t)
        pinned = [p["set"][PROVIDER_OVERRIDE] for p in t.patches if PROVIDER_OVERRIDE in (p.get("set") or {}) and p["set"][PROVIDER_OVERRIDE]]
        self.assertEqual(pinned, ["iproyal", "brightdata", "massive"])
        self.assertEqual(sorted(k for k in t.metrics if k.endswith(("_city", "_state", "_asn"))),
                         ["brightdata_asn", "brightdata_city", "brightdata_state", "iproyal_city", "iproyal_state",
                          "massive_asn", "massive_city", "massive_state"])
        self.assertEqual(t.overrides, {})

    def test_fails_when_a_provider_lands_a_city_state_or_asn_elsewhere(self):
        c._operator_key = lambda ctx: "op-key"
        for where, says in (((("massive", "city")), "massive: city"), (("iproyal", "state"), "iproyal: state"),
                            (("brightdata", "asn"), "brightdata: asn")):
            place = {where: ("Evanston", "Illinois", 701) if where[1] != "state" else (None, "Nevada", None)}
            with self.subTest(where=where):
                t = Target(place=place)
                with self.assertRaisesRegex(Fail, says):
                    c.browsers_proxy_targeting(t)
                self.assertEqual(t.overrides, {}, "overrides handed back on a failure too")

    def test_a_provider_the_deployment_does_not_serve_is_noted_not_asserted(self):
        c._operator_key = lambda ctx: "op-key"
        t = Target(providers=("brightdata",))
        c.browsers_proxy_targeting(t)
        self.assertEqual(t.metrics["per_provider"], ["brightdata"])
        self.assertTrue(any("iproyal does not serve this deployment" in n for n in t.notes))

    def test_fails_when_a_sandbox_asn_exit_is_elsewhere(self):
        with self.assertRaisesRegex(Fail, "residential_exit"):
            c.browsers_proxy_targeting(Target(sandbox_asn=701))

    def test_fails_when_a_city_with_no_latin_form_is_served(self):
        with self.assertRaisesRegex(Fail, "Москва was served"):
            c.browsers_proxy_targeting(Target(moscow_served=True))


class Contract(unittest.TestCase):
    """browsers.proxy_targeting_contract: the validation and the off refusal, no browser made."""
    def setUp(self):
        self._on = c.browsers_on
        c.browsers_on = lambda ctx, template=True: contextlib.nullcontext()

    def tearDown(self):
        c.browsers_on = self._on

    def test_registered_light_and_serial(self):
        chk = REGISTRY["browsers.proxy_targeting_contract"]
        self.assertEqual((chk.category, chk.kind, chk.cost, chk.serial), ("browsers", "correctness", "light", True))

    def test_validation_and_the_off_refusal_pass_and_nothing_is_made(self):
        t = Target(flag=False)
        c.browsers_proxy_targeting_contract(t)
        self.assertEqual(t.deleted, [])
        self.assertTrue(any("targeting is off" in n for n in t.notes))

    def test_targeting_on_is_noted_and_the_malformed_fields_still_hold(self):
        t = Target(flag=True)
        c.browsers_proxy_targeting_contract(t)
        self.assertTrue(any("targeting is on" in n for n in t.notes))

    def test_a_target_without_targeting_fails_on_the_malformed_fields(self):
        with self.assertRaises(Fail) as e:
            c.browsers_proxy_targeting_contract(Target(targeting=False))
        self.assertIn("malformed targeting", str(e.exception))

    def test_a_malformed_field_that_makes_a_browser_fails_and_deletes_it(self):
        t = Target(flag=True)
        real = t.req
        def req(method, path, body=None, **kw):
            if method == "POST" and path == "/v1/browsers" and body["proxy"].get("state") == "California":
                return 201, {"id": "brw_made"}, 1
            return real(method, path, body, **kw)
        t.req = req
        with self.assertRaises(Fail):
            c.browsers_proxy_targeting_contract(t)
        self.assertIn("/v1/browsers/brw_made", t.deleted)

    def test_a_documented_refusal_of_the_managed_proxy_is_noted(self):
        t = Target(flag=True, refusal=(402, "residential_proxy_requires_payment"))
        c.browsers_proxy_targeting_contract(t)
        self.assertTrue(any("managed proxy itself is refused" in n for n in t.notes))


if __name__ == "__main__":
    unittest.main()
