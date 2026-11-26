"""Offline oracle/cleanup tests, not live platform evidence."""
import copy
import unittest
from unittest.mock import MagicMock, patch

import checks_create_node_fallback as checks
from core import Fail


class NodeFallbackCheckTests(unittest.TestCase):
    def exercise(self, mutate=None, bad_bytes=False, bad_mismatch=False):
        ctx, vols = MagicMock(), MagicMock()
        ctx.create_body.side_effect = lambda **kw: {**kw, "metadata": {"giga_run": "offline"}}
        ctx.exec.side_effect = lambda sid, cmd: (("wrong" if bad_bytes else
            "company-42" if "company" in cmd else "user-42"), 0, 1)
        vols.make.return_value = ("volume-name", {"id": "vol_test", "name": "volume-name"})
        rows = {
            path: {"state": "mounted", "volume_id": "vol_test", "subdir": subdir,
                   "share": "node", "share_effective": "private", "share_fallback_reason": "block_private",
                   "required": False, "code": None, "retry_at": None}
            for path, subdir in [("/drives/company", "/company"), ("/drives/me", "/users/42")]
        }
        if mutate:
            mutate(rows)
        result = (201, {"id": "sbx_other"}, 1) if bad_mismatch else (422, {"code": "idempotency_key_reused"}, 1)
        with patch.object(checks, "Vols", return_value=vols), \
             patch.object(checks, "shared_template", return_value=("tpl_id", "tpl-name")), \
             patch.object(checks, "must_put") as put, \
             patch.object(checks, "first", return_value="sbx_one") as first, \
             patch.object(checks, "mount_of", side_effect=lambda c, sid, path: copy.deepcopy(rows[path])), \
             patch.object(checks, "post", return_value=result), \
             patch.object(checks, "same_box") as replay, patch.object(checks, "alive"):
            try:
                checks.named_keyed_node_flag_off(ctx)
                body = first.call_args.args[1]
                self.assertEqual(body["template"], "tpl-name")
                self.assertEqual(len(body["volumes"]), 2)
                self.assertTrue(all(m["share"] == "node" and m["required"] is False
                                    for m in body["volumes"].values()))
                self.assertEqual(put.call_count, 2)
                self.assertEqual(replay.call_count, 2)
                ctx.metric.assert_called_once_with("platform_off_node_sandbox", "sbx_one")
            finally:
                vols.cleanup.assert_called_once()
                if bad_mismatch:
                    ctx.adopt.assert_called_once_with("sbx_other")

    def test_exact_optional_node_subpath_contract_and_cleanup(self):
        self.exercise()

    def test_a_node_share_effective_is_refused(self):
        with self.assertRaises(Fail):
            self.exercise(lambda rows: rows["/drives/company"].update(share_effective="node"))

    def test_an_older_deployment_flag_off_reason_still_passes(self):
        self.exercise(lambda rows: [r.update(share_fallback_reason="flag_off") for r in rows.values()])

    def test_wrong_fallback_required_path_or_volume_is_refused(self):
        for field, value in [("share_fallback_reason", "host_incapable"), ("required", True),
                             ("subdir", "/other"), ("volume_id", "wrong"),
                             ("code", "volume_locked"), ("retry_at", "later"),
                             ("share", "private")]:
            with self.subTest(field=field), self.assertRaises(Fail):
                self.exercise(lambda rows: rows["/drives/me"].update({field: value}))

    def test_cross_path_byte_confusion_is_refused(self):
        with self.assertRaises(Fail):
            self.exercise(bad_bytes=True)

    def test_mismatch_allocating_a_box_is_adopted_for_cleanup_then_refused(self):
        with self.assertRaises(Fail):
            self.exercise(bad_mismatch=True)


if __name__ == "__main__":
    unittest.main()
