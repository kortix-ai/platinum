"""capacity.org_ram_overcommit against a loopback control plane that places like the scheduler: a host has room
while ram_allocated_mb + ram_mb <= ram_total_mb x 1.3 x F, F the org's ramOvercommit (1 when unset), and one
org may hold at most its pool, capped by limits.org_max_fleet_share_pct of the region (never under one host),
as orgPool.ts does. Proves the check's flow (ballast, the refusal while unset, the placement with the
setting) and that it deletes every sandbox and puts the org's fields and the share key back, pass or fail.
Real loopback HTTP, no network, no sleeping."""
import http.server
import json
import math
import os
import tempfile
import threading
import unittest

import checks_capacity_overcommit as mod
import core
from core import REGISTRY, Target

RATIO = 1.3


class _CP:
    """The fake control plane's state."""

    def __init__(self, hosts_mb, honours_factor=True, old_entry=None, share=None, share_writable=True, others=None):
        # others: {host index: MB} held by other checks' sandboxes (not the run org's), given back by free_others().
        self.hosts = [{"id": f"h{i}", "total": t, "alloc": (others or {}).get(i, 0)} for i, t in enumerate(hosts_mb)]
        self.placed = []                # (ram_mb, the factor it was judged by, its host's plain room before it)
        self.entry = dict(old_entry or {"tier": "enterprise"})
        self.honours_factor = honours_factor
        self.share = share              # limits.org_max_fleet_share_pct stored in the DB; None = the default 40
        self.share_writable = share_writable
        self.boxes = {}
        self.seq = 0
        self.lock = threading.Lock()
        self.log = []

    def factor(self):
        f = self.entry.get("ramOvercommit")
        return f if self.honours_factor and isinstance(f, (int, float)) and 1 <= f <= 2 else 1

    def room(self, h, f=1):
        return h["total"] * RATIO * f - h["alloc"]

    def free_others(self, i, mb):
        """Another check's sandboxes on host i deleted: their RAM comes back."""
        self.hosts[i]["alloc"] -= mb

    def org_cap(self):
        """orgPool.ts effectiveOrgPool for RAM: min(configured, share ceiling), the ceiling never under one host."""
        supply = sum(h["total"] * RATIO for h in self.hosts)
        biggest = max(h["total"] * RATIO for h in self.hosts)
        pct = self.share if self.share is not None else 40
        ceiling = max(supply * pct / 100, biggest)
        configured = self.entry.get("maxTotalRamMb", 1_048_576)
        return configured if ceiling >= supply else min(configured, ceiling)


class _Handler(http.server.BaseHTTPRequestHandler):
    cp: _CP = None

    def _answer(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(n) or b"{}") if n else {}
        path = self.path.split("?")[0]
        cp = _Handler.cp
        with cp.lock:
            cp.log.append(f"{self.command} {path}")
            code, out = self._route(cp, path, body)
        raw = json.dumps(out).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _route(self, cp, path, body):
        if path == "/v1/me":
            return 200, {"orgId": "org_giga", "userId": "u_giga"}
        if path == "/internal/admin/config.json":
            return 200, {"config": [
                {"key": "limits.org_overrides", "value": {"org_other": {"tier": "t1"}, "org_giga": dict(cp.entry)}, "source": "db"},
                {"key": "limits.org_max_fleet_share_pct", "value": cp.share if cp.share is not None else 40,
                 "source": "db" if cp.share is not None else "default"}]}
        if path == "/internal/admin/config/limits.org_max_fleet_share_pct":
            if not cp.share_writable:
                return 400, {"error": "not an operator key"}
            if self.command == "PUT":
                cp.share = body["value"]
            elif self.command == "DELETE":
                cp.share = None
            return 200, {"ok": True}
        if path == "/v1/capacity":
            return 200, {"ramMb": {"maxOneHost": math.floor(max(cp.room(h) for h in cp.hosts)), "total": 0, "free": 0}}
        if path == "/internal/admin/org-overrides/org_giga" and self.command == "PATCH":
            if self.headers.get("Authorization") != "Bearer op-token":
                return 401, {"error": "unauthorized"}
            old = dict(cp.entry)
            for k, v in (body.get("set") or {}).items():
                if k == "ramOvercommit" and not (isinstance(v, (int, float)) and 1 <= v <= 2):
                    return 400, {"error": "set.ramOvercommit must be a number from 1 to 2"}
                cp.entry[k] = v
            for k in body.get("unset") or []:
                cp.entry.pop(k, None)
            return 200, {"ok": True, "org_id": "org_giga", "old": old, "entry": dict(cp.entry)}
        if path == "/v1/sandboxes" and self.command == "POST":
            ram = body["ram_mb"]
            if ram > 32768:   # api/sandboxes.ts overRamSchemaMax: a plain create (no root_volume) stops at 32 GiB
                return 400, {"error": f"ram_mb={ram} is past the largest memory this sandbox can have (32768 MB)",
                             "code": "spec_over_tier_cap", "field": "ram_mb", "requested": ram, "cap": 32768}
            if ram > cp.entry.get("maxRamMb", 32768):
                return 400, {"error": "ram_mb over the plan limit", "code": "bad_request"}
            held = sum(b["ram_mb"] for b in cp.boxes.values())
            if held + ram > cp.org_cap():
                return 429, {"error": "organization pool exceeded", "code": "pool_exceeded", "resource": "ram_mb"}
            fits = [h for h in cp.hosts if cp.room(h, cp.factor()) >= ram]
            if not fits:
                return 503, {"error": "no capacity: no host has enough free memory (RAM) for this sandbox",
                             "code": "capacity", "resource": "ram"}
            h = max(fits, key=lambda x: cp.room(x))
            cp.placed.append((ram, cp.factor(), cp.room(h)))
            h["alloc"] += ram
            cp.seq += 1
            sid = f"sbx_{cp.seq}"
            cp.boxes[sid] = {"id": sid, "state": "running", "ram_mb": ram, "host": h["id"]}
            return 201, {"id": sid, "state": "running", "ram_mb": ram}
        if path.startswith("/v1/sandboxes/"):
            sid = path.rsplit("/", 1)[1]
            box = cp.boxes.get(sid)
            if not box:
                return 404, {"error": "not found"}
            if self.command == "DELETE":
                del cp.boxes[sid]
                next(h for h in cp.hosts if h["id"] == box["host"])["alloc"] -= box["ram_mb"]
                return 200, {"ok": True}
            return 200, {k: box[k] for k in ("id", "state", "ram_mb")}
        return 404, {"error": "no such route"}

    do_GET = do_POST = do_PATCH = do_PUT = do_DELETE = _answer

    def log_message(self, *a):
        pass


class OrgRamOvercommitCheck(unittest.TestCase):
    def setUp(self):
        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)
        pause = mod.request_pause
        mod.request_pause = lambda ctx, s, **kw: None   # no real sleeping in a unit test
        self.addCleanup(lambda: setattr(mod, "request_pause", pause))
        self.tok = tempfile.NamedTemporaryFile("w", suffix=".token", delete=False)
        self.tok.write("op-token\n")
        self.tok.close()
        self.addCleanup(os.unlink, self.tok.name)

    def run_on(self, cp, admin=True):
        _Handler.cp = cp
        meta = {"min_shape": [4, 8192, 20]}
        if admin:
            meta["admin_key_file"] = self.tok.name
        t = Target(name="lane", api=f"http://127.0.0.1:{self.srv.server_address[1]}", key="not-a-credential",
                   shape=(4, 8192, 20), budget_sandboxes=400, meta=meta)
        return core.run_check(REGISTRY["capacity.org_ram_overcommit"], t, "run")

    def test_registered_heavy_serial_correctness(self):
        c = REGISTRY["capacity.org_ram_overcommit"]
        self.assertEqual((c.kind, c.cost, c.serial, c.needs), ("correctness", "heavy", True, ("fleet",)))

    def test_lane_sized_hosts_ballast_then_refused_unset_then_placed_with_the_setting(self):
        cp = _CP([386_048, 386_048], old_entry={"tier": "enterprise", "maxRamMb": 32768})
        r = self.run_on(cp)
        self.assertEqual(r["status"], "pass", r["detail"])
        # 2 x 377 GiB at 1.3: 490 GiB of room each, brought under 64 GiB by 64 GiB ballast.
        self.assertGreaterEqual(r["metrics"]["ballast_sandboxes"], 14)
        self.assertEqual(r["metrics"]["unset_answer"], 503)
        self.assertEqual(r["metrics"]["overcommit_answer"], 201)
        self.assertEqual(r["metrics"]["overcommit_sandbox_ram_mb"], r["metrics"]["ask_mb"])
        # Everything given back: no box, no allocation, the org's own fields as they were.
        self.assertEqual(cp.boxes, {})
        self.assertEqual([h["alloc"] for h in cp.hosts], [0, 0])
        self.assertEqual(cp.entry, {"tier": "enterprise", "maxRamMb": 32768})
        self.assertIsNone(cp.share)   # the share key back at its default (reset, not written)

    def test_a_stored_share_is_put_back_as_it_was(self):
        cp = _CP([386_048, 386_048], share=55)
        r = self.run_on(cp)
        self.assertEqual(r["status"], "pass", r["detail"])
        self.assertEqual(cp.share, 55)

    def test_without_lifting_the_share_one_org_cannot_hold_the_ballast(self):
        # The fake's own ceiling: at 40 % (or 55 %) of two 490 GiB hosts one org holds one host, under the
        # ~850 GiB of ballast. A control plane refusing the share write leaves the check failing, cleaned up.
        cp = _CP([386_048, 386_048], share_writable=False)
        r = self.run_on(cp)
        self.assertEqual(r["status"], "fail")
        self.assertIn("org_max_fleet_share_pct", r["detail"])
        self.assertEqual(cp.boxes, {})
        self.assertEqual(cp.entry, {"tier": "enterprise"})
        self.assertLess(cp.org_cap(), 2 * 386_048 * RATIO - 2 * 65_536)

    def test_small_hosts_need_no_ballast(self):
        # Sellable room (total x RATIO) a step under the 32 GiB plain-create cap: nothing to bring down.
        cp = _CP([int((32_768 - 2 * 1024) / RATIO)])
        r = self.run_on(cp)
        self.assertEqual(r["status"], "pass", r["detail"])
        self.assertEqual(r["metrics"]["ballast_sandboxes"], 0)
        self.assertEqual(cp.entry, {"tier": "enterprise"})

    def test_a_control_plane_that_ignores_the_setting_fails_and_still_cleans_up(self):
        cp = _CP([386_048, 386_048], honours_factor=False, old_entry={"tier": "enterprise", "ramOvercommit": 1.5})
        r = self.run_on(cp)
        self.assertEqual(r["status"], "fail")
        self.assertIn("ramOvercommit 2: a ", r["detail"])
        self.assertIn("-> 503", r["detail"])
        self.assertEqual(cp.boxes, {})
        self.assertEqual(cp.entry, {"tier": "enterprise", "ramOvercommit": 1.5})

    def _free_during_settles(self, cp, host, chunks):
        """While ramOvercommit is set, each settle gives back the next chunk of another check's RAM on `host`."""
        chunks = list(chunks)

        def pause(ctx, s, **kw):
            if s == mod.SETTLE_S and cp.entry.get("ramOvercommit") == mod.FACTOR and chunks:
                with cp.lock:
                    cp.free_others(host, chunks.pop(0))
        mod.request_pause = pause
        return chunks

    def test_room_another_check_gives_back_while_the_setting_settles_is_ballasted_again(self):
        # Release gate b755233ee (2026-12-07): the roomiest host's room grew to 35172 MB during the settle and
        # the check failed. Here 120 GB of another check's sandboxes on h1 go while the setting settles.
        cp = _CP([386_048, 386_048], others={1: 120_000})
        left = self._free_during_settles(cp, 1, [120_000])
        r = self.run_on(cp)
        self.assertEqual(r["status"], "pass", r["detail"])
        self.assertEqual(left, [])                       # the room did grow under the settle
        self.assertEqual(r["metrics"]["reballast_rounds"], 1)
        self.assertEqual(r["metrics"]["overcommit_answer"], 201)
        self.assertTrue(any("grew to" in n and "ballast again" in n for n in r["notes"]), r["notes"])
        # Every ballast was placed with the setting unset; the one create judged by the factor is past the
        # plain room of the host it landed on, and is the create the check asked for.
        by_factor = [p for p in cp.placed if p[1] != 1]
        self.assertEqual(len(by_factor), 1, cp.placed)
        ram, _, plain_room = by_factor[0]
        self.assertGreater(ram, plain_room)
        self.assertEqual(ram, r["metrics"]["ask_mb"])
        self.assertEqual(cp.boxes, {})
        self.assertEqual([h["alloc"] for h in cp.hosts], [0, 0])
        self.assertEqual(cp.entry, {"tier": "enterprise"})
        self.assertIsNone(cp.share)

    def test_a_control_plane_that_ignores_the_setting_still_fails_after_ballasting_again(self):
        # The same growth, but the factor does nothing: the create past the room, made after the re-ballast,
        # is refused 503 capacity and the check fails on that, not on the growth.
        cp = _CP([386_048, 386_048], honours_factor=False, others={1: 120_000})
        self._free_during_settles(cp, 1, [120_000])
        r = self.run_on(cp)
        self.assertEqual(r["status"], "fail")
        self.assertIn("ramOvercommit 2: a ", r["detail"])
        self.assertIn("-> 503", r["detail"])
        self.assertNotIn("grew to", r["detail"])
        self.assertEqual(cp.boxes, {})
        self.assertEqual(cp.entry, {"tier": "enterprise"})

    def test_room_that_keeps_growing_fails_after_the_bounded_rounds(self):
        # Every settle gives back another 40 GB: the check stops after REBALLAST_ROUNDS and says why.
        cp = _CP([386_048, 386_048], others={1: 40_000 * (mod.REBALLAST_ROUNDS + 2)})
        self._free_during_settles(cp, 1, [40_000] * (mod.REBALLAST_ROUNDS + 2))
        r = self.run_on(cp)
        self.assertEqual(r["status"], "fail")
        self.assertIn(f"after {mod.REBALLAST_ROUNDS} rounds", r["detail"])
        self.assertTrue(all(p[1] == 1 for p in cp.placed), cp.placed)   # no ballast ever judged by the factor
        self.assertEqual(cp.boxes, {})
        self.assertEqual(cp.entry, {"tier": "enterprise"})

    def test_a_fleet_too_big_to_fill_fails_with_why(self):
        cp = _CP([2_000_000] * 2)
        r = self.run_on(cp)
        self.assertEqual(r["status"], "fail")
        self.assertIn("ballast sandboxes", r["detail"])
        self.assertEqual(cp.boxes, {})
        self.assertEqual(cp.entry, {"tier": "enterprise"})

    def test_no_operator_key_skips_before_any_request(self):
        cp = _CP([32_768])
        r = self.run_on(cp, admin=False)
        self.assertEqual(r["status"], "skip")
        self.assertEqual(cp.log, [])


if __name__ == "__main__":
    unittest.main()
