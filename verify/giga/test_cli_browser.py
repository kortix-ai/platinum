"""Offline tests of checks_cli_browser: what it makes is deleted when it stops partway. Not live platform evidence."""
import contextlib
import json
import subprocess
import unittest
from unittest import mock

import checks_cli_browser as c
from core import Fail


class Target:
    """An organization that has a browser of its own, and a pt that makes browsers in it."""

    def __init__(self, strict=True, loads=True, lost=False, refuses=()):
        self.strict, self.loads, self.lost, self.refuses = strict, loads, lost, refuses
        self.browsers = {"brw_someone": "their-own"}
        self.extensions, self.logins = {"bex_1"}, {"bcr_someone"}
        self.lines, self.deleted = [], []

    def reserve(self, n=1):
        pass

    def adopt(self, sid):
        pass

    def metric(self, name, value):
        pass

    def req(self, method, path, *_, **__):
        if method == "GET":
            return 200, {"rows": [{"id": i, "name": n} for i, n in self.browsers.items()]}, 1
        self.deleted.append(path)
        rid = path.rsplit("/", 1)[1]
        if rid in self.refuses:
            return 500, {}, 1
        self.browsers.pop(rid, None)
        self.extensions.discard(rid)
        self.logins.discard(rid)
        return 200, {}, 1

    def pt(self, _ctx, _cli, *args, stdin=""):
        self.lines.append(args)
        if args[:2] == ("credential", "create"):
            return 1, "", "(409) a browser credential of that name already exists"
        if "--extention" in args and self.strict:
            return 1, "", "unknown flag --extention"
        bid = f"brw_{len(self.browsers)}"
        self.browsers[bid] = args[args.index("--name") + 1]
        if self.lost:
            raise subprocess.TimeoutExpired("pt", 300)
        loaded = [{"id": "bex_1"}] if self.loads and "--extension" in args else []
        return 0, json.dumps({"id": bid, "sandbox_id": "sbx_1", "extensions": loaded}), ""


def run(target, check=c.cli_create_extension):
    with mock.patch.multiple(c, _cli=lambda: contextlib.nullcontext("cli"), browsers_on=lambda *_, **__: contextlib.nullcontext(),
                             _uploaded=lambda *_: "bex_1", _pt=target.pt):
        check(target)


class CleansUp(unittest.TestCase):
    def left(self, target):
        return set(target.browsers), target.extensions

    def test_a_pass_leaves_nothing_and_limits_every_browser(self):
        t = Target()
        run(t)
        self.assertEqual(self.left(t), ({"brw_someone"}, set()))
        for line in t.lines:
            at = line.index("--max-duration")
            self.assertEqual(line[at:at + 4], ("--max-duration", "10", "--on-expire", "delete"))

    def test_a_cli_that_drops_the_flag_fails_and_its_browser_is_deleted(self):
        t = Target(strict=False)
        with self.assertRaisesRegex(Fail, "started 1 browser"):
            run(t)
        self.assertEqual(self.left(t), ({"brw_someone"}, set()))

    def test_a_browser_without_the_extension_fails_and_is_deleted(self):
        t = Target(loads=False)
        with self.assertRaisesRegex(Fail, "extensions read"):
            run(t)
        self.assertEqual(self.left(t), ({"brw_someone"}, set()))

    def test_a_browser_whose_answer_was_lost_is_found_by_its_name(self):
        t = Target(lost=True)
        with self.assertRaises(subprocess.TimeoutExpired):
            run(t)
        self.assertEqual(self.left(t), ({"brw_someone"}, set()))

    def test_a_delete_that_is_refused_is_named_and_the_rest_is_deleted(self):
        t = Target(refuses=("brw_1",))
        with self.assertRaisesRegex(Fail, "not cleaned up: /v1/browsers/brw_1 -> 500"):
            run(t)
        self.assertEqual(self.left(t), ({"brw_someone", "brw_1"}, set()))

    def test_a_login_that_was_not_made_is_not_deleted(self):
        t = Target()
        with self.assertRaises(Fail):
            run(t, c.cli_credential)
        self.assertEqual((t.deleted, t.logins), ([], {"bcr_someone"}))


if __name__ == "__main__":
    unittest.main()
