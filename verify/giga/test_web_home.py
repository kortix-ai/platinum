"""Local oracle tests for checks_web_home; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_web_home as h
from core import Fail, REGISTRY, Skip

# The home page markup as next start renders it (the About image, before and after this change).
PROD_IMG = '<img src="/team.png" alt="The Kortix team" style="width:100%;height:auto"/>'
FIXED_IMG = '<img src="/team.webp" width="1600" height="900" loading="lazy" decoding="async" alt="The Kortix team" style="width:100%"/>'


def run(body, sizes):
    ctx = Mock()
    with patch.object(h.brand, "_follow", return_value=("https://www.platinum.dev/", 200, {}, body, [200])), \
         patch.object(h, "_size", side_effect=lambda url: sizes[url.rsplit("/", 1)[-1]]):
        h._assert_home_images(ctx, "https://www.platinum.dev")
    return {c.args[0]: c.args[1] for c in ctx.metric.call_args_list}


class Images(unittest.TestCase):
    def test_parses_src_and_lazy(self):
        self.assertEqual(h.images(PROD_IMG + FIXED_IMG + '<img alt="no src"/>'), [("/team.png", False), ("/team.webp", True)])

    def test_registered_light_web_check(self):
        c = REGISTRY["web.home_images"]
        self.assertEqual((c.category, c.cost), ("web", "light"))

    def test_prod_shape_fails_on_the_eager_566_kb_png(self):
        with self.assertRaises(Fail) as e:
            run(f"<html>{PROD_IMG}</html>", {"team.png": 579248})
        self.assertIn("/team.png 565 KB", str(e.exception))

    def test_fixed_page_passes_and_counts_no_eager_bytes(self):
        m = run(f"<html>{FIXED_IMG}<img src=\"/logo.svg\"/></html>", {"logo.svg": 900, "team.webp": 66332})
        self.assertEqual(m["home_eager_image_kb"], 0.9)   # only the small eager logo; the lazy photo is not counted
        self.assertEqual(m["home_images"], 2)

    def test_a_small_but_eager_team_photo_still_fails(self):
        with self.assertRaises(Fail) as e:
            run('<img src="/team.webp" width="1600" height="900"/>', {"team.webp": 66332})
        self.assertIn("not loading=lazy", str(e.exception))

    def test_no_team_photo_passes_now_that_about_is_parked(self):
        m = run('<img src="/x.png" loading="lazy"/>', {})
        self.assertEqual(m["home_team_photo"], 0)


# The served headers (KRTX-5867), cut to what phone_header_problems reads.
ACTIONS = ('<div class="pt-site-actions"><a href="https://github.com/kortix-ai/platinum" target="_blank" rel="noopener noreferrer" '
           'class="pt-site-signin pt-site-star" aria-label="Star Platinum on GitHub">Star</a>'
           '<button type="button" class="pt-site-menu-btn" aria-expanded="false" aria-controls="_R_1_">Menu</button>'
           '<div id="_R_1_" class="pt-site-sheet" hidden=""><a href="/pricing">Pricing</a></div></div>')
LOGO = '<a class="pt-brand-link" href="/">Platinum</a>'
HOME = f'<main><header class="pt-site-top pt-home-top"><div class="pt-site-bar">{LOGO}{ACTIONS}</div></header></main>'
# /pricing: other useId values, and its own link marked current
PRICING_ACTIONS = ACTIONS.replace("_R_1_", "_R_9_").replace('href="/pricing"', 'href="/pricing" aria-current="page"')
PRICING = f'<header class="pt-site-top"><div class="pt-site-bar">{LOGO}{PRICING_ACTIONS}</div></header>'
# the home page before: the section tab bar, its star a wide-bar tab
OLD_HOME = '<div class="pt-frame-b flex sticky top-0 z-20 pt-tabbar"><a href="https://github.com/kortix-ai/platinum">Star</a></div>'


class PhoneHeader(unittest.TestCase):
    def test_registered_light_web_check(self):
        c = REGISTRY["web.home_phone_header"]
        self.assertEqual((c.category, c.cost), ("web", "light"))

    def test_the_home_page_before_has_no_phone_header(self):
        self.assertEqual(h.phone_header_problems(OLD_HOME, PRICING), ["/ has no phone header (header.pt-site-top.pt-home-top)"])

    def test_the_same_actions_as_pricing_pass_whatever_their_ids_and_current_page(self):
        self.assertEqual(h.phone_header_problems(HOME, PRICING), [])

    def test_a_missing_star_or_menu_or_a_different_sheet_fails(self):
        no_star = HOME.replace('aria-label="Star Platinum on GitHub"', "")
        self.assertIn("no Star on GitHub to https://github.com/kortix-ai/platinum", h.phone_header_problems(no_star, PRICING))
        no_menu = HOME.replace('class="pt-site-menu-btn"', 'class="x"')
        self.assertIn("no closed Menu button", h.phone_header_problems(no_menu, PRICING))
        other = PRICING.replace('href="/pricing"', 'href="/docs"')
        self.assertEqual(h.phone_header_problems(HOME, other), ["the phone header's star, buttons and Menu sheet differ from /pricing's"])

    def test_a_build_with_the_switch_off_is_judged_as_shipped(self):
        """Off (the default) is what that build serves: it passes with the switch recorded, it does not skip (a Skip
        fails the release gate's Features verdict)."""
        ctx = Mock()
        pages = {"/": OLD_HOME, "/pricing": PRICING}
        with patch.object(h.brand, "_follow", side_effect=lambda url: (url, 200, {}, pages[url.split("platinum.dev", 1)[1]], [200])):
            h._assert_phone_header(ctx, "https://www.platinum.dev")
        ctx.metric.assert_called_once_with("home_phone_nav_switch", "off")
        self.assertIn("NEXT_PUBLIC_SITE_PHONE_NAV", ctx.note.call_args[0][0])

    def test_a_build_with_the_switch_off_still_needs_the_pricing_site_header(self):
        pages = {"/": OLD_HOME, "/pricing": "<main>no header</main>"}
        with patch.object(h.brand, "_follow", side_effect=lambda url: (url, 200, {}, pages[url.split("platinum.dev", 1)[1]], [200])):
            with self.assertRaises(Fail) as e:
                h._assert_phone_header(Mock(), "https://www.platinum.dev")
        self.assertIn("/pricing has no site header", str(e.exception))

    def test_the_check_reads_both_pages(self):
        ctx = Mock()
        pages = {"/": HOME, "/pricing": PRICING}
        with patch.object(h.brand, "_follow", side_effect=lambda url: (url, 200, {}, pages[url.split("platinum.dev", 1)[1]], [200])):
            h._assert_phone_header(ctx, "https://www.platinum.dev")
        ctx.metric.assert_called_once_with("home_phone_header_problems", 0)


if __name__ == "__main__":
    unittest.main()
