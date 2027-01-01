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
        def local(note=None):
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

    def test_a_build_with_its_own_environment_is_built_apart_and_gets_it(self):
        # web.home_phone_header needs NEXT_PUBLIC_SITE_PHONE_NAV=1 in the build the lane serves; the default build keeps
        # its key and is not rebuilt.
        import os, tempfile
        with tempfile.TemporaryDirectory() as d:
            repo = pathlib.Path(d) / "repo"
            (repo / "apps/web").mkdir(parents=True); (repo / "apps/web/package.json").write_text("{}")
            envs = []
            def fake_run(cmd, cwd=None, env=None, **kw):
                if cmd[-1] == "build":
                    envs.append((env or {}).get("NEXT_PUBLIC_SITE_PHONE_NAV"))
                    (pathlib.Path(cwd) / ".next").mkdir(exist_ok=True); (pathlib.Path(cwd) / ".next/BUILD_ID").write_text("x")
                return Mock(returncode=0, stdout="", stderr="")
            with patch.dict(os.environ, {"XDG_CACHE_HOME": str(pathlib.Path(d) / "cache")}), \
                    patch.object(c, "_bun", return_value="/usr/local/bin/bun"), \
                    patch.object(c.subprocess, "run", side_effect=fake_run):
                plain = c._built(repo)
                on = c._built(repo, build_env={"NEXT_PUBLIC_SITE_PHONE_NAV": "1"})
                again = c._built(repo)
            self.assertEqual(plain, again)
            self.assertNotEqual(plain, on)
            self.assertEqual(plain.parent.parent.name, c._web_key(repo))
            self.assertEqual(envs, [None, "1"])   # two builds, each with its own environment; the third reused
        self.assertEqual(c._env_key(None), "")
        self.assertEqual(c._env_key({"A": "1", "B": "2"}), c._env_key({"B": "2", "A": "1"}))
        self.assertNotEqual(c._env_key({"A": "1"}), c._env_key({"A": "0"}))

    # Next 16 / Turbopack's output for a missing module, then the import trace: the trace alone is longer than the
    # 300 characters the old message kept, so that message held only the docs link (gate on 3d4bf8355, 2026-11-14).
    TURBO_FAIL = ("$ node scripts/sync-docs.mjs\nsynced 41 docs\n\x1b[1m> Build error occurred\x1b[0m\n"
                  "Error: Turbopack build failed with 1 errors:\n./app/x/page.tsx:3:1\nModule not found: Can't resolve '@/lib/gone'\n"
                  "  1 | import a from 'a'\n> 3 | import g from '@/lib/gone'\n\nhttps://nextjs.org/docs/messages/module-not-found\n\n"
                  "Import trace:\n" + "".join(f"  ./app/layer{i}/page.tsx [Server Component]\n" for i in range(12)))

    def build_in_cache(self, outcomes):
        """Run _built on a one-file repo with `bun run build` answering outcomes[i] on its i-th call
        (None = builds); returns (path or the exception, the commands run, the notes, the cache dir)."""
        import os, tempfile
        d = tempfile.mkdtemp()
        repo = pathlib.Path(d) / "repo"
        (repo / "apps/web").mkdir(parents=True); (repo / "apps/web/package.json").write_text("{}")
        cmds, notes, left = [], [], list(outcomes)
        def fake_run(cmd, cwd=None, **kw):
            cmds.append(cmd[-1])
            if cmd[-1] != "build":
                return Mock(returncode=0, stdout="installed", stderr="")
            out = left.pop(0)
            if out is None:
                (pathlib.Path(cwd) / ".next").mkdir(exist_ok=True); (pathlib.Path(cwd) / ".next/BUILD_ID").write_text("x")
                return Mock(returncode=0, stdout="built", stderr="")
            return Mock(returncode=1, stdout="", stderr=out)
        with patch.dict(os.environ, {"XDG_CACHE_HOME": str(pathlib.Path(d) / "cache")}), \
                patch.object(c, "_bun", return_value="/usr/local/bin/bun"), \
                patch.object(c.subprocess, "run", side_effect=fake_run):
            try:
                res = c._built(repo, notes.append)
            except Fail as e:
                res = e
        return res, cmds, notes, pathlib.Path(d) / "cache"

    def test_a_build_cut_short_is_built_again_not_reused(self):
        # 2026-12-06: a gate stopped mid-build left .next/BUILD_ID but no .next/server/preview-props.json; the next
        # gate on the same web inputs reused it and every web.* check failed (next start: ENOENT on each request).
        import os
        res, cmds, _, cache = self.build_in_cache([None])
        top = res.parents[1]
        self.assertTrue((top / c.BUILT_MARK).exists())
        (top / c.BUILT_MARK).unlink()                       # as a build cut short leaves it: BUILD_ID, no mark
        self.assertTrue((res / ".next/BUILD_ID").exists())
        repo = top.parents[2] / "repo"
        again = []
        def fake_run(cmd, cwd=None, **kw):
            again.append(cmd[-1])
            if cmd[-1] == "build":
                (pathlib.Path(cwd) / ".next").mkdir(exist_ok=True); (pathlib.Path(cwd) / ".next/BUILD_ID").write_text("x")
            return Mock(returncode=0, stdout="", stderr="")
        with patch.dict(os.environ, {"XDG_CACHE_HOME": str(cache.parent / "cache")}), \
                patch.object(c, "_bun", return_value="/usr/local/bin/bun"), \
                patch.object(c.subprocess, "run", side_effect=fake_run):
            res2 = c._built(repo)
        self.assertEqual(again, ["--frozen-lockfile", "build"])   # rebuilt from a fresh copy, not reused
        self.assertTrue((res2.parents[1] / c.BUILT_MARK).exists())
        # A finished build is reused with no command run.
        again.clear()
        with patch.dict(os.environ, {"XDG_CACHE_HOME": str(cache.parent / "cache")}), \
                patch.object(c, "_bun", return_value="/usr/local/bin/bun"), \
                patch.object(c.subprocess, "run", side_effect=fake_run):
            c._built(repo)
        self.assertEqual(again, [])

    def test_a_build_that_fails_once_is_built_again_and_said(self):
        res, cmds, notes, cache = self.build_in_cache([self.TURBO_FAIL, None])
        self.assertTrue((res / ".next/BUILD_ID").exists())
        self.assertEqual(cmds, ["--frozen-lockfile", "build", "--frozen-lockfile", "build"])   # fresh copy, installed again
        self.assertEqual(len(notes), 1)
        self.assertIn("failed once", notes[0]); self.assertIn("Can't resolve '@/lib/gone'", notes[0])
        log = (cache / c.BUILD_LOG).read_text()
        self.assertIn("== attempt 1: --bun run build failed", log)
        self.assertIn("layer11", log)                                  # the whole output, not a tail
        self.assertEqual([p.name for p in (cache / "giga-web").iterdir()], [res.parents[1].name])   # one build kept

    def test_a_build_that_fails_twice_fails_with_the_missing_module(self):
        res, cmds, notes, cache = self.build_in_cache([self.TURBO_FAIL, self.TURBO_FAIL])
        self.assertIsInstance(res, Fail)
        msg = str(res)
        self.assertIn("failed twice at --bun run build", msg)
        self.assertIn("./app/x/page.tsx:3:1 | Module not found: Can't resolve '@/lib/gone'", msg)   # the file and the module
        self.assertIn(str(cache / c.BUILD_LOG), msg)
        self.assertNotIn("Can't resolve", self.TURBO_FAIL[-300:])     # what the old [-300:] message kept
        self.assertEqual(cmds.count("build"), 2)                      # one retry, not more
        self.assertEqual(notes, [])
        self.assertIn("== attempt 2", (cache / c.BUILD_LOG).read_text())
        self.assertEqual(list((cache / "giga-web").iterdir()), [])    # no half build left to be reused

    def test_the_cache_keeps_the_last_four_builds_and_drops_the_least_recently_used(self):
        # One build kept missed ~60% of lane rolls: runs alternate between trees whose apps/web or docs differ.
        import os, tempfile, time as _t
        d = pathlib.Path(tempfile.mkdtemp())
        def repo(i):
            r = d / f"repo{i}"
            (r / "apps/web").mkdir(parents=True, exist_ok=True)
            (r / "apps/web/package.json").write_text(f'{{"v": {i}}}')   # a different tree, a different key
            return r
        builds = []
        def fake_run(cmd, cwd=None, **kw):
            if cmd[-1] == "build":
                builds.append(cwd)
                (pathlib.Path(cwd) / ".next").mkdir(exist_ok=True); (pathlib.Path(cwd) / ".next/BUILD_ID").write_text("x")
            return Mock(returncode=0, stdout="", stderr="")
        with patch.dict(os.environ, {"XDG_CACHE_HOME": str(d / "cache")}), \
                patch.object(c, "_bun", return_value="/usr/local/bin/bun"), \
                patch.object(c.subprocess, "run", side_effect=fake_run):
            got = {}
            for i in range(4):
                got[i] = c._built(repo(i)); _t.sleep(0.02)
            self.assertEqual(len(builds), 4)
            self.assertEqual(c._built(repo(0)), got[0])           # a hit: no build, and 0 is now the most recent
            self.assertEqual(len(builds), 4)
            _t.sleep(0.02)
            c._built(repo(4))                                     # a fifth tree: the least recently used (1) goes
            self.assertEqual(len(builds), 5)
            kept = sorted(p.name for p in (d / "cache" / "giga-web").iterdir())
            self.assertEqual(len(kept), c.WEB_BUILDS_KEPT)
            self.assertFalse(got[1].exists())
            for i in (0, 2, 3):
                self.assertTrue((got[i] / ".next/BUILD_ID").exists(), i)

    def test_a_build_that_works_is_not_retried_or_noted(self):
        res, cmds, notes, cache = self.build_in_cache([None])
        self.assertEqual(cmds, ["--frozen-lockfile", "build"])
        self.assertEqual(notes, [])
        self.assertFalse((cache / c.BUILD_LOG).exists())

    def test_build_excerpt_names_the_error(self):
        webpack = ("Creating an optimized production build ...\nFailed to compile.\n\n./app/y.tsx\n"
                   "Module not found: Can't resolve '../z'\n\nhttps://nextjs.org/docs/messages/module-not-found\n")
        self.assertTrue(c.build_excerpt(webpack).startswith("Creating an optimized production build ... | Failed to compile. | ./app/y.tsx | Module not found"))
        tsc = "Linting...\n./app/a.tsx:9:3\nType error: Property 'x' does not exist on type 'Y'.\n"
        self.assertIn("./app/a.tsx:9:3 | Type error: Property 'x'", c.build_excerpt(tsc))
        install = "bun install v1.3.0\nerror: lockfile had changes, but lockfile is frozen\n"
        self.assertIn("error: lockfile had changes", c.build_excerpt(install))
        quiet = "x" * 2000                                             # no marker: the tail, marked as cut
        self.assertEqual(c.build_excerpt(quiet, 50), "…" + "x" * 50)
        self.assertNotIn("\x1b", c.build_excerpt(self.TURBO_FAIL))
        self.assertLessEqual(len(c.build_excerpt(self.TURBO_FAIL)), 701)

    def test_the_lane_checks_pass_their_note_to_the_build(self):
        seen = []

        @c.contextlib.contextmanager
        def local(note=None):
            seen.append(note); yield "http://127.0.0.1:1"
        ctx = Mock(); ctx.t.api = "https://78.232.61.154"
        with patch.object(c, "_local_origin", local), patch.object(c, "_get", side_effect=web()):
            c.web_cm_qr_link(ctx)
        self.assertEqual(seen, [ctx.note])

    def test_the_privacy_link_may_carry_attributes(self):
        # #3594 (5c7f48fda): every footer link gained class="hit-area-y-3 hit-area-x-2"; the page is still right.
        page = GOOD.replace('<a href="/privacy">Privacy</a>', '<a href="/privacy" class="hit-area-y-3 hit-area-x-2">Privacy</a>')
        self.run_check(page=(200, {}, page))
        self.assertEqual(c.contact_problems(CONTACT.replace('<a href="/privacy">Privacy</a>',
                                                            '<a class="hit-area-y-3" href="/privacy">Privacy</a>')), [])

    def test_a_page_without_the_privacy_link_still_fails(self):
        with self.assertRaises(Fail) as e:
            self.run_check(page=(200, {}, GOOD.replace('<a href="/privacy">Privacy</a>', '<a href="/terms">Terms</a>')))
        self.assertIn("privacy", str(e.exception))
        self.assertTrue(any("privacy" in p for p in c.contact_problems(CONTACT.replace('href="/privacy"', 'href="/legal"'))))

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
        for cut in ('type="email" ', 'href="mailto:hello@platinum.dev?subject=Platinum"', "Book a 20-min call"):
            with self.subTest(cut=cut), self.assertRaises(Fail):
                self.run_check(CONTACT.replace(cut, ""))

    def test_the_site_footer_and_labelled_field_pass(self):
        # #3725's markup, copied from next dev of 9d8916564: a visibly labelled email field, the footer's "Privacy policy".
        page = (CONTACT.replace('<input type="email" required="" aria-label="Email"/>',
                                '<label for="f_R_1u" class="ui-label">Work email</label><input class="ui-input" type="email" required="" '
                                'autoComplete="email" placeholder="name@company.com" id="f_R_1u" value=""/>')
                       .replace('<a href="/privacy">Privacy</a>', '<a href="/privacy">Privacy policy</a>'))
        self.assertEqual(c.contact_problems(page), [])
        self.assertTrue(c.contact_problems(page.replace('<a href="/privacy">Privacy policy</a>', '<a href="/privacy">Cookies</a>')))

    def test_not_200_fails_and_sso_skips(self):
        with self.assertRaises(Fail):
            self.run_check(code=404)
        with self.assertRaises(Skip):
            self.run_check(code=401)

    def test_the_page_source_carries_what_the_check_needs(self):
        root = pathlib.Path(__file__).resolve().parents[2] / "apps/web/app/contact"
        src = (root / "page.tsx").read_text() + (root / "contact-form.tsx").read_text()
        for needle in ("Talk to us.", "Book a 20-min call", "utm_source: 'site', utm_content: 'contact'", 'type="email"',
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



class LocalOriginStart(unittest.TestCase):
    """2026-12-06 (gate on d41fa8081): two of 14 web checks' next start lost the port picked by bind(0) to another
    process's outgoing connection, exited "Is port in use?" into /dev/null, and the check probed a dead port 60 s."""

    def _servers(self, exits):
        """Fake Popen: the i-th server exits at once with exits[i] (printing why) or, for None, stays up."""
        import io
        made = []
        def popen(cmd, cwd=None, env=None, stdout=None, stderr=None, start_new_session=None):
            rc = exits[len(made)]
            if rc is not None and stdout is not None and hasattr(stdout, "write"):
                stdout.write(b"Error: Failed to start server. Is port in use?\n"); stdout.flush()
            p = Mock(pid=4242 + len(made))
            p.poll = Mock(return_value=rc)
            p.returncode = rc
            p.wait = Mock(return_value=rc)
            made.append((int(cmd[cmd.index("-p") + 1]), p))
            return p
        return popen, made

    def run_origin(self, exits):
        popen, made = self._servers(exits)
        notes = []
        with patch.object(c, "_built", return_value=pathlib.Path("/x/apps/web")), \
                patch.object(c, "_bun", return_value="/usr/local/bin/bun"), \
                patch.object(c, "_node_env", return_value={}), \
                patch.object(c.subprocess, "Popen", side_effect=popen), \
                patch.object(c, "_get", side_effect=lambda url, timeout=5: (404, {}, "")), \
                patch.object(c.os, "killpg"), patch.object(c.time, "sleep"):
            try:
                with c._local_origin(notes.append) as origin:
                    return origin, made, notes, None
            except Fail as e:
                return None, made, notes, e

    def test_a_server_that_cannot_listen_is_started_again_on_another_low_port(self):
        origin, made, notes, err = self.run_origin([1, None])
        self.assertIsNone(err)
        self.assertEqual(len(made), 2)
        self.assertEqual(origin, f"http://127.0.0.1:{made[1][0]}")
        self.assertTrue(all(c.LOW_PORTS[0] <= port <= c.LOW_PORTS[1] < 32768 for port, _ in made))
        self.assertEqual(len(notes), 1)
        self.assertIn("exited 1", notes[0]); self.assertIn("Is port in use?", notes[0])

    def test_every_try_failing_says_why_at_once(self):
        origin, made, notes, err = self.run_origin([1, 1, 1])
        self.assertIsNotNone(err)
        self.assertEqual(len(made), c.START_TRIES)
        self.assertIn("Is port in use?", str(err))
        self.assertIn("exited 1", str(err))
