"""Local oracle tests for checks_web_site; they do not replace the live check."""
import re
import struct
import unittest
import zlib
from unittest.mock import Mock, patch

import checks_web_cm as web
import checks_web_site as s
from core import Fail, REGISTRY, Skip


def png(w=1200, h=630):
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + struct.pack(">I", 13) + b"IHDR" + ihdr + struct.pack(">I", zlib.crc32(b"IHDR" + ihdr))


# The markup apps/web renders (trimmed from next dev of 7d5545182, #3725): header, footer, changelog rows.
HEADER = ('<header class="pt-site-top"><div class="pt-site-bar"><nav class="pt-site-nav" aria-label="Site">'
          '<a href="/changelog" class="pt-site-link">Changelog</a></nav><div class="pt-site-actions">'
          '<a href="/dashboard#login" class="pt-site-signin">Sign in</a><a href="/dashboard#signup" class="pt-btn-primary pt-site-start">'
          'Start building</a></div></div></header>')
FOOTER = ('<footer class="pt-site-foot"><div class="pt-site-foot-in">'
          + "".join(f'<nav class="pt-site-foot-col" aria-labelledby="pt-foot-{c}"><p id="pt-foot-{c}" class="pt-site-foot-h">{label}</p><ul>'
                    + {"resources": '<li><a href="/changelog">Changelog</a></li><li><a href="/design-system">Design system</a></li>',
                       "legal": '<li><a href="/privacy">Privacy policy</a></li><li><a href="/terms">Terms of service</a></li>'}.get(c, "")
                    + "</ul></nav>" for c, label in s.FOOT_COLUMNS)
          + "</div></footer>")
OG = '<meta property="og:image" content="https://www.platinum.dev/og"/>'


def chrome(main="", og=OG):
    return f"<html><head>{og}</head><body>{HEADER}<main>{main}</main>{FOOTER}</body></html>"


def entry(href, i):
    return (f'<li class="pt-cl-item"><p class="pt-cl-tags"><span class="pt-cl-kind" data-kind="New">New</span></p>'
            f'<h3><a href="{href}" class="pt-cl-title">Entry {i}.</a></h3></li>')


LINKS = ["/docs/sandboxes#snapshot-and-fork", "/docs/sandboxes#events", "/docs/cli", "/status", "/design-system"] + [f"/docs/p{i}" for i in range(7)]
CHANGELOG = chrome('<title>Changelog — Platinum</title><h1 class="pt-hero-h1">What shipped.</h1>'
                   '<section id="week-2026-11-16" class="pt-cl-week"><ol>' + "".join(entry(h, i) for i, h in enumerate(LINKS)) + "</ol></section>")
HOME = '<p>running in 0.6 s</p><span class="text-green-400 ms-auto">GET</span>'


def site(pages=None, images=None):
    pages = {"/changelog": (200, CHANGELOG), "/contact": (200, chrome()), "/design-system": (200, chrome()),
             "/privacy": (200, chrome()), "/terms": (200, chrome()), "/blog": (404, ""), "/": (200, HOME),
             "/docs/sandboxes": (200, '<h2 id="snapshot-and-fork">x</h2><h2 id="events">y</h2>'), "/docs/cli": (200, "x"),
             **{f"/docs/p{i}": (200, "x") for i in range(7)}, **(pages or {})}
    images = {"/og": (200, "image/png", png()), **{f"/og/{p}": (200, "image/png", png()) for p in s.OG_PRODUCTS},
              "/og/no-such-product": (404, "text/html", b""), **(images or {})}

    def fetch(url):
        path = url.split("://", 1)[1].split("/", 1)[1] if "/" in url.split("://", 1)[1] else ""
        code, body = pages.get("/" + path, (404, ""))
        return code, {"content-type": "text/html"}, body, 5.0

    def get_bytes(url, timeout=60):
        path = "/" + url.split("://", 1)[1].split("/", 1)[1]
        code, ctype, data = images.get(path, (404, "text/html", b""))
        return code, {"content-type": ctype}, data
    return fetch, get_bytes


class WebSiteChrome(unittest.TestCase):
    def run_check(self, pages=None, images=None, api="https://api.platinum.dev", fetch=None):
        f, g = site(pages, images)
        ctx = Mock(); ctx.t.api = api
        with patch.object(web, "_fetch", side_effect=fetch or f), patch.object(s, "_get_bytes", side_effect=g):
            s.web_site_chrome(ctx)
        return ctx

    def test_registered_as_light_correctness(self):
        self.assertEqual(REGISTRY["web.site_chrome"].kind, "correctness")
        self.assertEqual(REGISTRY["web.site_chrome"].cost, "light")

    def test_the_site_passes_and_records_what_it_checked(self):
        ctx = self.run_check()
        ctx.metric.assert_any_call("changelog_entries", len(LINKS))
        ctx.metric.assert_any_call("changelog_links_checked", len(LINKS) - 1)   # /status is the API's page
        ctx.metric.assert_any_call("site_chrome_pages", len(s.CHROME_PAGES))
        ctx.metric.assert_any_call("og_images_checked", 6)

    def test_main_before_the_pass_fails_at_the_changelog(self):
        with self.assertRaisesRegex(Fail, r"/changelog -> 404, wanted 200"):
            self.run_check(pages={"/changelog": (404, "")})

    def test_too_few_entries_or_no_week_fails(self):
        few = chrome('<title>Changelog</title>What shipped.<section id="week-2026-11-16" class="pt-cl-week">' + entry("/docs/cli", 0))
        with self.assertRaisesRegex(Fail, r"1 entries, wanted at least 10"):
            self.run_check(pages={"/changelog": (200, few)})
        with self.assertRaisesRegex(Fail, r"no week row"):
            self.run_check(pages={"/changelog": (200, CHANGELOG.replace('class="pt-cl-week"', ""))})

    def test_an_entry_link_that_does_not_land_fails(self):
        with self.assertRaisesRegex(Fail, r"/docs/cli -> 404"):
            self.run_check(pages={"/docs/cli": (404, "")})
        with self.assertRaisesRegex(Fail, r"no heading id='events'"):
            self.run_check(pages={"/docs/sandboxes": (200, '<h2 id="snapshot-and-fork">x</h2>')})

    def test_a_page_without_the_shared_header_or_footer_fails(self):
        with self.assertRaisesRegex(Fail, r"/contact: header missing"):
            self.run_check(pages={"/contact": (200, chrome().replace(HEADER, ""))})
        with self.assertRaisesRegex(Fail, r"/privacy: no site footer"):
            self.run_check(pages={"/privacy": (200, chrome().replace(FOOTER, ""))})
        with self.assertRaisesRegex(Fail, r"/terms: footer missing the Legal column"):
            self.run_check(pages={"/terms": (200, chrome().replace(">Legal</p>", ">Fine print</p>"))})

    def test_blog_counts_once_it_answers_and_its_own_card_is_checked(self):
        blog = chrome(og='<meta property="og:image" content="https://www.platinum.dev/blog-og"/>')
        ctx = self.run_check(pages={"/blog": (200, blog)}, images={"/blog-og": (200, "image/png", png())})
        ctx.metric.assert_any_call("site_chrome_pages", len(s.CHROME_PAGES) + 1)
        ctx.metric.assert_any_call("og_images_checked", 7)
        with self.assertRaisesRegex(Fail, r"/blog-og -> 200 image/png \(2400, 1260\)"):
            self.run_check(pages={"/blog": (200, blog)}, images={"/blog-og": (200, "image/png", png(2400, 1260))})

    def test_the_changelog_shares_the_master_image(self):
        old = chrome(og='<meta property="og:image" content="https://www.platinum.dev/aec-cover.png"/>')
        with self.assertRaisesRegex(Fail, r"/changelog's og:image is /aec-cover.png"):
            self.run_check(pages={"/changelog": (200, CHANGELOG.replace(OG, old[old.index("<meta"):old.index("/>") + 2]))})

    def test_share_images_must_be_1200x630_pngs_and_unknown_is_404(self):
        with self.assertRaisesRegex(Fail, r"/og/runners -> 404"):
            self.run_check(images={"/og/runners": (404, "text/html", b"")})
        with self.assertRaisesRegex(Fail, r"/og -> 200 image/png \(2400, 1260\)"):
            self.run_check(images={"/og": (200, "image/png", png(2400, 1260))})
        with self.assertRaisesRegex(Fail, r"no-such-product -> 200"):
            self.run_check(images={"/og/no-such-product": (200, "image/png", png())})

    def test_the_landing_states_under_a_second_or_0_6_s_and_not_400_ms(self):
        with self.assertRaisesRegex(Fail, r"still says '400 ms'"):
            self.run_check(pages={"/": (200, HOME + "<p>running in 400 ms</p>")})
        with self.assertRaisesRegex(Fail, r"states no boot time"):
            self.run_check(pages={"/": (200, "<p>fast</p>")})
        # The approved wording since #4571 (apps/web/BRAND.md).
        self.run_check(pages={"/": (200, '<p>Running in under a second</p><span class="text-green-400 ms-auto">GET</span>')})

    def test_png_size_reads_ihdr_and_refuses_other_bytes(self):
        self.assertEqual(s.png_size(png(1200, 630)), (1200, 630))
        self.assertIsNone(s.png_size(b"<html>404</html>" * 3))

    def test_sso_wall_skips(self):
        def fetch(url):
            return 302, {"location": "https://vercel.com/sso/x"}, "", 1.0
        with self.assertRaises(Skip):
            self.run_check(api="https://api-dev.platinum.dev", fetch=fetch)

    def test_lane_serves_its_own_web(self):
        seen = []

        @web.contextlib.contextmanager
        def local(note=None):
            seen.append(1); yield "http://127.0.0.1:1"
        with patch.object(web, "_local_origin", local):
            self.run_check(api="https://78.232.61.154")
        self.assertEqual(seen, [1])

    def test_the_web_app_source_carries_what_the_check_reads(self):
        import pathlib
        web_src = pathlib.Path(__file__).resolve().parents[2] / "apps/web"
        chrome_src = (web_src / "app/_site/site-chrome.tsx").read_text()
        for needle in ('className="pt-site-top"', 'className="pt-site-foot"', "id={`pt-foot-${col.id}`}", 'className="pt-site-foot-h"'):
            self.assertIn(needle, chrome_src)
        cl = (web_src / "app/changelog/page.tsx").read_text()
        for needle in ('className="pt-cl-item"', 'className="pt-cl-title"', "id={`week-${week}`}", 'className="pt-cl-week"'):
            self.assertIn(needle, cl)
        # the heading reads "What shipped." once its <strong> is taken out, which is how the check reads it
        self.assertIn("What shipped.", re.sub(r"<[^>]+>", "", cl))
        nav = (web_src / "lib/site-nav.ts").read_text()
        for cid, label in s.FOOT_COLUMNS:
            self.assertRegex(nav, rf"id: '{cid}',\s+label: '{label}'")
        copy = (web_src / "lib/og-copy.ts").read_text()
        for p in s.OG_PRODUCTS:
            self.assertIn(f"slug: '{p}'", copy)


if __name__ == "__main__":
    unittest.main()
