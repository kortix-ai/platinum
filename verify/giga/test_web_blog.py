"""Local oracle tests for checks_web_blog; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_web_blog as c
from core import Fail, REGISTRY

O = "https://www.platinum.dev"
URL = f"{O}/blog/fork-a-sandbox"
FEED = ('<?xml version="1.0"?><rss version="2.0"><channel><title>Platinum Blog</title>'
        f'<item><title>Fork &amp; run</title><link>{URL}</link></item></channel></rss>')
INDEX = '<ol><li><h2><a href="/blog/fork-a-sandbox">Fork &amp; run</a></h2></li></ol>'
POST = (f'<link rel="canonical" href="{URL}"/><meta property="og:image" content="{O}/blog-og/fork-a-sandbox"/>'
        '<script type="application/ld+json">{"@type":"BlogPosting","headline":"Fork & run","datePublished":"2026-11-12"}</script>')
MD = "# Fork & run\nOne line.\nURL: /blog/fork-a-sandbox\n"
SITEMAP = f"<urlset><url><loc>{O}/</loc></url><url><loc>{O}/blog</loc></url><url><loc>{URL}</loc></url></urlset>"
LLMS = f"# Platinum Documentation\n\n## Blog\n\n- [Fork & run]({URL}) — 2026-11-12: One line.\n"
EMPTY_SITEMAP = f"<urlset><url><loc>{O}/</loc></url><url><loc>{O}/docs</loc></url></urlset>"


def site(**over):
    pages = {
        "/blog/rss.xml": (200, {"content-type": "application/rss+xml"}, FEED),
        "/blog": (200, {}, INDEX),
        "/blog/fork-a-sandbox": (200, {}, POST),
        "/blog/fork-a-sandbox.md": (200, {"content-type": "text/markdown; charset=utf-8"}, MD),
        "/sitemap.xml": (200, {}, SITEMAP),
        "/llms.txt": (200, {}, LLMS),
    }
    pages.update(over)

    def get(url, timeout=30):
        path = url[len(O):]
        code, hdrs, body = pages.get(path, (404, {}, ""))
        return code, hdrs, body, 5.0
    return get


class WebBlog(unittest.TestCase):
    def run_check(self, head=(200, {"content-type": "image/png"}), **over):
        ctx = Mock()
        with patch.object(c.web, "_get", side_effect=site(**over)), patch.object(c.brand, "_head", return_value=head):
            c.assert_blog(ctx, O)
        return ctx

    def test_registered_as_light_correctness(self):
        self.assertEqual(REGISTRY["web.blog"].kind, "correctness")
        self.assertEqual(REGISTRY["web.blog"].cost, "light")

    def test_a_published_post_passes(self):
        self.run_check().metric.assert_any_call("blog_posts", 1)

    def test_no_post_and_no_blog_passes(self):
        ctx = self.run_check(**{"/blog/rss.xml": (404, {}, ""), "/blog": (404, {}, ""), "/sitemap.xml": (200, {}, EMPTY_SITEMAP),
                                "/llms.txt": (200, {}, "# Platinum Documentation\n")})
        ctx.metric.assert_any_call("blog_posts", 0)

    def test_no_post_but_an_index_or_a_sitemap_row_fails(self):
        with self.assertRaisesRegex(Fail, "index exists"):
            self.run_check(**{"/blog/rss.xml": (404, {}, "")})
        with self.assertRaisesRegex(Fail, "sitemap.xml lists"):
            self.run_check(**{"/blog/rss.xml": (404, {}, ""), "/blog": (404, {}, "")})

    def test_a_post_that_names_another_canonical_fails(self):
        with self.assertRaisesRegex(Fail, "canonical"):
            self.run_check(**{"/blog/fork-a-sandbox": (200, {}, POST.replace(URL, f"{O}/"))})

    def test_a_post_without_blogposting_json_ld_fails(self):
        with self.assertRaisesRegex(Fail, "BlogPosting"):
            self.run_check(**{"/blog/fork-a-sandbox": (200, {}, POST.replace("BlogPosting", "WebPage"))})

    def test_a_missing_card_twin_or_llms_row_fails(self):
        with self.assertRaisesRegex(Fail, "og:image"):
            self.run_check(head=(404, {}))
        with self.assertRaisesRegex(Fail, r"\.md"):
            self.run_check(**{"/blog/fork-a-sandbox.md": (404, {}, "")})
        with self.assertRaisesRegex(Fail, "llms.txt does not list"):
            self.run_check(**{"/llms.txt": (200, {}, "# Platinum Documentation\n")})


if __name__ == "__main__":
    unittest.main()
