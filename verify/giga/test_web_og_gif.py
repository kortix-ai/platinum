"""Local oracle tests for checks_web_og_gif; they do not replace the live check."""
import struct
import unittest

import checks_web_og_gif as g
from core import REGISTRY

GIF = b"GIF89a" + struct.pack("<HH", 1200, 630) + b"\x00" * 20 + b"NETSCAPE2.0" + b"\x00" * 10
HEAD = ('<meta property="og:image" content="https://platinum.dev/og.gif"/>'
        '<meta property="og:image" content="https://platinum.dev/og"/>')


class OgGif(unittest.TestCase):
    def test_registered_light_web_check(self):
        c = REGISTRY["web.og_gif"]
        self.assertEqual((c.category, c.cost), ("web", "light"))

    def test_the_gif_first_then_the_png_passes(self):
        self.assertEqual(g.og_images(HEAD), ["/og.gif", "/og"])
        self.assertEqual(g.head_problems(g.og_images(HEAD)), [])

    def test_the_png_alone_fails(self):
        self.assertTrue(g.head_problems(["/og"]))

    def test_a_good_gif_passes(self):
        self.assertEqual(g.gif_problems(200, "image/gif", GIF), [])

    def test_a_missing_gif_fails(self):
        self.assertEqual(g.gif_problems(404, "text/html", b""), ["/og.gif -> 404, wanted 200"])

    def test_wrong_size_no_loop_and_too_big_fail(self):
        bad = b"GIF89a" + struct.pack("<HH", 600, 315) + b"\x00" * g.MAX_BYTES
        probs = g.gif_problems(200, "image/gif", bad)
        self.assertEqual(len(probs), 3, probs)


if __name__ == "__main__":
    unittest.main()
