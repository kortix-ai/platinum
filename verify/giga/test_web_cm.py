"""Local oracle tests for checks_web_cm; they do not replace the live check."""
import pathlib
import re
import unittest
from unittest.mock import Mock, patch

import checks_web_cm as c
from core import Fail, REGISTRY, Skip

LIB = pathlib.Path(__file__).resolve().parents[2] / "apps/web/lib/cm-links.ts"
GOOD = ('<link rel="stylesheet" href="/_next/static/chunks/a1.css" data-precedence="next"/>'
        '<meta name="robots" content="noindex, nofollow"/><h1><span>Your AI Assistant’s sandboxes.</span><span>35% less per hour.</span></h1>'
        '<p>The sandbox your AI Assistant runs on Daytona, for <strong>35%</strong> less than Daytona’s on-demand list. Two environment variables and one template to try it.</p>'
        '<a data-cm-choice="email" class="pt-cm-act" href="mailto:hello@platinum.dev?subject=n8n%20%C3%97%20Platinum&amp;body=x"><span class="pt-cm-act-t">Email us <span aria-hidden="true">→</span></span></a>'
        '<a data-cm-choice="self" class="pt-cm-dash" href="/dashboard?ref=cm_gs9yr6">Open the dashboard →</a>'
        '<footer><a href="/privacy">Privacy</a></footer>')


CSS = (200, {"content-type": "text/css; charset=utf-8"}, ".pt-cm{display:flex}")


def web(page=(200, {}, GOOD), unknown=(404, {}, ""), css=CSS):
    def get(url, timeout=30):
        code, hdrs, body = css if url.endswith(".css") else unknown if url.endswith("/" + c.UNKNOWN_ID) else page
        return code, hdrs, body, 12.0
    return get


class WebCmQrLink(unittest.TestCase):
    def run_check(self, api="https://api.platinum.dev", **kw):
        ctx = Mock(); ctx.t.api = api
        with patch.object(c, "_get", side_effect=web(**kw)):
            c.web_cm_qr_link(ctx)
        return ctx

    def test_registered_as_light_correctness(self):
        self.assertEqual(REGISTRY["web.cm_qr_link"].kind, "correctness")
        self.assertEqual(REGISTRY["web.cm_qr_link"].cost, "light")

    def test_the_page_passes_and_records_its_time(self):
        ctx = self.run_check()
        ctx.metric.assert_called_with("cm_page_ms", 12.0)

    def test_origin_per_target_and_lane_serves_its_own_web(self):
        self.assertEqual(c.web_origin("https://api-staging.platinum.dev"), "https://staging.platinum.dev")
        self.assertIsNone(c.web_origin("https://78.232.61.154"))
        seen = []

        @c.contextlib.contextmanager
        def local():
            seen.append(1); yield "http://127.0.0.1:1"
        with patch.object(c, "_local_origin", local):
            ctx = self.run_check(api="https://78.232.61.154")
        self.assertEqual(seen, [1])                       # the lane served this checkout's web app
        ctx.metric.assert_any_call("cm_page_ms", 12.0)    # and the real page was checked there

    def test_no_web_app_in_the_checkout_skips(self):
        with patch.object(c, "WEB_SRC", c.pathlib.Path("/nonexistent/apps/web")):
            with self.assertRaises(Skip):
                with c._local_origin():
                    pass

    def test_build_key_follows_web_sources_only(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            src = c.pathlib.Path(d)
            (src / "app").mkdir(); (src / "app" / "page.tsx").write_text("a")
            (src / "node_modules").mkdir(); (src / "node_modules" / "x.js").write_text("1")
            k1 = c._web_key(src)
            (src / "node_modules" / "x.js").write_text("2")   # dependencies and build output do not change the key
            self.assertEqual(c._web_key(src), k1)
            (src / "app" / "page.tsx").write_text("b")         # a source change does
            self.assertNotEqual(c._web_key(src), k1)

    def test_the_apex_to_www_hop_is_followed(self):
        calls = []
        def get(url, timeout=30):
            calls.append(url)
            if url.startswith("https://platinum.dev/"):
                return 307, {"location": url.replace("https://platinum.dev", "https://www.platinum.dev")}, "", 5.0
            if url.endswith(".css"):
                return (*CSS, 3.0)
            return (404, {}, "", 5.0) if url.endswith("/" + c.UNKNOWN_ID) else (200, {}, GOOD, 7.0)
        ctx = Mock(); ctx.t.api = "https://api.platinum.dev"
        with patch.object(c, "_get", side_effect=get):
            c.web_cm_qr_link(ctx)
        self.assertIn("https://www.platinum.dev/cm/" + c.CARD_ID, calls)
        ctx.metric.assert_called_with("cm_page_ms", 12.0)

    def test_sso_wall_skips(self):
        with self.assertRaises(Skip):
            self.run_check(api="https://api-dev.platinum.dev", page=(302, {"location": "https://vercel.com/sso-api?url=x"}, ""))

    def test_a_missing_route_or_an_auto_open_fails(self):
        with self.assertRaises(Fail):
            self.run_check(page=(404, {}, ""))
        with self.assertRaises(Fail):
            self.run_check(page=(200, {}, GOOD.replace("Open the dashboard", "Open the email")))
        with self.assertRaises(Fail):
            self.run_check(page=(200, {}, GOOD + '<meta http-equiv="refresh" content="0;url=mailto:x">'))
        with self.assertRaises(Fail):
            self.run_check(unknown=(200, {}, GOOD))

    def test_a_host_without_node_builds_with_bun_as_node(self):
        import os, tempfile
        with tempfile.TemporaryDirectory() as d, patch.dict(os.environ, {"PATH": d}), \
                patch.object(c, "_bun", return_value="/usr/local/bin/bun"):
            env = c._node_env(pathlib.Path(d) / "top")
            first = env["PATH"].split(os.pathsep)[0]
            self.assertEqual(os.readlink(os.path.join(first, "node")), "/usr/local/bin/bun")
            self.assertEqual(c._node_env(pathlib.Path(d) / "top")["PATH"].count(".bin"), 1)   # idempotent

    def test_a_host_with_node_keeps_its_path(self):
        import os, tempfile
        with tempfile.TemporaryDirectory() as d:
            n = pathlib.Path(d) / "node"; n.write_text("#!/bin/sh\n"); n.chmod(0o755)
            with patch.dict(os.environ, {"PATH": d}):
                self.assertEqual(c._node_env(pathlib.Path(d) / "top")["PATH"], d)
    def test_an_unstyled_page_fails(self):
        with self.assertRaises(Fail):   # the stylesheet 404s: every string is there, the page is unstyled
            self.run_check(css=(404, {"content-type": "text/html"}, "<h1>404</h1>"))
        with self.assertRaises(Fail):   # served, but not CSS
            self.run_check(css=(200, {"content-type": "text/html"}, "<html>"))
        with self.assertRaises(Fail):   # no stylesheet linked at all
            self.run_check(page=(200, {}, GOOD.split("/>", 1)[1]))

    def test_two_checks_side_by_side_build_once(self):
        # The gate runs light checks two wide: both web checks miss the cache at once (c9ba0e394, 2026-11-13).
        import os, tempfile, threading, time as _t
        with tempfile.TemporaryDirectory() as d:
            repo = pathlib.Path(d) / "repo"
            (repo / "apps/web").mkdir(parents=True)
            (repo / "apps/web/package.json").write_text("{}")
            (repo / "docs").mkdir(); (repo / "docs/a.md").write_text("a")
            builds = []
            def fake_run(cmd, cwd=None, **kw):
                builds.append(cmd[-1])
                _t.sleep(0.2)
                if cmd[-1] == "build":
                    (pathlib.Path(cwd) / ".next").mkdir(exist_ok=True)
                    (pathlib.Path(cwd) / ".next/BUILD_ID").write_text("x")
                return Mock(returncode=0, stdout="", stderr="")
            out, errs = [], []
            def go():
                try:
                    out.append(c._built(repo))
                except Exception as e:   # the race raised FileExistsError here
                    errs.append(e)
            with patch.dict(os.environ, {"XDG_CACHE_HOME": str(pathlib.Path(d) / "cache")}), \
                    patch.object(c, "_bun", return_value="/usr/local/bin/bun"), \
                    patch.object(c.subprocess, "run", side_effect=fake_run):
                ts = [threading.Thread(target=go) for _ in range(2)]
                [x.start() for x in ts]; [x.join() for x in ts]
            self.assertEqual(errs, [])
            self.assertEqual(len(set(out)), 1)
            self.assertEqual(builds, ["--frozen-lockfile", "build"])   # installed and built once

    def test_card_id_and_offer_match_the_web_app(self):
        src = LIB.read_text()
        m = re.search(rf'{c.CARD_ID}: \{{ label: "([^"]+)", (?:headline: "[^"]+", )?offer: "([^"]+)"', src)
        self.assertIsNotNone(m, f"{c.CARD_ID} is not in {LIB}")
        self.assertIn(c.MUST[0], m.group(2))


if __name__ == "__main__":
    unittest.main()


CONTACT = ('<title>Contact — Platinum</title><h1 class="pt-hero-h1 pt-cm-h1">Talk to us.</h1>'
           '<a data-ct-choice="book" class="pt-cm-act primary" href="https://cal.com/x/platinum-intro?utm_source=site&amp;utm_content=contact">'
           '<span class="pt-cm-act-t">Book a 20-min call <span aria-hidden="true">→</span></span></a>'
           '<a data-ct-choice="email" class="pt-cm-act" href="mailto:hello@platinum.dev?subject=Platinum">Email us</a>'
           '<form><input type="email" required="" aria-label="Email"/></form><footer><a href="/privacy">Privacy</a></footer>')


class WebContactBooking(unittest.TestCase):
    def run_check(self, body=CONTACT, code=200, api="https://api.platinum.dev"):
        ctx = Mock(); ctx.t.api = api
        with patch.object(c, "_get", return_value=(code, {}, body, 9.0)):
            c.web_contact_booking(ctx)
        return ctx

    def test_registered_as_light_correctness(self):
        self.assertEqual(REGISTRY["web.contact_booking"].kind, "correctness")
        self.assertEqual(REGISTRY["web.contact_booking"].cost, "light")

    def test_the_page_passes_and_records_its_time(self):
        self.run_check().metric.assert_called_with("contact_page_ms", 9.0)

    def test_no_tagged_booking_link_fails(self):
        with self.assertRaises(Fail):
            self.run_check(CONTACT.replace("utm_source=site", "utm_source=card"))
        with self.assertRaises(Fail):
            self.run_check(CONTACT.replace("https://cal.com", "http://cal.com"))

    def test_the_form_or_email_missing_fails(self):
        for cut in ('aria-label="Email"', 'href="mailto:hello@platinum.dev?subject=Platinum"', "Book a 20-min call"):
            with self.subTest(cut=cut), self.assertRaises(Fail):
                self.run_check(CONTACT.replace(cut, ""))

    def test_not_200_fails_and_sso_skips(self):
        with self.assertRaises(Fail):
            self.run_check(code=404)
        with self.assertRaises(Skip):
            self.run_check(code=401)

    def test_the_page_source_carries_what_the_check_needs(self):
        root = pathlib.Path(__file__).resolve().parents[2] / "apps/web/app/contact"
        src = (root / "page.tsx").read_text() + (root / "contact-form.tsx").read_text()
        for needle in ("Talk to us.", "Book a 20-min call", "utm_source: 'site', utm_content: 'contact'", 'aria-label="Email"',
                       "encodeURIComponent('Platinum')", "title: 'Contact'"):
            self.assertIn(needle, src)


class WebChecksNeverCountAsAScan(unittest.TestCase):
    """The web checks GET a real card's page (/cm/gs9yr6). The page records a scan unless the UA is a bot by
    apps/web/lib/cm-scan.ts's own rule, so the checks' UA must fail that rule, read from the file itself."""

    def test_the_checks_user_agent_is_a_bot_to_the_card_page(self):
        src = (pathlib.Path(__file__).resolve().parents[2] / "apps/web/lib/cm-scan.ts").read_text()
        m = re.search(r"const BOT = /(.+)/i;", src)
        self.assertIsNotNone(m, "cm-scan.ts no longer defines BOT as a regex literal")
        bot = re.compile(m.group(1).replace("\\/", "/"), re.I)
        self.assertRegex(src, r"ua\.length > 20 && !BOT\.test\(ua\)", "cm-scan.ts changed how it tells a person from a bot")
        self.assertTrue(bot.search(c.UA), f"{c.UA!r} would be recorded as a card scan")
        self.assertFalse(bot.search("giga-eval/1 (Mozilla/5.0 compatible)"), "the old UA did count as a person")

    def test_every_web_request_uses_it(self):
        seen = []

        class Resp:
            status, headers = 200, {}
            def read(self): return b""
        with patch.object(c._OPENER, "open", side_effect=lambda req, timeout=30: seen.append(req.get_header("User-agent")) or Resp()):
            c._get("https://platinum.dev/cm/gs9yr6")
        self.assertEqual(seen, [c.UA])

