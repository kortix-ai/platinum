"""Local oracle tests for checks_web_docs_seo; they do not replace the live check."""
import json
import unittest
from datetime import datetime, timezone
from unittest.mock import Mock, patch

import checks_web_docs_seo as s
from core import Fail, REGISTRY

NOW = datetime(2026, 11, 18, 18, 0, tzinfo=timezone.utc)
CANON = "https://www.platinum.dev/docs/compare/e2b-alternative"
H1 = "E2B alternatives for persistent agent sandboxes"


def sitemap(*entries):
    """entries: (path, lastmod or None)."""
    urls = "".join(f"<url>\n<loc>https://www.platinum.dev{p}</loc>\n" + (f"<lastmod>{d}</lastmod>\n" if d else "")
                   + "<priority>0.7</priority>\n</url>\n" for p, d in entries)
    return f'<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n{urls}</urlset>\n'


# platinum.dev on 2026-11-18, before this change: no lastmod, no JSON-LD, a 63-character title.
PROD_SITEMAP = sitemap(("/", None), ("/docs/sandboxes", None), ("/docs/compare/e2b-alternative", None),
                       ("/docs/api/apps/getV1Apps", None))
PROD_PAGE = (f'<html><head><title>{H1} — Platinum Docs</title><link rel="canonical" href="{CANON}"/></head>'
             f'<body><article><h1 class="text-[1.75em] font-semibold">{H1}</h1></article></body></html>')

DATE = "2026-11-18T11:28:04Z"
LD = {"@context": "https://schema.org", "@graph": [
    {"@type": "BreadcrumbList", "itemListElement": [
        {"@type": "ListItem", "position": 1, "name": "Docs", "item": "https://www.platinum.dev/docs"},
        {"@type": "ListItem", "position": 2, "name": H1, "item": CANON}]},
    {"@type": "TechArticle", "headline": H1, "description": "Compare E2B alternatives.", "dateModified": DATE,
     "author": {"@type": "Organization", "name": "Platinum", "url": "https://www.platinum.dev"},
     "publisher": {"@type": "Organization", "name": "Platinum", "url": "https://www.platinum.dev"},
     "mainEntityOfPage": {"@type": "WebPage", "@id": CANON}}]}


def fixed_page(ld=LD, title=f"{H1} — Platinum", visible=f'<time dateTime="{DATE}">Nov 18, 2026</time>'):
    script = f'<script type="application/ld+json">{json.dumps(ld)}</script>' if ld else ""
    line = f'<p class="pt-updated">Last updated {visible}</p>' if visible else ""
    return (f'<html><head><title>{title}</title><link rel="canonical" href="{CANON}"/></head><body>'
            f'<article>{script}<h1 class="text-[1.75em] font-semibold">{H1}</h1>{line}</article></body></html>')


FIXED_SITEMAP = sitemap(("/", "2026-11-18T01:45:22Z"), ("/docs/sandboxes", "2026-11-18T00:57:03Z"),
                        ("/docs/compare/e2b-alternative", DATE), ("/docs/api/apps/getV1Apps", None))


def run(xml, body, require_dates=True):
    ctx = Mock()
    pages = {"/sitemap.xml": xml, s.PAGE: body}
    with patch.object(s.brand, "_follow", side_effect=lambda url: (url, 200, {}, pages[url.split("platinum.dev", 1)[1]], [200])):
        s._assert_docs_seo(ctx, "https://www.platinum.dev", require_dates)
    return {c.args[0]: c.args[1] for c in ctx.metric.call_args_list}


class DocsSeo(unittest.TestCase):
    def test_registered_light_web_check(self):
        c = REGISTRY["web.docs_seo"]
        self.assertEqual((c.category, c.cost, c.kind), ("web", "light", "correctness"))

    def test_prod_before_the_change_fails_on_every_signal(self):
        with self.assertRaises(Fail) as e:
            run(PROD_SITEMAP, PROD_PAGE)
        msg = str(e.exception)
        self.assertIn("2 of 2 docs guides have no <lastmod>", msg)
        self.assertIn("63 characters with a suffix", msg)
        self.assertIn("wanted a BreadcrumbList and a TechArticle", msg)

    def test_fixed_page_passes_and_counts(self):
        m = run(FIXED_SITEMAP, fixed_page())
        self.assertEqual((m["sitemap_urls"], m["sitemap_lastmod"], m["compare_title_chars"]), (4, 3, 58))

    def test_one_date_everywhere(self):
        with self.assertRaises(Fail) as e:
            run(FIXED_SITEMAP.replace(DATE, "2026-11-17T07:17:43Z"), fixed_page())
        self.assertIn("differs from the sitemap's lastmod", str(e.exception))
        with self.assertRaises(Fail) as e:
            run(FIXED_SITEMAP, fixed_page(visible=f'<time dateTime="{DATE}">Nov 17, 2026</time>'))
        self.assertIn("visible date 'Nov 17, 2026'", str(e.exception))
        with self.assertRaises(Fail) as e:
            run(FIXED_SITEMAP, fixed_page(visible=None))
        self.assertIn('no visible "Last updated" line', str(e.exception))

    def test_now_on_every_url_is_not_a_date(self):
        same = sitemap(*[(f"/docs/p{i}", "2026-11-18T17:59:00Z") for i in range(6)])
        self.assertIn("all 6 <lastmod> values are the same instant", " ".join(s.sitemap_problems(s.sitemap_dates(same), True, NOW)))
        future = sitemap(("/docs/a", "2027-01-01T00:00:00Z"))
        self.assertIn("in the future", " ".join(s.sitemap_problems(s.sitemap_dates(future), True, NOW)))

    def test_api_pages_need_no_date(self):
        self.assertEqual(s.sitemap_problems(s.sitemap_dates(FIXED_SITEMAP), True, NOW), [])

    def test_a_build_without_history_is_checked_for_everything_but_dates(self):
        undated = json.loads(json.dumps(LD))
        del undated["@graph"][1]["dateModified"]
        run(sitemap(("/docs/compare/e2b-alternative", None)), fixed_page(ld=undated, visible=None), require_dates=False)
        with self.assertRaises(Fail):
            run(sitemap(("/docs/compare/e2b-alternative", None)), fixed_page(ld=undated, visible=None), require_dates=True)

    def test_a_long_own_title_keeps_its_words_and_drops_the_suffix(self):
        long = "Daytona alternative: run the Daytona SDK on Platinum microVMs"   # 61 characters on its own
        body = fixed_page().replace(H1, long).replace(f"<title>{long} — Platinum</title>", f"<title>{long}</title>")
        self.assertFalse([p for p in s.page_problems(body, DATE, True) if "title" in p.lower()])
        self.assertTrue([p for p in s.page_problems(body.replace(f"<title>{long}</title>", f"<title>{long} — Platinum</title>"), DATE, True)
                         if "characters with a suffix" in p])

    def test_faq_or_rating_markup_fails(self):
        ld = json.loads(json.dumps(LD))
        ld["@graph"].append({"@type": "FAQPage", "mainEntity": []})
        self.assertIn("JSON-LD carries FAQPage", s.page_problems(fixed_page(ld=ld), DATE, True))

    def test_unparseable_jsonld_fails(self):
        with self.assertRaises(Fail):
            s.jsonld_nodes('<script type="application/ld+json">{"@type": </script>')


if __name__ == "__main__":
    unittest.main()
