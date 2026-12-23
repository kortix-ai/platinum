"""auth.cli_org_rename leaves no organization renamed: the tests of test_org_rename.py, with a pt that reads its line as
the real one does."""
from contextlib import nullcontext
import json
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import checks_cli_org as c
import test_org_rename as t


def _pt(api):
    def pt(ctx, _cli, *args, key=None):
        done = lambda code, out="", err="": SimpleNamespace(returncode=code, stdout=out, stderr=err)
        h = {"Authorization": f"Bearer {key or ctx.t.key}"}
        if args[0] == "current":
            org = api.req(ctx, "GET", "/v1/auth/me", headers=h)[1]["activeOrg"]
            return done(0, json.dumps(org))
        words = list(args[1:])
        if words[0] == "--":
            words = words[1:]
        elif any(w.startswith("-") for w in words):
            return done(1, err="unknown flag")
        code, r, _ = api.req(ctx, "PATCH", "", {"name": words[0]}, headers=h)
        return done(0, err=f'renamed "{r["previous_name"]}" to "{r["name"]}" ({r["id"]})') if code == 200 else done(1, err=str(r))
    return pt


class CliOrgRename(t.OrgRename):
    CHECK = "auth.cli_org_rename"

    def setUp(self):
        real = t.run
        def run(api, *a, **kw):
            with patch.object(c, "_pt", _pt(api)), patch.object(c, "_cli", lambda: nullcontext(None)):
                return real(api, *a, **kw)
        p = patch.object(t, "run", run)
        p.start()
        self.addCleanup(p.stop)

    def test_a_name_that_starts_with_a_dash_is_put_back(self):
        api = t.Api("-Acme")
        self.assertEqual(t.run(api, self.CHECK)["status"], "pass")
        self.assertEqual(api.names["key-a"], "-Acme")


if __name__ == "__main__":
    unittest.main()
