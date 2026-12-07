"""Local oracle tests for checks_web_dashboard_guide; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_web_dashboard_guide as g
from core import Fail, REGISTRY

PAGE = ('<script src="/_next/static/chunks/a.js" async=""></script>'
        '<script src="/_next/static/chunks/b.js" async=""></script>')
GUIDE_JS = ('h("p",{id:"pg-title"},"Lost? Let your agent set it up.");"Copy prompt";'
            '{label:"Set up with your agent"};e=>`pt.guide.hidden.${e}`;'
            '[`Set up Platinum (${S}) for this project, then show me where it helps.`,'
            '"   It opens my browser and I approve. Never ask me to paste an API key into this chat."]')


def run(js_by_path):
    ctx = Mock()

    def fetch(url):
        if url.endswith("/dashboard"):
            return 200, {}, PAGE, 1.0
        path = url.split("/chunks/")[-1]
        return (200, {}, js_by_path[path], 1.0) if path in js_by_path else (404, {}, "", 1.0)

    with patch.object(g.web, "_fetch", side_effect=fetch), patch.object(g.web, "_behind_sso", return_value=False):
        g._assert_guide(ctx, "https://www.platinum.dev")
    return {c.args[0]: c.args[1] for c in ctx.metric.call_args_list}


class DashboardGuide(unittest.TestCase):
    def test_registered_light_web_check(self):
        c = REGISTRY["web.dashboard_guide"]
        self.assertEqual((c.category, c.cost), ("web", "light"))

    def test_guide_in_a_later_chunk_passes(self):
        self.assertEqual(run({"a.js": "x=1", "b.js": GUIDE_JS})["dashboard_guide_markers"], len(g.MARKERS))

    def test_a_dashboard_without_the_guide_fails(self):
        with self.assertRaisesRegex(Fail, r"carries \['Lost\? Let your agent set it up.'"):
            run({"a.js": "x=1", "b.js": "y=2"})

    def test_a_prompt_without_the_no_key_rule_fails(self):
        with self.assertRaisesRegex(Fail, r"carries \['Never ask me to paste an API key into this chat.'\]"):
            run({"a.js": "x=1", "b.js": GUIDE_JS.replace("Never ask me", "Please ask me")})

    def test_a_script_that_does_not_load_fails(self):
        with self.assertRaisesRegex(Fail, "do not load"):
            run({"a.js": GUIDE_JS})


if __name__ == "__main__":
    unittest.main()
