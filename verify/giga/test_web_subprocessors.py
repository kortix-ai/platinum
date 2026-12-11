"""Local oracle for checks_web_subprocessors. It does not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_web_subprocessors as c
from core import Fail, REGISTRY

FOOTER = '<footer class="pt-site-foot"><ul><li><a href="/privacy">Privacy policy</a></li><li><a href="/subprocessors">Subprocessors</a></li></ul></footer>'
ROWS = "".join(f'<tr role="row"><th role="rowheader" scope="row">Vendor {i}</th><td>p</td><td>l</td></tr>' for i in range(12))
# The legal head prints legal@kortix.com on every legal page, as the server does.
HEAD = '<p class="lg-meta"><span>Questions: <a href="mailto:legal@kortix.com">legal@kortix.com</a></span></p>'
DPA_EMAIL = '<p class="lg-dpa">To request our Data Processing Addendum, email <a href="mailto:legal@kortix.com">legal@kortix.com</a>.</p>'
DPA_LINK = ('<p class="lg-dpa">Owners and admins can <a href="https://prod-documenso-a2cb4d59aae6d935.apps.kortix.com/d/AbC_1-2" '
            'target="_blank">sign the Data Processing Addendum</a> online.</p>')
PAGE = (f"{HEAD}<main><h2>{c.GROUPS[0]}</h2><table>{ROWS}</table><h2>{c.GROUPS[1]}</h2>{DPA_EMAIL}</main>" + FOOTER)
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
            run(page=PAGE.replace(ROWS, ROWS[: ROWS.index('<tr role="row"><th role="rowheader" scope="row">Vendor 3')]))

    def test_no_way_to_the_dpa_fails_even_with_the_address_in_the_head(self):
        with self.assertRaisesRegex(Fail, "no way to get the DPA"):
            run(page=PAGE.replace(DPA_EMAIL, ""))

    def test_the_signing_link_counts(self):
        self.assertEqual(run(page=PAGE.replace(DPA_EMAIL, DPA_LINK))["subprocessor_rows"], 12)

    def test_a_signing_link_elsewhere_does_not_count(self):
        with self.assertRaisesRegex(Fail, "no way to get the DPA"):
            run(page=PAGE.replace(DPA_EMAIL, DPA_LINK.replace("prod-documenso-a2cb4d59aae6d935.apps.kortix.com", "evil.example")))

    def test_footer_without_the_link_fails(self):
        with self.assertRaisesRegex(Fail, "footer does not link"):
            run(page=PAGE.replace('<li><a href="/subprocessors">Subprocessors</a></li>', ""))

    def test_dashboard_without_the_dpa_row_fails(self):
        with self.assertRaisesRegex(Fail, "carries 'Data processing addendum"):
            run(js="nothing here")


if __name__ == "__main__":
    unittest.main()
