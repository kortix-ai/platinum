"""Local oracle tests for checks_web_grid; they do not replace the live check."""
import unittest

import checks_web_grid as g
from core import REGISTRY

GOOD = '<div class="landing-root pt-site pl-root"><header class="pt-site-top"><span class="pt-wordmark">PLATINUM</span></header>'
PRICING = GOOD + '<div class="pl-row" id="pricing"><div class="pl-price">calc</div></div><div class="pl-row pl-row-wave"></div>'


class Grid(unittest.TestCase):
    def test_registered_light_web_check(self):
        c = REGISTRY["web.grid_pages"]
        self.assertEqual((c.category, c.cost), ("web", "light"))

    def test_a_grid_page_passes(self):
        self.assertEqual(g.page_problems("/blog", 200, 200, GOOD), [])
        self.assertEqual(g.page_problems("/pricing", 200, 200, PRICING), [])

    def test_the_old_pricing_redirect_fails(self):
        self.assertEqual(g.page_problems("/pricing", 307, 200, ""), ["/pricing -> 307, wanted 200"])

    def test_a_page_off_the_grid_fails(self):
        probs = g.page_problems("/terms", 200, 200, '<header class="pt-site-top">')
        self.assertIn("/terms has no 'pl-root'", probs)
        self.assertIn("/terms has no 'pt-wordmark'", probs)

    def test_the_streamed_404_passes(self):
        flight = '[\\"$\\",\\"header\\",null,{\\"className\\":\\"pt-site-top\\"}] <div class="landing-root pt-site pl-root pt-status">'
        self.assertEqual(g.page_problems("/x", 404, 404, flight), [])
        self.assertTrue(g.page_problems("/x", 404, 404, "<p>Not found</p>"))

    def test_pricing_without_the_calculator_fails(self):
        self.assertIn("/pricing has no 'class=\"pl-price'", g.page_problems("/pricing", 200, 200, GOOD))


if __name__ == "__main__":
    unittest.main()
