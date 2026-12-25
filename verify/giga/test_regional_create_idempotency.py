"""Offline oracles for lifecycle.regional_create_idempotency with the canary NOT declared (every target today)."""
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks_regional_create_idempotency as rc
from core import Fail


class Ctx:
    """A target whose keyed creates answer `answers` in order (status, body); records deletes."""
    def __init__(self, answers):
        self.t = SimpleNamespace(name="lane", api="http://127.0.0.1:3000", meta={}, template="kortix-twin", shape=(1, 1024, 10))
        self.answers, self.deleted, self.metrics, self.notes = list(answers), [], {}, []

    def req(self, method, path, body=None, **kw):
        if method == "GET" and path == "/v1/me":
            return 200, {"org": {"id": "org_x"}}, 5
        if method == "DELETE":
            self.deleted.append(path.rsplit("/", 1)[1])
            return 200, {}, 5
        return (*self.answers.pop(0), 5)

    def create_body(self, **kw):
        return {"template": self.t.template, "cpu": 1, "ram_mb": 1024, "disk_gb": 10, **kw}

    def reserve(self, n=1):
        pass

    def adopt(self, sid):
        pass

    def metric(self, k, v):
        self.metrics[k] = v

    def note(self, s):
        self.notes.append(s)


FIRST = (201, {"id": "sbx_1", "state": "running"})
REPLAY = (200, {"id": "sbx_1", "state": "running", "replayed": True})


class CanaryOff(unittest.TestCase):
    def test_the_legacy_contract_passes_and_cleans_up(self):
        ctx = Ctx([FIRST, REPLAY, REPLAY])
        rc.regional_create_idempotency(ctx)
        self.assertEqual(ctx.metrics["regional_canary_enabled"], 0)
        self.assertEqual(ctx.deleted, ["sbx_1"])

    def test_the_canary_contract_on_a_target_that_did_not_declare_it_fails(self):
        # An identical 201 for the replay is the canary's answer: it must not appear where it is off.
        with self.assertRaisesRegex(Fail, "the same request .* not the legacy replay"):
            rc.regional_create_idempotency(Ctx([FIRST, FIRST, REPLAY]))

    def test_a_422_for_an_unknown_field_fails(self):
        with self.assertRaisesRegex(Fail, "an unknown vendor field"):
            rc.regional_create_idempotency(Ctx([FIRST, REPLAY, (422, {"code": "idempotency_key_reused"})]))

    def test_a_replay_that_makes_a_new_sandbox_fails_and_both_are_deleted(self):
        ctx = Ctx([FIRST, (201, {"id": "sbx_2"}), REPLAY])
        with self.assertRaises(Fail):
            rc.regional_create_idempotency(ctx)
        self.assertEqual(sorted(ctx.deleted), ["sbx_1", "sbx_2"])

    def test_a_failed_first_create_fails(self):
        with self.assertRaisesRegex(Fail, "returned 500"):
            rc.regional_create_idempotency(Ctx([(500, {"error": "boom"})]))


if __name__ == "__main__":
    unittest.main()
