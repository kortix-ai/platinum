"""Local oracle tests for the registered live named/unkeyed lifecycle check."""
import unittest
from unittest.mock import patch
import checks_keyed_create as checks
from core import Fail, REGISTRY


class Fake:
    def __init__(self, answers=None):
        self.answers = iter(answers or [(201, {"id": "sbx_one"}), (409, {"code": "name_taken"}), (404, {"code": "not_found"})])
        self.requests, self.adopted, self.deleted, self.waited = [], [], [], []
        self.reserves = 0
    def create_body(self, **extra):
        return {"template": "named-template", "metadata": {}, **extra}
    def reserve(self):
        self.reserves += 1
    def req(self, method, path, body, **kwargs):
        assert method == "POST" and path == "/v1/sandboxes"
        assert "headers" not in kwargs, "an unkeyed check must not send a key"
        self.requests.append(body)
        code, b = next(self.answers)
        return code, b, 1.0
    def adopt(self, sid):
        self.adopted.append(sid)
    def metric(self, *a):
        pass
    def time(self, *a):
        pass
    def wait_state(self, sid, states, **kwargs):
        self.waited.append((sid, states))
    def exec(self, sid, cmd):
        return "keyed-42\n", "", 1.0
    def delete(self, sid):
        self.deleted.append(sid)


class NamedUnkeyed(unittest.TestCase):
    def test_registered_correctness_and_full_contract(self):
        self.assertEqual(REGISTRY["lifecycle.create_named_unkeyed"].kind, "correctness")
        ctx = Fake()
        checks.create_named_unkeyed(ctx)
        self.assertEqual(ctx.reserves, 1)
        self.assertEqual(ctx.adopted, ["sbx_one"])
        self.assertEqual(ctx.deleted, ["sbx_one"])
        self.assertEqual(ctx.waited, [("sbx_one", {"running"})])
        self.assertEqual(ctx.requests[0], ctx.requests[1])
        self.assertNotEqual(ctx.requests[0]["name"], ctx.requests[2]["name"])
        self.assertTrue(ctx.requests[2]["template"].startswith("giga-missing-"))

    def test_wrong_refusal_or_unexpected_creation_fails_and_adopts(self):
        for second, third in [((200, {"id": "sbx_leak"}), (404, {})), ((409, {"code": "wrong"}), (404, {})), ((409, {"code": "name_taken"}), (201, {"id": "sbx_leak"})), ((409, {"code": "name_taken"}), (500, {}))]:
            with self.subTest(second=second, third=third):
                ctx = Fake([(201, {"id": "sbx_one"}), second, third])
                with self.assertRaises(Fail):
                    checks.create_named_unkeyed(ctx)
                if second[0] == 200 or third[0] == 201:
                    self.assertIn("sbx_leak", ctx.adopted)

    def test_broken_guest_fails(self):
        ctx = Fake()
        with patch.object(ctx, "exec", return_value=("wrong", "", 1.0)):
            with self.assertRaises(Fail):
                checks.create_named_unkeyed(ctx)


if __name__ == "__main__":
    unittest.main()
