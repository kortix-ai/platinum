"""Local oracle for checks_web_footer_compare. It does not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_web_footer_compare as c
from core import Fail, REGISTRY

LINKS = "".join(f'<li><a href="{p}">x</a></li>' for p in c.COMPARE_DOCS)
FOOTER = f'<footer class="pt-site-foot"><ul><li><a href="/pricing">Pricing</a></li>{LINKS}</ul></footer>'


def run(page="<main>p</main>" + FOOTER, page_code=200, link_code=200):
    ctx = Mock()
    ctx.t.api = "https://api.platinum.dev"

    def fetch(url):
        if url.endswith(c.PAGE):
            return page_code, {}, page, 1.0
        return link_code, {}, "", 1.0

    with patch.object(c.web, "_fetch", side_effect=fetch), patch.object(c.web, "_behind_sso", return_value=False), \
            patch.object(c.web, "web_origin", return_value="https://www.platinum.dev"):
        c.web_footer_compare(ctx)
    return {m.args[0]: m.args[1] for m in ctx.metric.call_args_list}


class FooterCompareCheck(unittest.TestCase):
    def test_registered_light_web_check(self):
        spec = REGISTRY["web.footer_compare"]
        self.assertEqual((spec.category, spec.kind, spec.cost), ("web", "correctness", "light"))

    def test_passes_on_the_served_shape(self):
        self.assertEqual(run()["footer_compare_links"], len(c.COMPARE_DOCS))

    def test_a_footer_without_the_column_fails(self):
        with self.assertRaisesRegex(Fail, "does not link"):
            run(page='<footer class="pt-site-foot"><a href="/pricing">Pricing</a></footer>')

    def test_a_page_without_the_site_footer_fails(self):
        with self.assertRaisesRegex(Fail, "no site footer"):
            run(page="<main>p</main>")

    def test_a_missing_page_fails(self):
        with self.assertRaisesRegex(Fail, "/pricing -> 404"):
            run(page="", page_code=404)

    def test_a_link_to_a_404_fails(self):
        with self.assertRaisesRegex(Fail, "do not answer 200"):
            run(link_code=404)

    def test_a_link_outside_the_footer_does_not_count(self):
        with self.assertRaisesRegex(Fail, "does not link"):
            run(page=f"<main>{LINKS}</main>" + '<footer class="pt-site-foot"></footer>')


if __name__ == "__main__":
    unittest.main()
