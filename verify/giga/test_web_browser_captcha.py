"""Local oracle tests for checks_web_browser_captcha; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_web_browser_captcha as c
from core import Fail, REGISTRY

PAGE = ('<script src="/_next/static/chunks/a.js" async=""></script>'
        '<script src="/_next/static/chunks/b.js" async=""></script>')
# As the minifier leaves them (BrowserView.tsx, browser-view.ts).
NEW_JS = ('const Oe={solving:"Solving CAPTCHA…",solved:"CAPTCHA solved",needs:"CAPTCHA needs you"};'
          'r.get("/v1/browsers/".concat(n,"/captcha?limit=1"),{quiet:!0});'
          'h("button",{type:"button",className:"bv-chip needs",disabled:!t,onClick:o,"aria-label":a+": take control to solve it"})')
# The view before the chip (#4177): an address bar with no chip.
OLD_JS = 'h("form",{className:"bv-omni"+(f?" focus":"")},h("input",{"aria-label":"Address and search bar"}))'


def run(js_by_path):
    ctx = Mock()

    def fetch(url):
        if url.endswith("/dashboard"):
            return 200, {}, PAGE, 1.0
        path = url.split("/chunks/")[-1]
        return (200, {}, js_by_path[path], 1.0) if path in js_by_path else (404, {}, "", 1.0)

    with patch.object(c.web, "_fetch", side_effect=fetch), patch.object(c.web, "_behind_sso", return_value=False):
        c._assert_chip(ctx, "https://www.platinum.dev")
    return {k.args[0]: k.args[1] for k in ctx.metric.call_args_list}


class BrowserCaptchaChip(unittest.TestCase):
    def test_registered_light_web_check(self):
        k = REGISTRY["web.browser_captcha_chip"]
        self.assertEqual((k.category, k.cost), ("web", "light"))

    def test_chip_in_a_later_chunk_passes(self):
        m = run({"a.js": "x=1", "b.js": NEW_JS})
        self.assertEqual(m["captcha_chip_markers"], len(c.MARKERS))

    def test_the_view_without_the_chip_fails(self):
        with self.assertRaisesRegex(Fail, r"carries \['Solving CAPTCHA…', 'CAPTCHA solved', 'CAPTCHA needs you'"):
            run({"a.js": "x=1", "b.js": OLD_JS})

    def test_a_vendor_in_a_label_fails(self):
        with self.assertRaisesRegex(Fail, "names a vendor"):
            run({"a.js": NEW_JS.replace('"CAPTCHA solved"', '"CAPTCHA solved by Turnstile"'), "b.js": "x=1"})

    def test_a_script_that_does_not_load_fails(self):
        with self.assertRaisesRegex(Fail, "do not load"):
            run({"a.js": NEW_JS})


if __name__ == "__main__":
    unittest.main()
