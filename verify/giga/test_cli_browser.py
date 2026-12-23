"""Offline tests of checks_cli_browser: what it makes is deleted when it stops partway. Not live platform evidence."""
import contextlib
import hashlib
import json
from pathlib import Path
import subprocess
import unittest
from unittest import mock

import checks_cli_browser as c
from core import Fail

EXTENSIONS, LOGINS, BROWSERS = "/v1/browsers/extensions", "/v1/browsers/credentials", "/v1/browsers"


class Target:
    """An organization with things of its own, two to a page of every list, and a pt that adds to them.
    `lost`: the command whose answer never arrives; `cut`: it says so
    at once, as pt does when the connection drops. `stuck`: a list that says there is more and gives none.
    `strict`: pt refuses a flag it does not know. `loads`: the browser gets its extension."""

    def __init__(self, lost=None, cut=False, stuck=None, refuses=(), taken=False, strict=True, loads=True):
        self.lost, self.cut, self.stuck, self.refuses, self.taken = lost, cut, stuck, refuses, taken
        self.lists = {EXTENSIONS: [{"id": f"bex_own{i}", "name": f"own {i}", "sha256": "0"} for i in range(5)],
                      LOGINS: [{"id": f"bcr_own{i}", "name": f"own-{i}", "login_url": None, "has_totp": True} for i in range(3)]}
        self.lists[BROWSERS] = []
        self.strict, self.loads = strict, loads
        self.own = json.dumps(self.lists)
        self.lines, self.deleted = [], []

    def reserve(self, n=1):
        pass

    def adopt(self, sid):
        pass

    def metric(self, name, value):
        pass

    def find(self, path):
        base, rid = path.rsplit("/", 1)
        return self.lists.get(base, []), next((r for r in self.lists.get(base, []) if r["id"] == rid), None)

    def matching(self, rows, query):
        want = dict(p[len("metadata["):].split("]=", 1) for p in query.split("&") if p.startswith("metadata["))
        return [r for r in rows if want.items() <= r.get("metadata", {}).items()]

    def req(self, method, path, *_, **__):
        path, _, query = path.partition("?")
        if method == "GET" and path in self.lists:
            at = int(dict(p.split("=", 1) for p in query.split("&")).get("offset", 0))
            rows = self.matching(self.lists[path], query)
            page = [] if path == self.stuck and at else rows[at:at + 2]
            return 200, {"rows": page, "total": len(rows), "has_more": path == self.stuck or at + 2 < len(rows)}, 1
        rows, row = self.find(path)
        if method == "GET":
            return (200, row, 1) if row else (404, {}, 1)
        self.deleted.append(path)
        if row and row["id"] in self.refuses:
            return 500, {}, 1
        if row:
            rows.remove(row)
        return (200 if row else 404), {}, 1

    def pt(self, _ctx, _cli, *args, stdin=""):
        self.lines.append(args)
        out = self.run(args)
        if self.lost == args[:len(self.lost or ())]:
            if self.cut:
                return 1, "", "read ECONNRESET"
            raise subprocess.TimeoutExpired("pt", 300)
        return out

    def run(self, args):
        if args[:2] == ("credential", "create"):
            if self.taken:   # a login that was there before
                self.lists[LOGINS].append({"id": "bcr_before", "name": args[2], "login_url": "https://example.com/", "has_totp": True})
                self.own = json.dumps(self.lists)
                return 1, "", "(409) a browser credential of that name already exists"
            self.lists[LOGINS].append({"id": "bcr_made", "name": args[2], "login_url": args[args.index("--login-url") + 1] if "--login-url" in args else None, "has_totp": True})
            return 0, json.dumps(self.lists[LOGINS][-1]), ""
        if args[:2] == ("credential", "get"):
            return 0, json.dumps(next(r for r in self.lists[LOGINS] if r["name"] == args[2])), ""
        if args[:2] == ("credential", "list"):
            return 0, json.dumps({"rows": self.lists[LOGINS]}), ""
        if args[:2] in (("credential", "update"), ("credential", "rm")):
            row = self.find(f"{LOGINS}/{args[2]}")[1]
            if not row:
                raise AssertionError(f"a write by something else than the id: {args}")
            if args[1] == "rm":
                self.lists[LOGINS].remove(row)
            row["has_totp"] = False
            return 0, json.dumps(row), ""
        if args[:2] == ("extension", "upload"):
            row = {"id": "bex_made", "name": args[args.index("--name") + 1], "sha256": hashlib.sha256(Path(args[2]).read_bytes()).hexdigest()}
            self.lists[EXTENSIONS] += [row]
            return 0, json.dumps(row), ""
        if "--forse" in args:
            return 1, "", "unknown flag"
        if args[:2] == ("extension", "list"):
            return 0, json.dumps({"rows": self.lists[EXTENSIONS]}), ""
        if args[:2] == ("extension", "get"):
            return 0, json.dumps(self.find(f"{EXTENSIONS}/{args[2]}")[1]), ""
        if args[:2] == ("extension", "rm"):
            self.req("DELETE", f"{EXTENSIONS}/{args[2]}")
            return 0, "{}", ""
        if args[0] == "create":
            if "--extention" in args and self.strict:
                return 1, "", "unknown flag"
            flag = lambda n: args[args.index(n) + 1]  # noqa: E731
            made = {"id": f"brw_made{len(self.lines)}", "name": flag("--name"), "sandbox_id": "sbx_1", "metadata": dict([flag("--metadata").split("=")]) if "--metadata" in args else {},
                    "extensions": [{"id": flag("--extension")}] if self.loads and "--extension" in args else []}
            # Someone else's browser of the same name starts at the same time, and three more after it.
            self.theirs = [{"id": f"brw_own{i}", "name": made["name"], "metadata": {"giga_cli": "another run"}} for i in range(4)]
            self.lists[BROWSERS] = [*self.theirs, made]
            return 0, json.dumps(made), ""
        raise AssertionError(args)


def run(target, check):
    with mock.patch.multiple(c, _cli=lambda: contextlib.nullcontext("cli"), browsers_on=lambda *_, **__: contextlib.nullcontext(), _pt=target.pt):
        check(target)


class Extension(unittest.TestCase):
    def test_a_pass_leaves_what_was_there(self):
        t = Target()
        run(t, c.cli_extension)
        self.assertEqual(json.dumps(t.lists), t.own)

    def test_an_upload_whose_answer_was_lost_is_deleted(self):
        t = Target(lost=("extension", "upload"))
        with self.assertRaises(subprocess.TimeoutExpired):
            run(t, c.cli_extension)
        self.assertEqual((json.dumps(t.lists), t.deleted), (t.own, [f"{EXTENSIONS}/bex_made"]))

    def test_a_list_that_cannot_be_completed_is_a_failure(self):
        t = Target(lost=("extension", "upload"), stuck=EXTENSIONS)
        with self.assertRaisesRegex(Fail, "not cleaned up: .*not complete"):
            run(t, c.cli_extension)
        self.assertEqual(t.deleted, [])

    def test_a_delete_that_is_refused_is_named(self):
        t = Target(lost=("extension", "upload"), refuses=("bex_made",))
        with self.assertRaisesRegex(Fail, "not cleaned up: .*bex_made -> 500"):
            run(t, c.cli_extension)


class Login(unittest.TestCase):
    def test_a_pass_writes_by_id_and_leaves_what_was_there(self):
        t = Target()
        run(t, c.cli_credential)
        self.assertEqual(json.dumps(t.lists), t.own)

    def test_a_login_of_that_name_that_was_there_before_is_not_deleted(self):
        t = Target(taken=True)
        with self.assertRaises(Fail):
            run(t, c.cli_credential)
        self.assertEqual((json.dumps(t.lists), t.deleted), (t.own, []))

    def test_a_login_whose_answer_was_lost_is_deleted(self):
        for cut, fails in ((False, subprocess.TimeoutExpired), (True, Fail)):
            t = Target(lost=("credential", "create"), cut=cut)
            with self.subTest(cut=cut), self.assertRaises(fails):
                run(t, c.cli_credential)
            self.assertEqual((json.dumps(t.lists), t.deleted), (t.own, [f"{LOGINS}/bcr_made"]))


class Create(unittest.TestCase):
    def test_a_pass_deletes_its_own_browser_and_no_other_of_that_name(self):
        t = Target()
        run(t, c.cli_create_extension)
        self.assertEqual((t.lists[BROWSERS], len(t.lists[EXTENSIONS])), (t.theirs, 5))

    def test_no_browser_can_pause_and_outlive_its_limit(self):
        t = Target()
        run(t, c.cli_create_extension)
        lines = [" ".join(a) for a in t.lines if a[0] == "create"]
        self.assertEqual(len(lines), 2)
        for line in lines:
            self.assertIn("--max-duration 10 --on-expire delete --idle-timeout 0", line)

    def test_a_cli_that_drops_the_flag_fails_and_its_browser_is_deleted(self):
        t = Target(strict=False)
        with self.assertRaisesRegex(Fail, "exited 0 and started 1 browser"):
            run(t, c.cli_create_extension)
        self.assertEqual((t.lists[BROWSERS], len(t.lists[EXTENSIONS])), (t.theirs, 5))

    def test_a_browser_without_the_extension_fails_and_is_deleted(self):
        t = Target(loads=False)
        with self.assertRaisesRegex(Fail, "extensions read"):
            run(t, c.cli_create_extension)
        self.assertEqual(t.lists[BROWSERS], t.theirs)

    def test_a_browser_whose_answer_was_lost_is_found_by_its_tag(self):
        t = Target(lost=("create",), strict=False)
        with self.assertRaises(subprocess.TimeoutExpired):
            run(t, c.cli_create_extension)
        self.assertEqual((t.lists[BROWSERS], len(t.lists[EXTENSIONS])), (t.theirs, 5))

    def test_a_list_that_cannot_be_completed_is_a_failure(self):
        t = Target(lost=("create",), strict=False, stuck=BROWSERS)
        with self.assertRaisesRegex(Fail, "not cleaned up: .*not complete"):
            run(t, c.cli_create_extension)
        self.assertEqual([p for p in t.deleted if "own" in p], [])

    def test_a_delete_that_is_refused_is_named_and_the_rest_is_deleted(self):
        t = Target(refuses=("brw_made3",))
        with self.assertRaisesRegex(Fail, "not cleaned up: /v1/browsers/brw_made3 -> 500"):
            run(t, c.cli_create_extension)
        self.assertEqual(len(t.lists[EXTENSIONS]), 5)


if __name__ == "__main__":
    unittest.main()
