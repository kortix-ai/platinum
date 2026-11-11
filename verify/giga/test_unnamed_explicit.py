import unittest
from unittest.mock import patch
from core import Fail, REGISTRY
import checks_unnamed_explicit as checks


class Fake:
    def __init__(self, answers=None):
        self.answers = iter(answers or [(201, {"id": "sbx_one"}), (201, {"id": "sbx_two"}), (404, {})])
        self.requests, self.adopted, self.deleted, self.waited = [], [], [], []
        self.reserves = 0
    def create_body(self, **extra):
        return {"metadata": {}, **extra}
    def reserve(self):
        self.reserves += 1
    def req(self, method, path, body, **kwargs):
        assert method == "POST" and path == "/v1/sandboxes"
        assert "headers" not in kwargs
        self.requests.append(body)
        code, info = next(self.answers)
        return code, info, 1.0
    def adopt(self, sid):
        self.adopted.append(sid)
    def metric(self, *a):
        pass
    def time(self, *a):
        pass
    def wait_state(self, sid, states, **kwargs):
        self.waited.append(sid)
    def exec(self, sid, cmd):
        return "keyed-42\n", "", 1.0
    def delete(self, sid):
        self.deleted.append(sid)


class UnnamedExplicit(unittest.TestCase):
    def run_check(self, ctx):
        with patch.object(checks, "shared_template", return_value=("tpl_explicit", "name")):
            checks.create_unnamed_explicit(ctx)
    def test_contract(self):
        self.assertEqual(REGISTRY["lifecycle.create_unnamed_explicit"].kind, "correctness")
        c = Fake(); self.run_check(c)
        self.assertEqual(c.reserves, 2)
        self.assertEqual(c.adopted, ["sbx_one", "sbx_two"])
        self.assertEqual(c.deleted, c.adopted)
        self.assertEqual(c.waited, c.adopted)
        self.assertEqual(c.requests[0], c.requests[1])
        self.assertNotIn("name", c.requests[0])
        self.assertEqual(c.requests[0]["template"], "tpl_explicit")
    def test_replay_or_missing_template_success_fails(self):
        for answers in [[(201, {"id": "sbx_one"}), (201, {"id": "sbx_one"})],
                        [(201, {"id": "sbx_one"}), (201, {"id": "sbx_two"}), (201, {"id": "sbx_leak"})]]:
            c = Fake(answers)
            with self.assertRaises(Fail):
                self.run_check(c)
            self.assertIn(answers[-1][1]["id"], c.adopted)
    def test_broken_guest_fails(self):
        with patch.object(Fake, "exec", return_value=("wrong", "", 1.0)):
            with self.assertRaises(Fail):
                self.run_check(Fake())


if __name__ == "__main__":
    unittest.main()
