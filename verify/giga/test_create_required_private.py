"""Offline oracle and cleanup tests, not live API evidence."""
import copy
import unittest
from unittest.mock import MagicMock, patch

import checks_create_required_private as checks
from core import Fail


class RequiredPrivateCheckTests(unittest.TestCase):
    def exercise(self, mutate=None, bad_bytes=False, bad_mismatch=False, one_read=False):
        ctx, vols = MagicMock(), MagicMock()
        ctx.create_body.side_effect = lambda **kw: {**kw, "metadata": {"giga_run": "offline"}}
        ctx.exec.side_effect = lambda sid, cmd: (("wrong" if bad_bytes else
            "company-required-42" if "company" in cmd else "user-required-42"), 0, 1)
        vols.make.return_value = ("volume-name", {"id": "vol_test", "name": "volume-name"})
        rows = {path: {"state": "mounted", "volume_id": "vol_test", "subdir": "/" + subdir,
                       "required": True, "share": "private", "share_effective": "private",
                       "share_fallback_reason": None, "code": None, "retry_at": None}
                for path, subdir in [("/drive/company", "Company"), ("/drive/me", "Users/probe")]}
        if mutate:
            mutate(rows)
        result = (201, {"id": "sbx_other"}, 1) if bad_mismatch else (422, {"code": "idempotency_key_reused"}, 1)
        seen = set()
        def read_mount(c, sid, path):
            if one_read and path in seen:
                return None
            seen.add(path)
            return copy.deepcopy(rows[path])
        with patch.object(checks, "Vols", return_value=vols), \
             patch.object(checks, "shared_template", return_value=("tpl_id", "tpl-name")), \
             patch.object(checks, "must_put") as put, \
             patch.object(checks, "first", return_value="sbx_one") as first, \
             patch.object(checks, "mount_of", side_effect=read_mount), \
             patch.object(checks, "post", return_value=result), \
             patch.object(checks, "same_box") as replay, patch.object(checks, "alive"):
            try:
                checks.named_keyed_required_private_create(ctx)
                body = first.call_args.args[1]
                self.assertEqual(body["template"], "tpl-name")
                self.assertEqual(body["volumes"], [
                    {"volume_id": "vol_test", "mount_path": "/drive/company", "subpath": "/Company"},
                    {"volume_id": "vol_test", "mount_path": "/drive/me", "subpath": "/Users/probe"}])
                self.assertEqual(put.call_count, 2)
                self.assertEqual(replay.call_count, 2)
                ctx.metric.assert_called_once_with("required_private_sandbox", "sbx_one")
            finally:
                vols.cleanup.assert_called_once()
                if bad_mismatch:
                    ctx.adopt.assert_called_once_with("sbx_other")

    def test_exact_legacy_array_defaults_and_cleanup(self):
        self.exercise()

    def test_validates_the_row_that_satisfied_the_poll(self):
        self.exercise(one_read=True)

    def test_wrong_required_share_path_or_volume_is_refused(self):
        for field, value in [("required", False), ("subdir", "other"), ("volume_id", "wrong"),
                             ("share", "node"), ("share_effective", "node"),
                             ("share_fallback_reason", "flag_off"), ("code", "volume_locked"),
                             ("retry_at", "later")]:
            with self.subTest(field=field), self.assertRaises(Fail):
                self.exercise(lambda rows: rows["/drive/me"].update({field: value}))

    def test_wrong_bytes_are_refused(self):
        with self.assertRaises(Fail):
            self.exercise(bad_bytes=True)

    def test_mismatch_box_is_adopted_for_cleanup_then_refused(self):
        with self.assertRaises(Fail):
            self.exercise(bad_mismatch=True)


if __name__ == "__main__":
    unittest.main()
