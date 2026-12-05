"""Local oracle tests for checks_web_browser_create; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_web_browser_create as b
from core import Fail, REGISTRY

PAGE = ('<script src="/_next/static/chunks/a.js" async=""></script>'
        '<script src="/_next/static/chunks/b.js" async=""></script>')
NEW_JS = ('{label:"Detect from the exit IP"};"Launch with no proxy";{title:"Residential IPs need credits"};'
          '{label:"Save changes back to this profile"};o.idle_timeout_minutes=15;o.web_bot_auth=!0;o.headful=!0')
OLD_JS = 'h("div",{className:"text-[12px] text-zinc-500"},"Starting a browser can take up to a minute and a half.")'


def run(js_by_path):
    ctx = Mock()

    def fetch(url):
        if url.endswith("/dashboard"):
            return 200, {}, PAGE, 1.0
        path = url.split("/chunks/")[-1]
        return (200, {}, js_by_path[path], 1.0) if path in js_by_path else (404, {}, "", 1.0)

    with patch.object(b.web, "_fetch", side_effect=fetch), patch.object(b.web, "_behind_sso", return_value=False):
        b._assert_panel(ctx, "https://www.platinum.dev")
    return {c.args[0]: c.args[1] for c in ctx.metric.call_args_list}


class BrowserCreatePanel(unittest.TestCase):
    def test_registered_light_web_check(self):
        c = REGISTRY["web.browser_create_panel"]
        self.assertEqual((c.category, c.cost), ("web", "light"))

    def test_panel_in_a_later_chunk_passes(self):
        m = run({"a.js": "x=1", "b.js": NEW_JS})
        self.assertEqual(m["browser_create_markers"], len(b.MARKERS))

    def test_the_old_modal_fails(self):
        with self.assertRaisesRegex(Fail, r"carries \['Detect from the exit IP'"):
            run({"a.js": "x=1", "b.js": OLD_JS})

    def test_both_shipped_fails(self):
        with self.assertRaisesRegex(Fail, "still shipped"):
            run({"a.js": OLD_JS, "b.js": NEW_JS})

    def test_a_script_that_does_not_load_fails(self):
        with self.assertRaisesRegex(Fail, "do not load"):
            run({"a.js": NEW_JS})


if __name__ == "__main__":
    unittest.main()
