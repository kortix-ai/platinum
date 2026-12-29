"""Local oracle tests for checks_web_landing_webgl; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_web_landing_webgl as w
from core import Fail, REGISTRY

HTML = ('<script src="/_next/static/chunks/a.js" async=""></script><script src="/_next/static/chunks/b.js" async=""></script>'
        '<script src="/_next/static/chunks/c.js" async=""></script><script src="/_next/static/chunks/a.js" async=""></script>')
# A chunk that bundles three.js (its renderer class) versus the page's own code.
THREE = 'class WebGLRenderer{constructor(e={}){this.domElement=e.canvas}}'
APP = '(0,r.useEffect)(()=>{import("./three.chunk.js").then(n)},[])'


def run(chunks):
    ctx = Mock()
    with patch.object(w.brand, "_follow", return_value=("https://www.platinum.dev/", 200, {}, HTML, [200])), \
         patch.object(w.web, "_fetch", side_effect=lambda url: (200, {}, chunks[url.rsplit("/", 1)[-1]], 1.0)):
        w._assert_defers(ctx, "https://www.platinum.dev")
    return {c.args[0]: c.args[1] for c in ctx.metric.call_args_list}


class Defers(unittest.TestCase):
    def test_registered_light_web_check(self):
        c = REGISTRY["web.home_defers_webgl"]
        self.assertEqual((c.category, c.cost), ("web", "light"))

    def test_page_scripts_in_order_once(self):
        self.assertEqual(w.page_scripts(HTML), ["/_next/static/chunks/a.js", "/_next/static/chunks/b.js", "/_next/static/chunks/c.js"])

    def test_passes_when_three_is_not_up_front(self):
        m = run({"a.js": "x", "b.js": APP, "c.js": "y"})
        self.assertEqual((m["home_upfront_scripts"], m["home_upfront_three_chunks"]), (3, 0))

    def test_fails_when_an_up_front_chunk_carries_three(self):
        with self.assertRaises(Fail) as e:
            run({"a.js": "x", "b.js": THREE, "c.js": "y"})
        self.assertIn("before the page is up", str(e.exception))

    def test_the_mark_is_three_renderer(self):
        self.assertTrue(w.carries_three(THREE))
        self.assertFalse(w.carries_three(APP))



def art(name, attrs='role="img" aria-label="A picture."'):
    return f'<div class="art" {attrs} data-art="{name}"><div class="art-in"></div></div>'


class Pictures(unittest.TestCase):
    ALL = "".join(art(p) for p in w.PICTURES)

    def test_registered_light_web_check(self):
        c = REGISTRY["web.home_pictures"]
        self.assertEqual((c.category, c.cost), ("web", "light"))

    def test_one_of_each_passes(self):
        self.assertEqual(w.picture_problems(self.ALL), [])

    def test_a_missing_and_a_doubled_picture_fail(self):
        self.assertEqual(w.picture_problems(self.ALL.replace(art("volumes"), art("browsers"))),
                         ["0 pictures for volumes, wanted 1", "2 pictures for browsers, wanted 1"])

    def test_a_picture_without_a_text_fails(self):
        body = self.ALL.replace(art("runners"), art("runners", 'role="img" aria-label=""'))
        self.assertEqual(w.picture_problems(body), ["the runners picture has no text (role=img with an aria-label)"])


if __name__ == "__main__":
    unittest.main()
