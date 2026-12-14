"""Local tests for checks_browsers_live_image's pure parts; they do not replace the live checks."""
import unittest

import checks_browsers_live_image as c
from core import REGISTRY


class LiveImageChecks(unittest.TestCase):
    def test_are_serial_heavy_correctness_checks(self):
        for name in ("browsers.live_image_randomness", "browsers.live_image"):
            spec = REGISTRY[name]
            self.assertTrue(spec.serial, name)
            self.assertEqual((spec.kind, spec.cost), ("correctness", "heavy"), name)

    def test_the_probe_draws_64_browser_process_ids(self):
        self.assertEqual(c.CONTEXTS, 64)
        self.assertIn("for (let i = 0; i < 64; i++)", c._RNG_JS)
        self.assertIn("Target.createBrowserContext", c._RNG_JS)

    def test_only_intel_with_rdrand_qualifies(self):
        self.assertTrue(c.qualifies({"vendor": "GenuineIntel", "rdrand": "1"}))
        for g in ({"vendor": "GenuineIntel", "rdrand": "0"}, {"vendor": "AuthenticAMD", "rdrand": "1"}, {}):
            self.assertFalse(c.qualifies(g))
        self.assertTrue(c.resumed_live({"log": ["[pt-browser] restored from a live image: live"]}))
        self.assertFalse(c.resumed_live({"log": ["[pt-browser] restored from a live image: restart vendor:AuthenticAMD"]}))

    def test_under_the_any_cpu_grant_every_cpu_qualifies_and_a_clone_must_say_it_reseeded(self):
        for g in ({"vendor": "AuthenticAMD", "rdrand": "1"}, {"vendor": "GenuineIntel", "rdrand": "0"}, {}):
            self.assertTrue(c.qualifies(g, any_cpu=True))
        self.assertTrue(c.reseeded({"reseeded": "1", "log": []}))
        self.assertTrue(c.reseeded({"log": ["[pt-browser] live image: random state reseeded (7 fork flags set to 0, 0 unrecorded processes read) in 3 ms"]}))
        for g in ({"reseeded": "0", "log": ["[pt-browser] restored from a live image: live"]}, {}, {"reseeded": ""}):
            self.assertFalse(c.reseeded(g))

    def test_a_restart_names_its_reasons_and_only_the_images_own_profile_is_a_refusal(self):
        self.assertIsNone(c.restart_reasons({"log": ["[pt-browser] restored from a live image: live"]}))
        self.assertEqual(c.restart_reasons({"log": ["[pt-browser] restored from a live image: restart profile"]}), ["profile"])
        self.assertEqual(c.restart_reasons({"log": ["x", "[pt-browser] restored from a live image: restart vendor:AuthenticAMD no-rdrand"]}),
                         ["vendor:AuthenticAMD", "no-rdrand"])
        self.assertEqual(str(c.Refused({"unsafe": "a GCM check-in (000003.log)"})), "a GCM check-in (000003.log)")
        self.assertTrue("a GCM check-in (000003.log, CURRENT)".startswith(c.KNOWN_REFUSAL))
        self.assertFalse("a UMA client id (client_id2)".startswith(c.KNOWN_REFUSAL))
        self.assertEqual(c._kv("unsafe=a GCM check-in (000003.log, CURRENT) \n")["unsafe"], "a GCM check-in (000003.log, CURRENT)")

    def test_the_overrides_are_put_back_as_they_were(self):
        keys = [c.OVERRIDE, c.ANY_CPU]
        self.assertEqual(c.restore_body(keys, {}), {"unset": keys})
        self.assertEqual(c.restore_body(keys, None), {"unset": keys})
        self.assertEqual(c.restore_body(keys, {c.OVERRIDE: False, c.ANY_CPU: 1}), {"set": {c.OVERRIDE: False}, "unset": [c.ANY_CPU]})
        self.assertEqual(c.restore_body(keys, {c.OVERRIDE: True, c.ANY_CPU: True}), {"set": {c.OVERRIDE: True, c.ANY_CPU: True}})
        self.assertEqual(c.restore_body([c.OVERRIDE], {c.ANY_CPU: True}), {"unset": [c.OVERRIDE]})

    def _clone(self, i, **over):
        v = {"newTarget": f"T{i}", "rand": f"r{i}", "math": f"m{i}", "uuid": f"u{i}", "firstTab": f"f{i}",
             "contexts": [f"C{i}-{k}" for k in range(64)],
             "hellos": [{"random": f"h{i}a", "share": f"s{i}a"}, {"random": f"h{i}b", "share": f"s{i}b"}]}
        v.update(over)
        return v

    def test_no_repeat_across_distinct_clones(self):
        self.assertEqual(c.repeats([self._clone(i) for i in range(3)]), {})
        self.assertEqual(c.missing([self._clone(i) for i in range(3)]), [])

    def test_a_value_two_clones_share_is_named_by_what_it_is(self):
        clones = [self._clone(0), self._clone(1, rand="r0"), self._clone(2, hellos=[{"random": "h0b", "share": "s2a"}, {"random": "h2b", "share": "s2b"}])]
        self.assertEqual(c.repeats(clones), {"getRandomValues": ["r0"], "TLS ClientHello random": ["h0b"]})
        # The same value twice inside one clone (two hellos) is not a repeat between clones.
        one = self._clone(0, hellos=[{"random": "same", "share": "x"}, {"random": "same", "share": "y"}])
        self.assertEqual(c.repeats([one, self._clone(1)]), {})

    def test_a_value_not_drawn_is_named(self):
        self.assertEqual(c.missing([self._clone(0, rand=None), self._clone(1, hellos=[{"random": "a", "share": "b"}]),
                                    self._clone(2, contexts=["x"] * 10)]),
                         ["clone 0: rand", "clone 1: 1 TLS ClientHellos", "clone 2: 10 browser context ids"])

    def test_any_browser_process_id_two_clones_share_fails(self):
        # One of 65 ids: a context id of one clone equal to another clone's new-tab id.
        clones = [self._clone(0), self._clone(1, newTarget="C0-17")]
        self.assertEqual(c.repeats(clones), {"browser-process id": ["C0-17"]})

    def test_guest_lines(self):
        self.assertEqual(c._kv("mode=live\nvendor=AuthenticAMD\nboot=abc\nlog=one\nlog=two\n"),
                         {"mode": "live", "vendor": "AuthenticAMD", "boot": "abc", "log": ["one", "two"]})


if __name__ == "__main__":
    unittest.main()
