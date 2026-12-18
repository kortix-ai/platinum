"""browsers.proxy asks a create once more when the guest's lookup of the proxy's name answered EAI_AGAIN (release
gates 8a5a7d584 and c0079be91 failed on that one lookup alone), and judges every other answer, or a second
EAI_AGAIN, as before."""
import inspect
import unittest

import checks_browser_proxy as p

AGAIN = (500, {"error": "proxy: cannot reach the proxy (EAI_AGAIN)", "code": "proxy_unreachable"}, 30)
# The control plane's own exec into the guest failing (proxy.ts "the check could not run (...)") is not the lookup.
EXEC_AGAIN = (500, {"error": "proxy: the check could not run (getaddrinfo EAI_AGAIN api)", "code": "proxy_unreachable"}, 30)
REFUSED = (500, {"error": "proxy: cannot reach the proxy (ECONNREFUSED)", "code": "proxy_unreachable"}, 30)
MADE = (201, {"id": "brw_1", "status": "running"}, 900)


class FakeCtx:
    def __init__(self, answers):
        self.answers, self.asked, self.notes, self.metrics = list(answers), [], [], {}

    def req(self, method, path, body=None, **kw):
        self.asked.append((method, path, body["name"]))
        return self.answers.pop(0)

    def note(self, msg):
        self.notes.append(msg)

    def metric(self, k, v):
        self.metrics[k] = v


class DnsAgain(unittest.TestCase):
    def setUp(self):
        self.addCleanup(setattr, p, "request_pause", p.request_pause)
        self.paused = []
        p.request_pause = lambda ctx, secs: self.paused.append(secs)

    def test_the_predicate(self):
        self.assertTrue(p.dns_again(*AGAIN[:2]))
        self.assertFalse(p.dns_again(*REFUSED[:2]))
        self.assertFalse(p.dns_again(400, {"code": "proxy_auth_failed"}))
        self.assertFalse(p.dns_again(500, "EAI_AGAIN"))
        self.assertFalse(p.dns_again(*EXEC_AGAIN[:2]))

    def test_an_eai_again_is_asked_once_more_and_noted(self):
        ctx = FakeCtx([AGAIN, MADE])
        self.assertEqual(p._create_once_more_on_dns_again(ctx, {"name": "giga-proxy"}), MADE)
        self.assertEqual(len(ctx.asked), 2)
        self.assertIn("EAI_AGAIN", ctx.notes[0])
        self.assertEqual(ctx.metrics, {"proxy_dns_again": "giga-proxy"})
        self.assertEqual(self.paused, [p.DNS_AGAIN_WAIT_S])

    def test_a_second_eai_again_is_the_answer(self):
        ctx = FakeCtx([AGAIN, AGAIN, MADE])
        self.assertEqual(p._create_once_more_on_dns_again(ctx, {"name": "giga-proxy"}), AGAIN)
        self.assertEqual(len(ctx.asked), 2)

    def test_any_other_answer_is_not_asked_again(self):
        for first in (REFUSED, EXEC_AGAIN, MADE, (400, {"code": "proxy_auth_failed"}, 20)):
            ctx = FakeCtx([first, MADE])
            self.assertEqual(p._create_once_more_on_dns_again(ctx, {"name": "giga-proxy-bad"}), first)
            self.assertEqual((len(ctx.asked), ctx.notes), (1, []))


    def test_both_proxy_creates_go_through_it(self):
        src = inspect.getsource(p._proxy)
        self.assertEqual(src.count("_create_once_more_on_dns_again("), 2)
        self.assertNotIn('ctx.req("POST", "/v1/browsers",\n', src)
        for name in ('"giga-proxy-bad"', '"giga-proxy"'):
            self.assertIn(name, src)


if __name__ == "__main__":
    unittest.main()
