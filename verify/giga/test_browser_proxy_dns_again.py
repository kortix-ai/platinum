"""browsers.proxy asks a create once more when the guest's lookup of the proxy's name answered EAI_AGAIN (release
gates 8a5a7d584 and c0079be91 failed on that one lookup alone), and judges every other answer, or a second
EAI_AGAIN, as before."""
import unittest

import checks_browser_proxy as p

AGAIN = (500, {"error": "proxy: cannot reach the proxy (EAI_AGAIN)", "code": "proxy_unreachable"}, 30)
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
        self.addCleanup(setattr, p, "DNS_AGAIN_WAIT_S", p.DNS_AGAIN_WAIT_S)
        p.DNS_AGAIN_WAIT_S = 0

    def test_the_predicate(self):
        self.assertTrue(p.dns_again(*AGAIN[:2]))
        self.assertFalse(p.dns_again(*REFUSED[:2]))
        self.assertFalse(p.dns_again(400, {"code": "proxy_auth_failed"}))
        self.assertFalse(p.dns_again(500, "EAI_AGAIN"))

    def test_an_eai_again_is_asked_once_more_and_noted(self):
        ctx = FakeCtx([AGAIN, MADE])
        self.assertEqual(p._create_once_more_on_dns_again(ctx, {"name": "giga-proxy"}), MADE)
        self.assertEqual(len(ctx.asked), 2)
        self.assertIn("EAI_AGAIN", ctx.notes[0])
        self.assertEqual(ctx.metrics, {"proxy_dns_again": True})

    def test_a_second_eai_again_is_the_answer(self):
        ctx = FakeCtx([AGAIN, AGAIN, MADE])
        self.assertEqual(p._create_once_more_on_dns_again(ctx, {"name": "giga-proxy"}), AGAIN)
        self.assertEqual(len(ctx.asked), 2)

    def test_any_other_answer_is_not_asked_again(self):
        for first in (REFUSED, MADE, (400, {"code": "proxy_auth_failed"}, 20)):
            ctx = FakeCtx([first, MADE])
            self.assertEqual(p._create_once_more_on_dns_again(ctx, {"name": "giga-proxy-bad"}), first)
            self.assertEqual((len(ctx.asked), ctx.notes), (1, []))


if __name__ == "__main__":
    unittest.main()
