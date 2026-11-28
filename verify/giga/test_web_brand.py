"""Local oracle tests for checks_web_brand; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_web_brand as b
import checks_web_cm as web
from core import Fail, REGISTRY, Skip


def row(tok, dark, light):
    # The markup apps/web renders for one colour row (copied from next start of this head).
    return (f'<div class="pt-ds-scale-row" role="row" data-token="{tok}"><span class="tok" role="cell"><button type="button" '
            f'class="pt-ds-var" title="Copy var({tok})">{tok}</button></span><span class="role" role="cell">x</span>'
            f'<span class="pt-ds-val" role="cell" data-theme="dark"><i style="background:{dark}"></i><button type="button" '
            f'class="pt-ds-var" title="Copy {dark}">{dark}</button></span><span class="pt-ds-val" role="cell" data-theme="light">'
            f'<i style="background:{light}"></i><button type="button" class="pt-ds-var" title="Copy {light}">{light}</button></span></div>')


TOKENS = {f"--pt-{n}": (f"#{n:06x}"[-6:].rjust(7, "#"), f"#{(999 - n):06x}"[-6:].rjust(7, "#"))
          for n in (50, 100, 200, 300, 400, 500, 600, 700, 800, 850, 900, 950)}
TOKENS.update({"--pt-machined": ("#36363c", "#b4b4bc"), "--pt-accent": ("#a78bfa", "#6d4fd6")})
# Served CSS the way Next minifies it: quotes dropped from the attribute selector, a later pass redefining --pt-400.
CSS_TEXT = (".landing-root{" + ";".join(f"{k}:{v[0]}" for k, v in TOKENS.items()) + ";--pt-400:#000001}"
            "[data-pt-theme=light] .landing-root{" + ";".join(f"{k}:{v[1]}" for k, v in TOKENS.items()) + "}"
            "@media (max-width:640px){.landing-root{--pt-400:#badbad}}"
            ".landing-root{--pt-400:#c2c2c9}")
STATED = {**TOKENS, "--pt-400": ("#c2c2c9", TOKENS["--pt-400"][1])}
FILES = ([f"/brand/platinum-{n}.svg" for n in ("wordmark-black", "wordmark-white", "mark-black", "mark-white", "app-icon-dark", "app-icon-light")]
         + [f"/brand/platinum-{n}.png" for n in ("wordmark-black-1200", "mark-black-512", "app-icon-dark-512", "app-icon-dark-1024")]
         + [f"/brand/wallpapers/platinum-wallpaper-{g}-{k}.{'png' if g in ('ink', 'paper') else 'jpg'}" for g in ("field", "quiet", "ink", "paper") for k in ("desktop", "phone")]
         + ["/brand/platinum-brand-assets.zip", "/brand/wallpapers/preview/platinum-ground-field.jpg"])
RENDERS = [f"/brand/3d/platinum-3d-{i}-1920x1200.jpg" for i in ("platform", "ion-drive", "lattice", "atom", "quark", "foam", "cube", "launch")]
PREVIEWS = [r.replace("/3d/", "/3d/preview/") for r in RENDERS]
VOXELS = [f"/brand/voxel/platinum-voxel-{i}-{g}.svg" for i in ("isolate", "pause", "fork", "boot", "scale", "hallmark", "coding-agents",
          "code-interpreter", "evaluations", "data-analysis", "research-agents", "vibe-coding", "not-found") for g in ("dark", "light")]
VIEWER = '<button type="button" class="pt-btn-primary" aria-pressed="false">Turn on 3D</button>'


def page(stated=STATED, files=FILES, sections=b.SECTIONS, renders=RENDERS, viewer=VIEWER, voxels=VOXELS):
    return ('<title>Brand and design system — Platinum</title><link rel="stylesheet" href="/_next/static/chunks/a.css" data-precedence="next"/>'
            '<h1 class="pt-hero-h1">Brand and design system.</h1>'
            + "".join(f'<section id="{s}"></section>' for s in sections)
            + "".join(f'<a href="{f}" download>x</a>' for f in files if not f.endswith("ground-field.jpg"))
            + '<div class="chip" style="background-image:url(/brand/wallpapers/preview/platinum-ground-field.jpg)"></div>'
            + "".join(f'<img src="{r.replace("/3d/", "/3d/preview/")}" loading="lazy"/><a class="pt-ds-chip" href="{r}" download>JPG</a>' for r in renders)
            + viewer
            + "".join(f'<a class="pt-ds-chip" href="{v}" download>SVG</a>' for v in voxels)
            + "".join(row(k, *v) for k, v in stated.items()))


def site(body=None, code=200, css=CSS_TEXT, redirect=308, redirect_to="/design-system"):
    body = page() if body is None else body

    def get(url, timeout=30):
        if url.endswith(".css"):
            return 200, {"content-type": "text/css; charset=utf-8"}, css, 3.0
        if url.endswith("/brand") or url.endswith("/designsystem"):
            return redirect, {"location": redirect_to}, "", 2.0
        return code, {"content-type": "text/html"}, body if code == 200 else "", 9.0
    return get


def head_ok(url, timeout=30):
    ext = url[url.rfind("."):]
    return 200, {"content-type": b.TYPES[ext]}


class WebDesignSystem(unittest.TestCase):
    def run_check(self, get=None, head=head_ok, api="https://api.platinum.dev"):
        ctx = Mock(); ctx.t.api = api
        with patch.object(web, "_get", side_effect=get or site()), patch.object(b, "_head", side_effect=head):
            b.web_design_system(ctx)
        return ctx

    def test_registered_as_light_correctness(self):
        self.assertEqual(REGISTRY["web.design_system"].kind, "correctness")
        self.assertEqual(REGISTRY["web.design_system"].cost, "light")

    def test_the_page_passes_and_records_what_it_checked(self):
        ctx = self.run_check()
        ctx.metric.assert_any_call("design_system_colors_checked", 2 * len(STATED))
        ctx.metric.assert_any_call("design_system_files_checked", len(FILES) + len(RENDERS) + len(PREVIEWS) + len(VOXELS))
        ctx.metric.assert_any_call("design_system_voxel_files", len(VOXELS))
        ctx.metric.assert_any_call("design_system_3d_renders", len(RENDERS))

    def test_the_3d_section_needs_every_render_and_the_viewer(self):
        with self.assertRaisesRegex(Fail, r"offers 7 3D renders, wanted"):
            self.run_check(get=site(body=page(renders=RENDERS[:7])))
        with self.assertRaisesRegex(Fail, r"offers 25 voxel SVGs, wanted"):
            self.run_check(get=site(body=page(voxels=VOXELS[:25])))
        with self.assertRaisesRegex(Fail, r"no live 3D viewer"):
            self.run_check(get=site(body=page(viewer="")))

    def test_prod_today_has_no_page(self):
        with self.assertRaisesRegex(Fail, r"/design-system -> 404"):
            self.run_check(get=site(code=404))

    def test_a_stated_colour_the_css_does_not_apply_fails(self):
        # The old /brand stated --pt-400's FIRST definition (#a8a8af); the cascade applies the last one.
        stale = {**STATED, "--pt-400": ("#a8a8af", STATED["--pt-400"][1])}
        with self.assertRaisesRegex(Fail, r"--pt-400 dark: page says #a8a8af, the CSS applies #c2c2c9"):
            self.run_check(get=site(body=page(stated=stale)))

    def test_cascade_on_minified_css(self):
        dark, light = b.css_tokens([CSS_TEXT])
        self.assertEqual(dark["--pt-400"], "#c2c2c9")                      # later top-level block wins
        self.assertNotEqual(dark["--pt-400"], "#badbad")                   # @media rules do not count
        self.assertEqual(light["--pt-800"], TOKENS["--pt-800"][1])          # the light block, quoteless selector
        dark2, light2 = b.css_tokens([".landing-root{--pt-800:#111}", "[data-pt-theme='light'] .landing-root{--pt-50:#222}"])
        self.assertEqual(light2["--pt-800"], "#111")                       # light starts from dark, across sheets
        self.assertEqual(b._norm("#ABC"), "#aabbcc")

    def test_too_few_colour_rows_fails(self):
        few = dict(list(STATED.items())[:5])
        with self.assertRaisesRegex(Fail, r"states 5 colour tokens"):
            self.run_check(get=site(body=page(stated=few)))

    def test_a_missing_section_fails(self):
        with self.assertRaisesRegex(Fail, r"missing section #voice"):
            self.run_check(get=site(body=page(sections=b.SECTIONS[:-1])))

    def test_a_file_that_does_not_download_fails(self):
        def head(url, timeout=30):
            return (404, {"content-type": "text/html"}) if url.endswith("field-desktop.jpg") else head_ok(url)
        with self.assertRaisesRegex(Fail, r"field-desktop\.jpg -> 404"):
            self.run_check(head=head)

    def test_a_file_served_as_the_wrong_type_fails(self):
        def head(url, timeout=30):
            return (200, {"content-type": "text/html"}) if url.endswith(".zip") else head_ok(url)
        with self.assertRaisesRegex(Fail, r"assets\.zip -> 200 text/html"):
            self.run_check(head=head)

    def test_files_follow_the_apex_redirect(self):
        calls = []

        def head(url, timeout=30):
            calls.append(url)
            return (307, {"location": url.replace("https://platinum.dev", "https://www.platinum.dev")}) if "//platinum.dev" in url else head_ok(url)
        self.run_check(head=head)
        self.assertTrue(any("www.platinum.dev/brand/" in u for u in calls))

    def test_brand_must_redirect_permanently_to_the_page(self):
        with self.assertRaisesRegex(Fail, r"GET /brand -> \[307"):
            self.run_check(get=site(redirect=307))
        with self.assertRaisesRegex(Fail, r"wanted a permanent redirect"):
            self.run_check(get=site(redirect_to="/"))

    def test_sso_wall_skips(self):
        def get(url, timeout=30):
            return 302, {"location": "https://vercel.com/sso/x"}, "", 1.0
        with self.assertRaises(Skip):
            self.run_check(get=get, api="https://api-dev.platinum.dev")

    def test_lane_serves_its_own_web(self):
        seen = []

        @web.contextlib.contextmanager
        def local(note=None):
            seen.append(1); yield "http://127.0.0.1:1"
        with patch.object(web, "_local_origin", local):
            self.run_check(api="https://78.232.61.154")
        self.assertEqual(seen, [1])

    def test_refs_include_previews_and_css_urls(self):
        refs = b.asset_refs(page())
        self.assertIn("/brand/wallpapers/preview/platinum-ground-field.jpg", refs)
        self.assertIn("/brand/platinum-brand-assets.zip", refs)


if __name__ == "__main__":
    unittest.main()
