"""Local oracle tests for checks_web_home; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_web_home as h
from core import Fail, REGISTRY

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


if __name__ == "__main__":
    unittest.main()
