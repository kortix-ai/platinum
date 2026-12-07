"""Local oracle for checks_browsers_warm_pool: how it tells a claimed browser from a cold one, and what
it calls a fingerprint shared across claims. It does not replace the live check."""
import unittest

import checks_browsers_warm_pool as c


class WarmPoolOracle(unittest.TestCase):
    def test_claimed_is_a_sandbox_made_before_the_create(self):
        self.assertTrue(c.claimed_from_pool("2026-12-05T20:00:10.000Z", "2026-12-05T20:00:02.000Z"))
        # A cold create's sandbox row follows its browser row by tens of ms.
        self.assertFalse(c.claimed_from_pool("2026-12-05T20:00:10.000Z", "2026-12-05T20:00:10.040Z"))
        self.assertFalse(c.claimed_from_pool("2026-12-05T20:00:10.000Z", "2026-12-05T20:00:09.500Z"))

    def test_env_lines(self):
        self.assertEqual(c.env_lines("PT_BROWSER_A=1\nPT_BROWSER_B=x=y\n\n"), {"PT_BROWSER_A": "1", "PT_BROWSER_B": "x=y"})

    def test_camo(self):
        a = {"PT_BROWSER_UA": "u1", "PT_BROWSER_GPU": "g1", "PT_BROWSER_SUM": "s1"}
        b = {"PT_BROWSER_UA": "u1", "PT_BROWSER_GPU": "g2", "PT_BROWSER_SUM": "s2"}
        self.assertEqual(c.camo_problems(a, b, dict(a)), [])
        # The same seed twice: a shared fingerprint (the sum is not a seed-drawn line).
        self.assertEqual(c.camo_problems(a, dict(a, PT_BROWSER_SUM="other"), dict(a)), ["two claimed browsers present the same fingerprint"])
        self.assertIn("differ from a cold create's", c.camo_problems(a, b, {"PT_BROWSER_UA": "u"})[0])


if __name__ == "__main__":
    unittest.main()
