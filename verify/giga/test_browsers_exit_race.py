"""Local oracle for checks_browsers_exit_race.browsers.exit_race_switch: it passes against a fake API that
keeps the switch's contract, puts the org's value back as it was, and fails against main before the
change (browserExitRace is not patchable) or against an API that stores a non-boolean. It does not
replace the live checks."""
import json
import os
import tempfile
import unittest

import checks_browsers_exit_race as c
from core import Fail, Skip


class FakeApi:
    """GET /v1/me and the admin org-override PATCH, in memory, for org_1."""

    def __init__(self, *, patchable=True, validates=True, start=None):
        self.patchable, self.validates = patchable, validates
        self.entry = {} if start is None else {"browserExitRace": start}
        self.patches = []

    def handle(self, method, path, body, headers):
        if path == "/v1/me":
            return 200, {"orgId": "org_1"}
        if path == "/internal/admin/org-overrides/org_1" and method == "PATCH":
            if (headers or {}).get("Authorization") != "Bearer op-key":
                return 401, {"error": "unauthorized"}
            self.patches.append(body)
            s = body.get("set") or {}
            if "browserExitRace" in s and not self.patchable:
                return 400, {"error": 'field "browserExitRace" is not patchable'}
            if "browserExitRace" in s and self.validates and not isinstance(s["browserExitRace"], bool):
                return 400, {"error": "browserExitRace must be a boolean"}
            old = dict(self.entry)
            self.entry.update(s)
            for f in body.get("unset") or []:
                self.entry.pop(f, None)
            return 200, {"ok": True, "org_id": "org_1", "old": old, "entry": dict(self.entry)}
        return 404, {"error": "not faked"}


class Ctx:
    def __init__(self, api, key_file):
        self.api = api
        self.t = type("T", (), {"meta": {"admin_key_file": key_file} if key_file else {}})()

    def req(self, method, path, body=None, retry_503=True, headers=None, timeout=60):
        code, b = self.api.handle(method, path, json.loads(json.dumps(body)) if body is not None else None, headers)
        return code, b, {}


class ExitRaceSwitchCheck(unittest.TestCase):
    def setUp(self):
        fd, self.key = tempfile.mkstemp()
        os.write(fd, b"op-key\n")
        os.close(fd)

    def tearDown(self):
        os.unlink(self.key)

    def test_passes_and_unsets_a_field_the_org_did_not_have(self):
        api = FakeApi()
        c.browsers_exit_race_switch(Ctx(api, self.key))
        self.assertEqual(api.patches, [{"set": {"browserExitRace": True}}, {"set": {"browserExitRace": "yes"}}, {"unset": ["browserExitRace"]}])
        self.assertEqual(api.entry, {})

    def test_puts_back_the_org_value_it_found(self):
        api = FakeApi(start=False)
        c.browsers_exit_race_switch(Ctx(api, self.key))
        self.assertEqual(api.patches[-1], {"set": {"browserExitRace": False}})
        self.assertEqual(api.entry, {"browserExitRace": False})

    def test_fails_on_main_where_the_field_is_not_patchable(self):
        api = FakeApi(patchable=False)
        with self.assertRaises(Fail) as e:
            c.browsers_exit_race_switch(Ctx(api, self.key))
        self.assertIn("not patchable", str(e.exception))

    def test_fails_when_a_non_boolean_is_stored_and_still_restores(self):
        api = FakeApi(validates=False)
        with self.assertRaises(Fail) as e:
            c.browsers_exit_race_switch(Ctx(api, self.key))
        self.assertIn("non-boolean", str(e.exception))
        self.assertEqual(api.patches[-1], {"unset": ["browserExitRace"]})
        self.assertEqual(api.entry, {})

    def test_skips_without_an_operator_credential(self):
        with self.assertRaises(Skip):
            c.browsers_exit_race_switch(Ctx(FakeApi(), None))


if __name__ == "__main__":
    unittest.main()
