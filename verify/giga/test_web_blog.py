"""Local oracle tests for checks_web_blog; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_web_blog as c
from core import Fail, REGISTRY

O = "https://www.platinum.dev"
URL = f"{O}/blog/fork-a-sandbox"
FEED = ('<?xml version="1.0"?><rss version="2.0"><channel><title>Platinum Blog</title>'
        f'<item><title>Fork &amp; run</title><link>{URL}</link></item></channel></rss>')
BLOG_LD = ('<script type="application/ld+json">{"@type":"Blog","url":"%s/blog","blogPost":[{"@type":"BlogPosting",'
           '"headline":"Fork & run","url":"%s"}]}</script>') % (O, URL)
INDEX = BLOG_LD + '<ol><li><h2><a href="/blog/fork-a-sandbox">Fork &amp; run</a></h2></li></ol>'
POST = (f'<link rel="canonical" href="{URL}"/><meta property="og:image" content="{O}/blog-og/fork-a-sandbox"/>'
        '<script type="application/ld+json">{"@type":"BlogPosting","headline":"Fork & run","datePublished":"2026-11-12","dateModified":"2026-11-12"}</script>'
        '<span><time dateTime="2026-11-12">Nov 12, 2026</time></span>')
MD = "# Fork & run\nOne line.\nURL: /blog/fork-a-sandbox\n"
SITEMAP = (f"<urlset><url><loc>{O}/</loc></url><url><loc>{O}/blog</loc><lastmod>2026-11-12</lastmod></url>"
           f"<url><loc>{URL}</loc><lastmod>2026-11-12</lastmod></url></urlset>")
REFRESHED = (POST.replace('"dateModified":"2026-11-12"', '"dateModified":"2026-12-02"')
             + '<span><time dateTime="2026-12-02">Updated Dec 2, 2026</time></span>')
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

    def test_a_post_named_in_the_index_json_ld_but_not_shown_passes_beside_a_shown_one(self):
        # #4578: people see only listed posts; the structured data names every one.
        url2 = f"{O}/blog/second-post"
        feed = FEED.replace("</channel>", f"<item><title>Second</title><link>{url2}</link></item></channel>")
        index = INDEX.replace('}]}</script>', '},{"@type":"BlogPosting","headline":"Second","url":"%s"}]}</script>' % url2)
        post2 = POST.replace(URL, url2).replace("fork-a-sandbox", "second-post").replace("Fork & run", "Second")
        md2 = MD.replace("fork-a-sandbox", "second-post").replace("Fork & run", "Second")
        sitemap = SITEMAP.replace("</urlset>", f"<url><loc>{url2}</loc><lastmod>2026-11-12</lastmod></url></urlset>")
        llms = LLMS + f"- [Second]({url2}) — 2026-11-12: One line.\n"
        ctx = self.run_check(**{"/blog/rss.xml": (200, {"content-type": "application/rss+xml"}, feed), "/blog": (200, {}, index),
                                "/blog/second-post": (200, {}, post2),
                                "/blog/second-post.md": (200, {"content-type": "text/markdown; charset=utf-8"}, md2),
                                "/sitemap.xml": (200, {}, sitemap), "/llms.txt": (200, {}, llms)})
        ctx.metric.assert_any_call("blog_posts_shown", 1)

    def test_a_post_missing_from_the_index_json_ld_fails(self):
        with self.assertRaisesRegex(Fail, "structured data does not name /blog/fork-a-sandbox"):
            self.run_check(**{"/blog": (200, {}, INDEX.replace(BLOG_LD, ""))})

    def test_an_index_that_shows_no_post_fails(self):
        with self.assertRaisesRegex(Fail, "people see no post"):
            self.run_check(**{"/blog": (200, {}, BLOG_LD + "<ol></ol>")})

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

    def test_a_refreshed_post_with_matching_dates_passes(self):
        self.run_check(**{"/blog/fork-a-sandbox": (200, {}, REFRESHED),
                          "/sitemap.xml": (200, {}, SITEMAP.replace("2026-11-12</lastmod></url></urlset>", "2026-12-02</lastmod></url></urlset>"))})

    def test_dates_that_disagree_fail(self):
        with self.assertRaisesRegex(Fail, "no dateModified"):
            self.run_check(**{"/blog/fork-a-sandbox": (200, {}, POST.replace(',"dateModified":"2026-11-12"', ""))})
        with self.assertRaisesRegex(Fail, "before datePublished"):
            self.run_check(**{"/blog/fork-a-sandbox": (200, {}, POST.replace('"dateModified":"2026-11-12"', '"dateModified":"2026-11-01"')),
                              "/sitemap.xml": (200, {}, SITEMAP.replace("2026-11-12</lastmod></url></urlset>", "2026-11-01</lastmod></url></urlset>"))})
        with self.assertRaisesRegex(Fail, "sitemap lastmod 2026-11-12 differs"):
            self.run_check(**{"/blog/fork-a-sandbox": (200, {}, REFRESHED)})
        no_label = REFRESHED.replace("Updated Dec 2, 2026", "Dec 2, 2026")
        with self.assertRaisesRegex(Fail, "shows no Updated date"):
            self.run_check(**{"/blog/fork-a-sandbox": (200, {}, no_label),
                              "/sitemap.xml": (200, {}, SITEMAP.replace("2026-11-12</lastmod></url></urlset>", "2026-12-02</lastmod></url></urlset>"))})
        with self.assertRaisesRegex(Fail, "never refreshed, yet the page shows Updated"):
            self.run_check(**{"/blog/fork-a-sandbox": (200, {}, POST + '<time dateTime="2026-12-02">Updated Dec 2</time>')})

    def test_the_card_check_follows_the_apex_redirect(self):
        apex, www = "https://platinum.dev/blog-og/x", "https://www.platinum.dev/blog-og/x"
        heads = {apex: (307, {"location": www}), www: (200, {"content-type": "image/png"})}
        with patch.object(c.brand, "_head", side_effect=lambda u: heads[u]):
            self.assertEqual(c._head_followed(apex)[0], 200)
        heads[apex] = (307, {"location": "https://elsewhere.example/x"})
        with patch.object(c.brand, "_head", side_effect=lambda u: heads[u]):
            self.assertEqual(c._head_followed(apex)[0], 307, "a redirect off the site is not followed")

if __name__ == "__main__":
    unittest.main()
