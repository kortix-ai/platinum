"""Local oracle tests for checks_web_inference_logos; they do not replace the live check."""
import json
import pathlib
import unittest
from unittest.mock import Mock, patch

import checks_web_inference_logos as w
from core import Fail, REGISTRY, Skip

REPO = pathlib.Path(__file__).resolve().parents[2]
LOGOS = REPO / "apps" / "web" / "public" / "model-logos"
TABLE = (LOGOS / "makers.json").read_text()
MAKERS = json.loads(TABLE)["makers"]
SVG = {p.name: p.read_text() for p in LOGOS.glob("*.svg")}
HTML = '<script src="/_next/static/chunks/a.js" async=""></script><script src="/_next/static/chunks/page.js" async=""></script>'
# The dashboard chunk keeps these literals through minification (next build of this head).
CHUNK = 'let a="/model-logos/";var t=JSON.parse(\'{"makers":[{"key":"deepseek","logo":"deepseek.svg"}]}\');(0,r.jsx)("span",{children:"Internal"})'
# GET /v1/inference/models for an org granted the private models and a prototype.
LISTED = [
    {"id": "deepseek-v4.1-flash", "owned_by": "platinum", "name": "DeepSeek V4.1 Flash"},
    {"id": "glm-5.3-flash", "owned_by": "platinum", "name": "GLM 5.3 Flash"},
    {"id": "qwen3.8-27b", "owned_by": "platinum", "name": "DeepSeek V4.1 Flash (voice fast lane)", "private": True},
    {"id": "gpt-oss-20b", "owned_by": "platinum", "name": "DeepSeek V4.1 Flash (voice router)", "private": True},
    {"id": "gemini-3.5-flash-lite", "owned_by": "platinum", "name": "Gemini 3.5 Flash-Lite", "private": True},
    {"id": "whisper-large-v3", "owned_by": "platinum", "name": "Inworld STT 1", "private": True},
    {"id": "inworld-tts-2", "owned_by": "platinum", "name": "Inworld TTS-2", "private": True},
    {"id": "hula", "owned_by": "platinum", "name": "Kortix Hula", "private": True},
    {"id": "giga-box", "owned_by": "self"},   # the GPU box's own list: not a named model
]


def run(files=None, listed=LISTED, chunks=None, api_code=200):
    files = {"makers.json": (200, {"content-type": "application/json"}, TABLE),
             **{n: (200, {"content-type": "image/svg+xml"}, s) for n, s in SVG.items()}, **(files or {})}
    chunks = chunks or {"a.js": "x", "page.js": CHUNK}

    def fetch(url):
        name = url.rsplit("/", 1)[-1]
        if "/_next/" in url:
            return 200, {}, chunks[name], 1.0
        code, hdrs, body = files.get(name, (404, {}, "not found"))
        return code, hdrs, body, 1.0

    ctx = Mock()
    ctx.req.return_value = (api_code, {"object": "list", "data": listed}, None)
    with patch.object(w.web, "_fetch", side_effect=fetch), \
         patch.object(w.brand, "_follow", return_value=("https://www.platinum.dev/dashboard", 200, {}, HTML, [200])):
        w.assert_logos(ctx, "https://www.platinum.dev")
    return {c.args[0]: c.args[1] for c in ctx.metric.call_args_list}, ctx


class Makers(unittest.TestCase):
    def test_registered_light_web_check(self):
        c = REGISTRY["web.inference_model_logos"]
        self.assertEqual((c.category, c.cost), ("web", "light"))

    def test_the_repo_table_resolves_today_s_catalog_like_the_dashboard(self):
        # apps/web/test/model-logos.test.tsx asserts the same cases against lib/model-makers.ts.
        cases = {
            "deepseek-v4.1-flash": "deepseek", "glm-5.3-flash": "zai", "qwen3.8-27b": "deepseek", "gpt-oss-20b": "deepseek",
            "gemini-3.5-flash-lite": "gemini", "whisper-large-v3": "inworld", "inworld-tts-2": "inworld", "hula": "kortix",
        }
        for m in LISTED[:-1]:
            self.assertEqual(w.maker_of(MAKERS, m)["key"], cases[m["id"]], m["id"])
        self.assertEqual(w.maker_of(MAKERS, {"id": "whisper-large-v4", "name": "Voice"})["key"], "openai")
        self.assertEqual(w.maker_of(MAKERS, {"id": "qwen4-8b"})["key"], "qwen")
        self.assertIsNone(w.maker_of(MAKERS, {"id": "acme-1", "name": "Acme One"}))
        self.assertEqual(w.table_problems(json.loads(TABLE)), [])

    def test_passes_and_counts_the_org_s_models(self):
        m, ctx = run()
        self.assertEqual(m["inference_logo_files"], 5)
        self.assertEqual(m["inference_models_listed"], 8)
        self.assertEqual(m["inference_models_with_logo"], 6)   # Inworld's two show its monogram: no file in the set
        self.assertEqual(m["inference_models_private"], 6)

    def test_prod_before_this_change_fails_on_the_missing_table(self):
        with self.assertRaises(Fail) as e:
            run(files={"makers.json": (404, {}, "not found")})
        self.assertIn("no maker table", str(e.exception))

    def test_a_logo_that_loads_from_a_cdn_fails(self):
        bad = SVG["deepseek.svg"].replace("<title>", '<image href="https://cdn.example.com/x.png"/><title>')
        with self.assertRaises(Fail) as e:
            run(files={"deepseek.svg": (200, {"content-type": "image/svg+xml"}, bad)})
        self.assertIn("loads from elsewhere", str(e.exception))

    def test_a_missing_logo_file_fails(self):
        with self.assertRaises(Fail) as e:
            run(files={"zai.svg": (404, {}, "")})
        self.assertIn("zai.svg -> 404", str(e.exception))

    def test_a_table_that_loses_an_anchor_fails(self):
        doc = json.loads(TABLE)
        doc["makers"] = [x for x in doc["makers"] if x["key"] != "kortix"]
        with self.assertRaises(Fail) as e:
            run(files={"makers.json": (200, {}, json.dumps(doc))})
        self.assertIn("hula (Kortix Hula) -> None, wanted kortix", str(e.exception))

    def test_a_dashboard_without_the_logo_code_fails(self):
        with self.assertRaises(Fail) as e:
            run(chunks={"a.js": "x", "page.js": "(0,r.jsx)('div',{children:m.name})"})
        self.assertIn("draws from /model-logos/", str(e.exception))

    def test_an_unknown_maker_is_a_note_not_a_failure(self):
        m, ctx = run(listed=LISTED + [{"id": "acme-1", "owned_by": "platinum", "name": "Acme One"}])
        self.assertEqual(m["inference_models_listed"], 9)
        self.assertTrue(any("monogram" in c.args[0] and "acme-1" in c.args[0] for c in ctx.note.call_args_list))

    def test_an_api_that_does_not_list_models_still_checks_the_web(self):
        m, ctx = run(api_code=403)
        self.assertNotIn("inference_models_listed", m)
        self.assertEqual(m["inference_logo_files"], 5)

    def test_sso_wall_skips(self):
        with self.assertRaises(Skip):
            run(files={"makers.json": (302, {"location": "https://vercel.com/sso-api?x"}, "")})


if __name__ == "__main__":
    unittest.main()
