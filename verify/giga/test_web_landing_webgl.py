"""Local oracle tests for checks_web_landing_webgl; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_web_landing_webgl as w
from core import Fail, REGISTRY

HTML = ('<script src="/_next/static/chunks/a.js" async=""></script><script src="/_next/static/chunks/b.js" async=""></script>'
        '<script src="/_next/static/chunks/c.js" async=""></script><script src="/_next/static/chunks/a.js" async=""></script>')
# What Next/Turbopack emits for WebGLOnly's effect, minified (copied from next build of this head).
DEFERS = 'let t=new IntersectionObserver(e=>{e.some(e=>e.isIntersecting)&&(t.disconnect(),n(u()))},{rootMargin:"150% 0px"});'
EAGER = '(0,r.useEffect)(()=>n(u()),[])'   # main before this change: probe on mount, no observer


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

    def test_passes_when_a_chunk_waits_for_the_box(self):
        self.assertEqual(run({"a.js": "x", "b.js": DEFERS, "c.js": "y"})["home_upfront_scripts"], 3)

    def test_fails_on_the_eager_mount(self):
        with self.assertRaises(Fail) as e:
            run({"a.js": "x", "b.js": EAGER, "c.js": "y"})
        self.assertIn("fetches three.js on load", str(e.exception))

    def test_an_observer_with_another_margin_is_not_enough(self):
        self.assertFalse(w.defers('new IntersectionObserver(f,{rootMargin:"0px"})'))
        self.assertTrue(w.defers(DEFERS))


if __name__ == "__main__":
    unittest.main()
