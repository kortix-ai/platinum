"""Local oracle for checks_web_subprocessors. It does not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_web_subprocessors as c
from core import Fail, REGISTRY

FOOTER = '<footer class="pt-site-foot"><ul><li><a href="/privacy">Privacy policy</a></li><li><a href="/subprocessors">Subprocessors</a></li></ul></footer>'
ROWS = "".join(f'<tr><th scope="row">Vendor {i}</th><td>p</td><td>l</td></tr>' for i in range(12))
PAGE = (f"<main><h2>{c.GROUPS[0]}</h2><table>{ROWS}</table><h2>{c.GROUPS[1]}</h2>"
        '<p>email <a href="mailto:legal@kortix.com">legal@kortix.com</a></p></main>' + FOOTER)
DASH = '<script src="/_next/static/chunks/a.js" async=""></script>'


def run(page=PAGE, js='title:"Data processing addendum (DPA)"', page_code=200):
    ctx = Mock()
    ctx.t.api = "https://api.platinum.dev"

    def fetch(url):
        if url.endswith("/subprocessors"):
            return page_code, {}, page, 1.0
        if url.endswith("/dashboard"):
            return 200, {}, DASH, 1.0
        return (200, {}, js, 1.0) if url.endswith("/a.js") else (404, {}, "", 1.0)

    with patch.object(c.web, "_fetch", side_effect=fetch), patch.object(c.web, "_behind_sso", return_value=False), \
            patch.object(c.web, "web_origin", return_value="https://www.platinum.dev"):
        c.web_subprocessors(ctx)
    return {m.args[0]: m.args[1] for m in ctx.metric.call_args_list}


class SubprocessorsCheck(unittest.TestCase):
    def test_registered_light_web_check(self):
        spec = REGISTRY["web.subprocessors"]
        self.assertEqual((spec.category, spec.kind, spec.cost), ("web", "correctness", "light"))

    def test_passes_on_the_served_shape(self):
        m = run()
        self.assertEqual(m["subprocessor_rows"], 12)
        self.assertEqual(m["dpa_row_markers"], 1)

    def test_a_missing_page_fails(self):
        with self.assertRaisesRegex(Fail, "/subprocessors -> 404"):
            run(page="", page_code=404)

    def test_too_few_rows_fails(self):
        with self.assertRaisesRegex(Fail, "3 vendor rows"):
            run(page=PAGE.replace(ROWS, ROWS[: ROWS.index("Vendor 3") - len('<tr><th scope="row">')]))

    def test_no_way_to_the_dpa_fails(self):
        with self.assertRaisesRegex(Fail, "no way to get the DPA"):
            run(page=PAGE.replace("legal@kortix.com", "someone"))

    def test_footer_without_the_link_fails(self):
        with self.assertRaisesRegex(Fail, "footer does not link"):
            run(page=PAGE.replace('<li><a href="/subprocessors">Subprocessors</a></li>', ""))

    def test_dashboard_without_the_dpa_row_fails(self):
        with self.assertRaisesRegex(Fail, "carries 'Data processing addendum"):
            run(js="nothing here")


if __name__ == "__main__":
    unittest.main()
