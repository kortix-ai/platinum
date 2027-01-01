"""snapshot.warm_org_scope run end to end against a fake control plane and host: the lane's state (no override, the
flag off) passes with no operator key and never Skips; with one, the org opted in alone gets warm creates and its
override is put back; a control plane that refuses the field, an agent that follows only the flag, an agent that
captures every snapshot, and a host that logs a capture for an org without the opt-in each fail."""
import contextlib
import os
import re
import tempfile
import unittest

import checks_snapshot_warm as w
import checks_snapshot_warm_org as m
from core import REGISTRY, Fail

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")


class Plane:
    """A control plane (the flag, one org's override, whether the field is patchable) and one host whose agent is
    `agent`: "org" (this change: follows each command's answer for the snapshot's org), "flag" (an agent that
    predates the fields: the flag alone), "always" (captures and restores every snapshot)."""

    def __init__(self, admin_file=None, flag=False, override=None, patchable=True, agent="org", journal=True,
                 name="lane", api="https://lane.example"):
        self.t = type("T", (), {"meta": {"admin_key_file": admin_file} if admin_file else {}, "name": name, "api": api,
                                "template": "tpl"})()
        self.run_id = "run1"
        self.flag, self.override, self.patchable, self.agent, self.journal = flag, override, patchable, agent, journal
        self.patches, self.sandboxes, self.notes, self.times, self.metrics = [], [], [], {}, {}
        self.file, self.after, self.snaps, self.n, self.log = "", False, {}, 0, []
        self.snap_deleted = []

    def org_on(self):
        return self.override if isinstance(self.override, bool) else self.flag

    def agent_on(self):
        return {"org": self.org_on(), "flag": self.flag, "always": True}[self.agent]

    # ---- the API ----
    def req(self, method, path, body=None, **kw):
        if path == "/v1/auth/me":
            return 200, {"orgId": "org_LANE"}, 5
        if path == "/internal/admin/config.json":
            entry = {} if self.override is None else {m.FIELD: self.override}
            return 200, {"config": [{"key": m.FLAG, "value": self.flag},
                                    {"key": "limits.org_overrides", "value": {"org_LANE": entry}}]}, 5
        if method == "PATCH" and path == "/internal/admin/org-overrides/org_LANE":
            self.patches.append(body)
            if "set" in body:
                if not self.patchable:
                    return 400, {"error": f'field "{m.FIELD}" is not patchable'}, 5
                self.override = body["set"][m.FIELD]
            else:
                self.override = None
            return 200, {"ok": True, "old": {}, "entry": {}}, 5
        if method == "POST" and path == "/v1/sandboxes":
            self.sandboxes.append("sbx_SRC")
            return 201, {"id": "sbx_SRC", "state": "running"}, 300
        if method == "POST" and path == "/v1/sandboxes/sbx_SRC/snapshot":
            snap = f"snap_{len(self.snaps) + 1}"
            captured = self.agent_on()
            self.snaps[snap] = {"file": self.file, "captured": captured}
            if captured:
                self.log.append(f"[perf] snapshot-warm capture sbx_SRC/{snap} TOTAL=2100ms queue=0ms boot=900ms")
            return 200, {"id": snap}, 5
        if method == "GET" and path == "/v1/sandboxes/sbx_SRC/snapshots":
            return 200, [{"id": s} for s in self.snaps], 5
        if method == "POST" and path.startswith("/v1/sandboxes/from-snapshot"):
            self.n += 1
            nid, snap = f"sbx_R{self.n}", body["snapshot_id"]
            warm = self.snaps[snap]["captured"] and self.agent_on()
            self.snaps[snap].setdefault("boots", {})[nid] = f"b-warm-{snap}" if warm else f"b-cold-{self.n}"
            if warm:
                self.log.append(f"[perf] {nid} snapshot-warm restore from sbx_SRC/{snap} TOTAL=131ms waited=0ms")
            return 201, {"id": nid, "state": "running"}, 5
        if method == "DELETE" and path.startswith("/v1/sandboxes/snapshots/"):
            self.snap_deleted.append(path.rsplit("/", 1)[1])
            return 200, {}, 5
        return 404, {}, 5

    def exec(self, sid, cmd, **kw):
        mk = re.match(r"echo (\S+) > /root/warm-check.txt", cmd)
        if mk:
            self.file = mk.group(1)
            if f"rm -f {w.AFTER}" in cmd:
                self.after = False
            return "", 0, 5.0
        ma = re.match(r"echo (after-\S+) >> /root/warm-check.txt", cmd)
        if ma:
            self.file += " " + ma.group(1)
            self.after = True
            return "", 0, 5.0
        if cmd != w.PROBE:
            return "started\n", 0, 5.0
        if sid == "sbx_SRC":
            return f"file={self.file}\nafter=no\nboot=b-src\nmid=mid-src\nproc=alive\nwrite=ok\n", 0, 5.0
        for snap, s in self.snaps.items():
            if sid in s.get("boots", {}):
                return (f"file={s['file']}\nafter=no\nboot={s['boots'][sid]}\nmid=mid-{sid}\nproc=gone\nwrite=ok\n",
                        0, 5.0)
        raise AssertionError(f"probe of an unknown sandbox {sid}")

    def host_journal(self, ctx, sid, since, pattern):
        if not self.journal:
            return None
        return "\n".join(ln for ln in self.log if pattern in ln)

    # ---- the context ----
    def reserve(self, n=1):
        pass

    def adopt(self, sid):
        self.sandboxes.append(sid)

    def wait_state(self, sid, states, timeout=300):
        pass

    def metric(self, name, v):
        self.metrics[name] = v

    def time(self, name, v):
        self.times.setdefault(name, []).append(v)

    def note(self, msg):
        self.notes.append(msg)

    def delete(self, sid):
        if sid in self.sandboxes:
            self.sandboxes.remove(sid)
        return 200

    def cleanup_phase(self):
        return contextlib.nullcontext()


class EndToEnd(unittest.TestCase):
    def setUp(self):
        fd, self.key = tempfile.mkstemp(prefix="giga-warm-org-")
        os.write(fd, b"k")
        os.close(fd)
        self.addCleanup(os.remove, self.key)
        for mod, name in ((m, "request_pause"), (w, "request_pause"), (w, "_host_journal")):
            self.addCleanup(setattr, mod, name, getattr(mod, name))
        self.addCleanup(setattr, w.g, "until", w.g.until)
        # A clock that a pause moves on: QUIET_S passes in no real time.
        now = [1000.0]
        self.addCleanup(setattr, m, "clock", m.clock)
        self.addCleanup(setattr, w, "clock", w.clock)

        def pause(ctx, secs):
            now[0] += secs
        m.clock = w.clock = lambda: now[0]
        m.request_pause = pause
        w.request_pause = pause
        w.g.until = lambda fn, *a, **kw: fn()
        self.plane = None
        w._host_journal = lambda ctx, sid, since, pattern: self.plane.host_journal(ctx, sid, since, pattern)

    def run_check(self, **kw):
        self.plane = Plane(**kw)
        return self.plane, m.snapshot_warm_org_scope(self.plane)

    def test_the_lane_state_without_an_operator_key_is_judged_and_never_skipped(self):
        p, out = self.run_check()
        self.assertEqual(out, {"as_is": {"warm": False, "restores": m.RESTORES, "boots": m.RESTORES}})
        self.assertEqual(p.patches, [])
        self.assertEqual(p.sandboxes, [])
        self.assertEqual(len(p.times["from_snapshot_cold_ms"]), m.RESTORES)
        self.assertTrue(any("no operator key" in n for n in p.notes))

    def test_an_org_opted_in_alone_gets_warm_creates_and_its_override_is_put_back(self):
        p, out = self.run_check(admin_file=self.key)
        self.assertEqual(out["as_is"]["warm"], False)
        self.assertEqual(out["override_on"], {"warm": True, "restores": m.RESTORES, "boots": 1})
        self.assertEqual(p.patches, [{"set": {m.FIELD: True}}, {"unset": [m.FIELD]}])
        self.assertIsNone(p.override)
        self.assertFalse(p.flag)
        self.assertEqual(p.sandboxes, [])
        self.assertEqual(sorted(p.snap_deleted), ["snap_1", "snap_2"])

    def test_the_flag_on_and_the_org_opted_out_gets_neither(self):
        p, out = self.run_check(admin_file=self.key, flag=True)
        self.assertEqual(out["as_is"]["warm"], True)
        self.assertEqual(out["override_off"]["warm"], False)
        self.assertEqual(p.patches, [{"set": {m.FIELD: False}}, {"unset": [m.FIELD]}])

    def test_an_override_the_org_had_off_the_lane_is_put_back_as_it_was(self):
        p, out = self.run_check(admin_file=self.key, override=False, name="dev", api="https://api-dev.platinum.dev")
        self.assertEqual(out["override_on"]["warm"], True)
        self.assertEqual(p.patches[-1], {"set": {m.FIELD: False}})
        self.assertIs(p.override, False)

    def test_a_leftover_override_on_the_lane_is_removed_first(self):
        p, out = self.run_check(admin_file=self.key, override=True)
        self.assertEqual(p.patches[0], {"unset": [m.FIELD]})
        self.assertEqual(out["as_is"]["warm"], False)
        self.assertEqual(out["override_on"]["warm"], True)
        self.assertIsNone(p.override)
        self.assertTrue(any("cut-short run" in n for n in p.notes))

    def test_production_is_judged_as_it_is_only(self):
        p, out = self.run_check(admin_file=self.key, name="prod-us", api="https://api.platinum.dev")
        self.assertEqual(list(out), ["as_is"])
        self.assertEqual(p.patches, [])

    def test_without_the_change(self):
        cases = {
            # A control plane that predates the override: the field is not patchable.
            "not patchable": dict(admin_file=self.key, patchable=False),
            # A control plane that takes it but an agent that follows the flag alone: the opted-in org is never captured.
            "no capture logged": dict(admin_file=self.key, agent="flag"),
            # The same, without host access: its creates boot separately.
            "booted separately": dict(admin_file=self.key, agent="flag", journal=False),
            # An agent that captures every snapshot: the org without the opt-in is built warm.
            "considered a warm capture": dict(agent="always"),
            # The same, without host access: its creates share the image's boot id.
            "share a boot id": dict(agent="always", journal=False),
        }
        for want, kw in cases.items():
            with self.subTest(want=want):
                with self.assertRaises(Fail) as e:
                    self.run_check(**kw)
                self.assertIn(want, str(e.exception))
                self.assertIsNone(self.plane.override, "the override was left changed")
                self.assertEqual(self.plane.sandboxes, [])


class Verdicts(unittest.TestCase):
    def test_expected_warm_is_the_override_else_the_flag(self):
        self.assertEqual([m.expected_warm(f, o) for f, o in ((False, None), (True, None), (False, True), (True, False))],
                         [False, True, True, False])

    def test_cold_verdict(self):
        def r(boot, file="m", write="ok"):
            return {"file": file, "after": "no", "boot": boot, "mid": boot, "proc": "gone", "write": write}
        self.assertIsNone(m.cold_verdict("b-src", "m", [r("b1"), r("b2")]))
        self.assertIn("share a boot id", m.cold_verdict("b-src", "m", [r("b1"), r("b1")]))
        self.assertIn("source's boot id", m.cold_verdict("b-src", "m", [r("b-src"), r("b2")]))
        self.assertIn("the snapshot held", m.cold_verdict("b-src", "m", [r("b1", file="m after-m"), r("b2")]))
        self.assertIn("took no write", m.cold_verdict("b-src", "m", [r("b1", write=""), r("b2")]))

    def test_warm_lines_are_the_snapshots_own(self):
        log = ("[perf] snapshot-warm capture sbx_A/snap_1 TOTAL=1ms\n[snapshot-warm] sbx_A/snap_2: not captured\n"
               "[host-agent] snapshot sbx_A/snap_1 done")
        self.assertEqual(m.warm_lines(log, "sbx_A", "snap_1"), ["[perf] snapshot-warm capture sbx_A/snap_1 TOTAL=1ms"])


class Sources(unittest.TestCase):
    def test_registered_serial_heavy(self):
        c = REGISTRY["snapshot.warm_org_scope"]
        self.assertTrue(c.serial)
        self.assertEqual(c.cost, "heavy")

    def test_the_field_and_lines_are_the_platforms(self):
        with open(os.path.join(ROOT, "apps", "api", "src", "config.ts")) as f:
            src = f.read()
        self.assertIn(f"ORG_OVERRIDE_PATCH_FIELDS.add('{m.FIELD}');", src)
        self.assertIn(f"ORG_BOOL_FIELDS.add('{m.FIELD}');", src)
        with open(os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "snapshot_warm.go")) as f:
            go = f.read()
        # Every line the agent logs about a snapshot's capture carries "snapshot-warm" and <sbx>/<snap>.
        self.assertIn('"[perf] snapshot-warm capture %s/%s TOTAL=%dms %s"', go)
        self.assertIn('"[snapshot-warm] %s/%s: not captured', go)


if __name__ == "__main__":
    unittest.main()
