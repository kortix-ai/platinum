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

EXTENSIONS = "/v1/browsers/extensions"


class Target:
    """An organization with things of its own, two to a page of every list, and a pt that adds to them.
    `lost`: the command whose answer never arrives. `stuck`: a list that says there is more and gives none."""

    def __init__(self, lost=None, stuck=None, refuses=()):
        self.lost, self.stuck, self.refuses = lost, stuck, refuses
        self.lists = {EXTENSIONS: [{"id": f"bex_own{i}", "name": f"own {i}", "sha256": "0"} for i in range(5)]}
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
        return rows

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
            raise subprocess.TimeoutExpired("pt", 300)
        return out

    def run(self, args):
        if args[:2] == ("extension", "upload"):
            row = {"id": "bex_made", "name": args[args.index("--name") + 1], "sha256": hashlib.sha256(Path(args[2]).read_bytes()).hexdigest()}
            self.lists[EXTENSIONS] += [row]
            return 0, json.dumps(row), ""
        if "--forse" in args:
            return 1, "", "unknown flag --forse"
        if args[:2] == ("extension", "list"):
            return 0, json.dumps({"rows": self.lists[EXTENSIONS]}), ""
        if args[:2] == ("extension", "get"):
            return 0, json.dumps(self.find(f"{EXTENSIONS}/{args[2]}")[1]), ""
        if args[:2] == ("extension", "rm"):
            self.req("DELETE", f"{EXTENSIONS}/{args[2]}")
            return 0, "{}", ""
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


if __name__ == "__main__":
    unittest.main()
