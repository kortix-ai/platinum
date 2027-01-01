"""Local oracle tests for checks_web_balance_art; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_web_balance_art as b
from core import Fail, REGISTRY

PAGE = ('<script src="/_next/static/chunks/a.js" async=""></script>'
        '<script src="/_next/static/chunks/b.js" async=""></script>'
        '<script src="/_next/static/chunks/a.js"></script>')
NEW_JS = 'h("text",{style:{font:"700 1.75px -apple-system, Inter, sans-serif"}},"$")'
OLD_JS = 'h("ellipse",{cx:-13,cy:24,rx:3.4,ry:1.9})'


def run(js_by_path):
    ctx = Mock()

    def fetch(url):
        if url.endswith("/dashboard"):
            return 200, {}, PAGE, 1.0
        path = url.split("/chunks/")[-1]
        return (200, {}, js_by_path[path], 1.0) if path in js_by_path else (404, {}, "", 1.0)

    with patch.object(b.web, "_fetch", side_effect=fetch), patch.object(b.web, "_behind_sso", return_value=False):
        b._assert_art(ctx, "https://www.platinum.dev")
    return {c.args[0]: c.args[1] for c in ctx.metric.call_args_list}


class BalanceArt(unittest.TestCase):
    def test_registered_light_web_check(self):
        c = REGISTRY["web.balance_art"]
        self.assertEqual((c.category, c.cost), ("web", "light"))

    def test_scripts_each_once_in_order(self):
        self.assertEqual(b.scripts(PAGE), ["/_next/static/chunks/a.js", "/_next/static/chunks/b.js"])

    def test_note_art_in_a_later_chunk_passes(self):
        m = run({"a.js": OLD_JS, "b.js": NEW_JS})
        self.assertEqual(m["balance_art_scripts_read"], 2)

    def test_wallet_build_fails(self):
        with self.assertRaisesRegex(Fail, "carries the credit balance note engraving"):
            run({"a.js": OLD_JS, "b.js": OLD_JS})

    def test_a_script_that_does_not_load_fails(self):
        with self.assertRaisesRegex(Fail, "do not load"):
            run({"a.js": OLD_JS})


if __name__ == "__main__":
    unittest.main()
