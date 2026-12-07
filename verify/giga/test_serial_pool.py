"""giga.py --serial-pool: which serial checks may share a pool or run in chains side by side, and how the pool and
the chains run them (local, no target)."""
import inspect
import io
import re
import sys
import threading
import time
import unittest
from contextlib import contextmanager, redirect_stdout
from types import SimpleNamespace
from unittest.mock import patch

import giga
from core import REGISTRY, Skip

giga.load_checks()

# Global switches other than flags.browsers_enabled: a check that turns one changes every browser on the target.
OTHER_FLAGS = re.compile(r"DISPLAY_FLAG|TARGETING_FLAG|FORK_FLAG|flags\.(?!browsers_enabled)[a-z_]+|residential\.[a-z_]+")
# A config key named in a check module ("flags.x", "browsers.warm_pool_size"): a check id is not one.
CONFIG_KEY = re.compile(r"""["']((?:flags|limits|browsers|residential|captcha|billing|scheduler|exec|vol|volumes)\.[a-z_.]+)["']""")
# Config keys a browsers-chain module may name, each read and found to change browsers only (giga.py SERIAL_CHAINS).
# A key not here keeps its check out of the chain until someone reads what it changes.
BROWSER_ONLY_KEYS = frozenset({
    "flags.browsers_enabled",          # the /v1/browsers namespace and the hosts' browser warm image
    "flags.fork_stop_keeps_memory",    # keepForkMemory, sent only WHEN the stopped sandbox is a browser
    "flags.browser_display_stream",    # a headful browser's display stream
    "residential.targeting_enabled",   # a managed proxy's targeting
    "browsers.warm_pool_size", "browsers.warm_pool_buckets", "browsers.default_platform",
})
# The storage chain's only switch, read only by POST /v1/sandboxes/:id/fork {"memory": true}.
STORAGE_KEYS = frozenset({"flags.memory_clone"})
# The org's per-sandbox caps and placement: every create of the org reads them, whatever chain it is in.
ORG_CAPS = re.compile(r"\bmaxCpu\b|\bmaxRamMb\b|\bramOvercommit\b|\bmaxTotal")
# The serial tail of gate b0f9aff20 (2026-12-07 06:27, 1123 s one at a time) in its order, and where each goes now.
GATE_TAIL = [
    ("browsers.resume_twice", "browsers"), ("browsers.pause_keeps_tabs", "browsers"), ("browsers.memory_pressure", None),
    ("browsers.proxy_targeting", "browsers"), ("browsers.action_speed", "browsers"), ("browsers.proxy_saver", "browsers"),
    ("browsers.block_ads", "browsers"), ("browsers.captcha_challenge_click", "browsers"),
    ("browsers.captcha_wait_ends_on_checkbox", None), ("browsers.captcha_widget_click", "browsers"),
    ("browsers.captcha_turnstile_render", "browsers"), ("browsers.cost_guardrails", "browsers"),
    ("browsers.humanoid_day", None), ("browsers.live_display", "browsers"), ("browsers.exit_race", "browsers"),
    ("browsers.instant_release", None), ("browsers.restart_on_request", None), ("mcp.browser_tools", "browsers"),
    ("mcp.browser_captcha", "browsers"), ("browsers.vcpu4", None), ("browsers.warm_pool", "browsers"),
    ("capacity.org_ram_overcommit", None), ("compat.agent_browser", None), ("compat.browserbase_steel_sdk", None),
    ("compat.kernel_browseruse_hyperbrowser_anchor_sdk", None), ("compat.own_clients_core_flow", None),
    ("sandbox.delete_claim_tail_burst", None), ("sandbox.delete_plan_tail_burst", None),
    ("sandbox.delete_terminal_tail_burst", None), ("volume.drive_to_shared.live", "storage"),
    ("startkind.resume.local_under_host_load", None), ("snapshot.memory_clone_processes_survive", "storage"),
    ("snapshot.memory_fork_running_source", "storage"), ("volume.shared.cross_host_visibility", "storage"),
    ("volume.shared.concurrent_files_tree_hash", "storage"), ("volume.shared.same_file_race", "storage"),
    ("volume.shared.persists_stop_start", "storage"), ("volume.shared.private_cap_ignores_shared", "storage"),
    ("volume.shared.xattrs_listing_and_cross_host_rm", "storage"), ("volume.shared.small_fsyncs_read_back", "storage"),
    ("volume.shared.sqlite_two_hosts", "storage"), ("template.stateful_burst_restore", None),
    ("workers.lifecycle_under_load", None), ("workers.cell_serves_activated_version", None),
]


def module_src(cid):
    return inspect.getsource(sys.modules[REGISTRY[cid].fn.__module__])


def reach_src(fn):
    """A check's source and that of every function of its module it calls: a switch behind a helper
    (memory_clone_on: flags.memory_clone) is in the helper, not in the check."""
    mod, src = sys.modules[fn.__module__], inspect.getsource(fn)
    out = [src]
    for name in sorted(set(re.findall(r"\b([A-Za-z_]\w*)\(", src))):
        f = getattr(mod, name, None)
        if inspect.isfunction(f) and f is not fn:
            out.append(inspect.getsource(f))
    return "\n".join(out)


def config_keys(src):
    return {k for k in CONFIG_KEY.findall(src) if k not in REGISTRY}


class Allowlist(unittest.TestCase):
    def test_every_listed_check_is_a_registered_serial_browser_check(self):
        for cid in giga.SERIAL_POOL_SAFE:
            c = REGISTRY.get(cid)
            self.assertIsNotNone(c, f"{cid} is listed in SERIAL_POOL_SAFE but no check has that id (renamed?)")
            self.assertTrue(c.serial and c.cost != "destructive" and c.category == "browsers", cid)

    def test_no_listed_check_turns_another_global_flag_or_counts_the_org(self):
        import inspect
        for cid in sorted(giga.SERIAL_POOL_SAFE):
            src = reach_src(REGISTRY[cid].fn)
            self.assertIsNone(OTHER_FLAGS.search(src), f"{cid} turns another global flag: it must stay serial")
            self.assertNotIn("X-Total-Running", src, cid)
        for cid in ("browsers.cost_contract", "browsers.cost_guardrails", "browsers.memory_pressure",
                    "browsers.pause_keeps_tabs", "browsers.resume_twice", "browsers.live_display"):
            self.assertNotIn(cid, giga.SERIAL_POOL_SAFE)

    def test_no_switch_check_is_listed(self):
        # A *_switch check flips an org-wide switch (an org override or a global config key) and reads it back: every
        # neighbour's browser would see it.
        self.assertEqual(sorted(c for c in giga.SERIAL_POOL_SAFE if c.endswith("_switch")), [])

    def test_a_check_that_switches_a_flag_through_a_helper_is_caught(self):
        # The check's own source names no flag (`with memory_clone_on(ctx):`); its helper does, and the guard reads it.
        fn = REGISTRY["snapshot.memory_clone_processes_survive"].fn
        self.assertIsNone(OTHER_FLAGS.search(inspect.getsource(fn)))
        self.assertIsNotNone(OTHER_FLAGS.search(reach_src(fn)))
        for cid in ("browsers.pause_keeps_tabs", "browsers.live_display", "browsers.resume_twice"):
            self.assertIsNotNone(OTHER_FLAGS.search(reach_src(REGISTRY[cid].fn)), cid)


class ChainLists(unittest.TestCase):
    """SERIAL_CHAINS: what may run beside what. The guard reads the check modules, as a reviewer would."""

    def test_every_chained_check_is_a_registered_serial_check_in_one_chain_and_no_pool(self):
        self.assertEqual(sum(len(ids) for ids in giga.SERIAL_CHAINS.values()), len(giga.SERIAL_CHAIN_OF),
                         "a check is listed in two chains")
        for cid, chain in giga.SERIAL_CHAIN_OF.items():
            c = REGISTRY.get(cid)
            self.assertIsNotNone(c, f"{cid} is listed in SERIAL_CHAINS[{chain}] but no check has that id (renamed?)")
            self.assertTrue(c.serial and c.cost != "destructive" and c.kind == "correctness", cid)
            self.assertNotIn(cid, giga.SERIAL_POOL_SAFE, f"{cid}: a pooled check runs in the pool, not a chain")

    def test_the_browsers_chain_is_browser_checks_and_the_storage_chain_touches_no_browser(self):
        for cid in giga.SERIAL_CHAINS["browsers"]:
            self.assertEqual(REGISTRY[cid].category, "browsers", cid)
        for cid in giga.SERIAL_CHAINS["storage"]:
            src = module_src(cid)
            self.assertNotEqual(REGISTRY[cid].category, "browsers", cid)
            for mark in ("/v1/browsers", "browsers_on", "checks_browsers", "org-overrides", "org_overrides"):
                self.assertNotIn(mark, src, f"{cid}'s module names {mark}: it would touch a browser or the org's switches")

    def test_no_global_switch_is_shared_between_chains_or_with_the_org(self):
        # The extended global-flag guard: what a chain's modules switch is browser-only (browsers) or the memory-fork
        # flag (storage), never the same key in two chains, and never the org's per-sandbox caps every create reads.
        keys = {name: set() for name in giga.SERIAL_CHAINS}
        for cid, chain in giga.SERIAL_CHAIN_OF.items():
            src = module_src(cid)
            keys[chain] |= config_keys(src)
            self.assertIsNone(ORG_CAPS.search(src), f"{cid}'s module sets the org's per-sandbox caps: it must run alone")
        self.assertLessEqual(keys["browsers"], BROWSER_ONLY_KEYS,
                             f"a browsers-chain module names {sorted(keys['browsers'] - BROWSER_ONLY_KEYS)}: read what it "
                             "changes; only a browser-only key may sit beside the storage chain")
        self.assertLessEqual(keys["storage"], STORAGE_KEYS, f"the storage chain names {sorted(keys['storage'] - STORAGE_KEYS)}")
        names = sorted(keys)
        for i, a in enumerate(names):
            for b in names[i + 1:]:
                self.assertEqual(keys[a] & keys[b], set(), f"chains {a} and {b} both name {sorted(keys[a] & keys[b])}")
        # The global-flag guard of the pool covers the chains' flags too: no pooled check switches one.
        for cid in giga.SERIAL_POOL_SAFE:
            fn_src = inspect.getsource(REGISTRY[cid].fn)
            for k in keys["storage"] | (keys["browsers"] - {"flags.browsers_enabled"}):
                self.assertNotIn(k, fn_src, f"pooled {cid} names {k}, a chain's switch")

    def test_what_loads_hosts_times_itself_or_spends_org_limits_is_in_no_chain(self):
        # The rule (2026-12-07): deliberate host load or a time a neighbour skews keeps a check alone, and so does the
        # org write limiter, placement on one host's image and the org's per-sandbox caps.
        alone = {"browsers.memory_pressure", "browsers.instant_release", "browsers.restart_on_request",
                 "browsers.captcha_wait_ends_on_checkbox", "browsers.humanoid_day", "browsers.vcpu4",
                 "capacity.org_ram_overcommit", "startkind.resume.local_under_host_load", "template.stateful_burst_restore",
                 "sandbox.delete_claim_tail_burst", "sandbox.delete_plan_tail_burst", "sandbox.delete_terminal_tail_burst",
                 "compat.own_clients_core_flow", "workers.lifecycle_under_load", "workers.cell_serves_activated_version"}
        for cid in alone:
            self.assertIn(cid, REGISTRY, cid)
        self.assertEqual(sorted(alone & set(giga.SERIAL_CHAIN_OF)), [])
        loaded = [cid for cid in giga.SERIAL_CHAIN_OF
                  if re.search(r"under_(host_)?load|burst|_switch$|memory_pressure|instant_release|overcommit", cid)]
        self.assertEqual(loaded, [])


def fake(cid, module, chain=None, *, serial=True, cost="heavy", kind="correctness", category="x"):
    def fn(ctx):
        pass
    fn.__module__ = module
    return SimpleNamespace(id=cid, fn=fn, serial=serial, cost=cost, kind=kind, category=category, needs=(), doc="")


class Plan(unittest.TestCase):
    def test_the_measured_gate_tail_goes_where_each_check_was_proven_to_go(self):
        tail = [REGISTRY[cid] for cid, _ in GATE_TAIL]
        pooled, chained, alone = giga.serial_plan(tail, 3)
        self.assertEqual(pooled, [])
        self.assertEqual([(c.id, giga.SERIAL_CHAIN_OF[c.id]) for c in chained], [(c, k) for c, k in GATE_TAIL if k])
        self.assertEqual([c.id for c in alone], [c for c, k in GATE_TAIL if k is None])   # registry order, as before

    def test_a_check_not_proven_safe_runs_alone(self):
        new = fake("browsers.brand_new", "checks_browsers_brand_new", category="browsers")
        _, chained, alone = giga.serial_plan([REGISTRY["browsers.warm_pool"], new, REGISTRY["volume.shared.same_file_race"]], 3)
        self.assertEqual([c.id for c in chained], ["browsers.warm_pool", "volume.shared.same_file_race"])
        self.assertEqual(alone, [new])

    def test_without_a_pool_every_serial_check_runs_alone(self):
        tail = [REGISTRY[cid] for cid, _ in GATE_TAIL] + [REGISTRY["browsers.fence"]]
        self.assertEqual(giga.serial_plan(tail, 1), ([], [], tail))

    def test_pooled_checks_stay_in_the_pool(self):
        pooled, chained, alone = giga.serial_plan([REGISTRY["browsers.fence"], REGISTRY["browsers.warm_pool"]], 3)
        self.assertEqual(([c.id for c in pooled], [c.id for c in chained], alone),
                         (["browsers.fence"], ["browsers.warm_pool"], []))


class Recorder:
    """core.run_check stand-in: records starts and ends, how many ran at once, and sleeps each check's ms."""

    def __init__(self, ms):
        self.ms, self.lock, self.live, self.peak, self.log = ms, threading.Lock(), 0, 0, []

    def __call__(self, c, target, run_id, **_):
        with self.lock:
            self.live += 1
            self.peak = max(self.peak, self.live)
            self.log.append(("start", c.id, self.live))
        time.sleep(self.ms.get(c.id, 0.02))
        with self.lock:
            self.live -= 1
            self.log.append(("end", c.id, self.live))
        return {"check": c.id, "status": "pass", "category": c.category, "kind": c.kind, "cost": c.cost,
                "detail": "", "wall_ms": 1, "timings": {}, "metrics": {}, "notes": [], "sandboxes": 0, "calls": [],
                "run": run_id, "target": "local", "ts": time.time()}

    def at(self, ev, cid):
        return next(i for i, e in enumerate(self.log) if e[:2] == (ev, cid))


CHAINS = {"one": frozenset({"a.1", "a.2", "a.3"}), "two": frozenset({"b.1", "b.2"})}


class ChainRun(unittest.TestCase):
    def run_chains(self, checks, ms):
        rec = Recorder(ms)
        with patch.object(giga, "SERIAL_CHAINS", CHAINS), \
                patch.object(giga, "SERIAL_CHAIN_OF", {c: k for k, ids in CHAINS.items() for c in ids}), \
                patch.object(giga.core, "run_check", rec):
            out = [r["check"] for r in giga.serial_chains(checks, SimpleNamespace(), "r1")]
        return out, rec

    def test_chains_run_side_by_side_and_each_one_check_at_a_time_in_order(self):
        checks = [fake(c, "m") for c in ("a.1", "b.1", "a.2", "b.2", "a.3")]
        out, rec = self.run_chains(checks, {})
        self.assertEqual(sorted(out), ["a.1", "a.2", "a.3", "b.1", "b.2"])
        self.assertEqual(rec.peak, 2)                                  # two chains, never more
        for x, y in (("a.1", "a.2"), ("a.2", "a.3"), ("b.1", "b.2")):  # a chain's next check waits for the one before
            self.assertGreater(rec.at("start", y), rec.at("end", x))

    def test_each_result_comes_when_its_check_ends_not_when_its_chain_does(self):
        # Per chain (as the pool yields) this would be b.1, a.1, a.2: a.1 would wait for the long a.2.
        checks = [fake("a.1", "m"), fake("a.2", "m"), fake("b.1", "m")]
        out, _ = self.run_chains(checks, {"a.1": 0.01, "a.2": 0.5, "b.1": 0.2})
        self.assertEqual(out, ["a.1", "b.1", "a.2"])

    def test_one_chain_alone_is_one_check_at_a_time(self):
        out, rec = self.run_chains([fake("a.1", "m"), fake("a.2", "m")], {})
        self.assertEqual((out, rec.peak), (["a.1", "a.2"], 1))

    def test_nothing_chained_runs_nothing(self):
        out, rec = self.run_chains([], {})
        self.assertEqual((out, rec.log), ([], []))


class RunOrder(unittest.TestCase):
    """cmd_run end to end with stand-in checks: the parallel pass, the pool, the chains side by side, then every
    unlisted serial check alone with nothing beside it."""

    def run_cmd(self, serial_pool):
        reg = {}
        for c in (fake("par.1", "checks_par", serial=False), fake("p.1", "checks_p1"), fake("p.2", "checks_p2"),
                  fake("a.1", "checks_a"), fake("a.2", "checks_a"), fake("b.1", "checks_b"), fake("b.2", "checks_b"),
                  fake("solo.1", "checks_solo"), fake("solo.2", "checks_solo2", cost="destructive")):
            reg[c.id] = c
        rec = Recorder({"a.1": 0.05, "b.1": 0.08})
        target = SimpleNamespace(name="local", allow=("heavy", "destructive"), run_budget=None, run_created=0, version="")
        cb = SimpleNamespace(browsers_on=lambda ctx, template=True: contextmanager(lambda: (yield))())
        a = SimpleNamespace(feature=None, check=None, target="local", max_sandboxes=None, only=None, category=None,
                            exclude=None, match=None, cost=None, parallel=4, serial_pool=serial_pool, longest_first=None,
                            out=None, sha="git:x", label=None, rerun_of=None, series=None)
        with patch.object(giga, "load_checks", return_value=reg), \
                patch.object(giga.core.Target, "load", return_value=target), \
                patch.object(giga.core, "run_check", rec), \
                patch.object(giga.importlib, "import_module", return_value=cb), \
                patch.object(giga, "SERIAL_POOL_SAFE", frozenset({"p.1", "p.2"})), \
                patch.object(giga, "SERIAL_CHAINS", CHAINS), \
                patch.object(giga, "SERIAL_CHAIN_OF", {c: k for k, ids in CHAINS.items() for c in ids}), \
                redirect_stdout(io.StringIO()):
            rc = giga.cmd_run(a)
        return rc, rec

    def test_the_chains_run_side_by_side_and_the_rest_alone_after_them(self):
        rc, rec = self.run_cmd(3)
        self.assertEqual(rc, 0)
        chained = ("a.1", "a.2", "b.1", "b.2")
        self.assertEqual(max(e[2] for e in rec.log if e[0] == "start" and e[1] in chained), 2)   # side by side
        last_chain_end = max(rec.at("end", c) for c in chained)
        for solo in ("solo.1", "solo.2"):
            self.assertGreater(rec.at("start", solo), last_chain_end)      # after every chained check
            self.assertEqual(rec.log[rec.at("start", solo)][2], 1)        # with nothing beside it
        for p in ("p.1", "p.2"):                                           # the pool came first
            self.assertLess(rec.at("end", p), min(rec.at("start", c) for c in chained))

    def test_without_a_pool_the_serial_checks_run_one_at_a_time_as_before(self):
        rc, rec = self.run_cmd(1)
        self.assertEqual(rc, 0)
        serial = [e for e in rec.log if e[0] == "start" and e[1] != "par.1"]
        self.assertEqual([e[1] for e in serial], ["p.1", "p.2", "a.1", "a.2", "b.1", "b.2", "solo.1", "solo.2"])
        self.assertTrue(all(e[2] == 1 for e in serial))


def fake_check(cid, module, log, ms=0.05):
    def fn(ctx):
        pass
    fn.__module__ = module
    return SimpleNamespace(id=cid, fn=fn, serial=True, cost="heavy", category="browsers", kind="correctness"), ms


class Pool(unittest.TestCase):
    def run_pool(self, specs, width, hold_raises=None):
        log, lock, live, peak = [], threading.Lock(), [0], [0]
        holds = []

        @contextmanager
        def browsers_on(ctx, template=True):
            if hold_raises:
                raise hold_raises
            holds.append("on")
            yield
            holds.append("off")

        checks, delay = [], {}
        for cid, module in specs:
            c, ms = fake_check(cid, module, log)
            checks.append(c)
            delay[cid] = ms

        def run_check(c, target, run_id):
            with lock:
                live[0] += 1
                peak[0] = max(peak[0], live[0])
                log.append(("start", c.id, holds[-1] if holds else None))
            time.sleep(delay[c.id])
            with lock:
                live[0] -= 1
                log.append(("end", c.id))
            return {"check": c.id, "status": "pass"}

        cb = SimpleNamespace(browsers_on=browsers_on)
        with patch.object(giga.importlib, "import_module", return_value=cb), patch.object(giga.core, "run_check", run_check):
            out = list(giga.serial_pool(checks, SimpleNamespace(req=None), "r1", width))
        return out, log, peak[0], holds

    def test_modules_run_side_by_side_and_one_modules_checks_in_order(self):
        specs = [("a.1", "checks_a"), ("a.2", "checks_a"), ("b.1", "checks_b"), ("c.1", "checks_c")]
        out, log, peak, holds = self.run_pool(specs, 3)
        self.assertEqual(sorted(r["check"] for r in out), ["a.1", "a.2", "b.1", "c.1"])
        self.assertEqual(peak, 3)                              # three chains at once
        starts = [e[1] for e in log if e[0] == "start"]
        self.assertLess(starts.index("a.1"), starts.index("a.2"))
        a1_end = log.index(("end", "a.1"))
        self.assertGreater(log.index(("start", "a.2", "on")), a1_end)   # a.2 waits for a.1: same module
        self.assertEqual(holds, ["on", "off"])                 # browsers held once, for the whole pool
        self.assertTrue(all(e[2] == "on" for e in log if e[0] == "start"))

    def test_width_bounds_the_pool(self):
        specs = [(f"m{i}.1", f"checks_m{i}") for i in range(5)]
        _, _, peak, _ = self.run_pool(specs, 2)
        self.assertEqual(peak, 2)

    def test_without_a_hold_every_check_runs_alone(self):
        specs = [("a.1", "checks_a"), ("b.1", "checks_b"), ("c.1", "checks_c")]
        out, _, peak, holds = self.run_pool(specs, 3, hold_raises=Skip("no operator credential"))
        self.assertEqual([r["check"] for r in out], ["a.1", "b.1", "c.1"])
        self.assertEqual(peak, 1)
        self.assertEqual(holds, [])

    def test_the_default_is_no_pool(self):
        # giga.py run without --serial-pool keeps every serial check alone (the gate opts in by flag).
        with patch.object(giga.sys, "argv", ["giga.py", "run", "--target", "x"]), \
                patch.object(giga, "cmd_run", side_effect=lambda a: setattr(self, "args", a) or 0):
            try:
                giga.main()
            except SystemExit:
                pass
        self.assertEqual(self.args.serial_pool, 1)

class RealHold(unittest.TestCase):
    """serial_pool through the real core.Ctx and checks_browsers.browsers_on, against a local HTTP stand-in for
    the API (browsers already on, a ready browser template). The first gate with the pool died on
    `'Target' object has no attribute 'req'`: a fake target hid it."""

    def test_the_pool_holds_browsers_through_a_real_context(self):
        import http.server
        import json as _json
        import threading as _t

        seen = []

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                seen.append(self.path)
                if self.path.startswith("/v1/browsers"):
                    body = {"rows": [], "total": 0}
                elif self.path.startswith("/v1/templates"):
                    body = {"rows": [{"name": "browser-x", "state": "ready"}]}
                else:
                    body = {}
                b = _json.dumps(body).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(b)))
                self.end_headers()
                self.wfile.write(b)

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        _t.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            target = giga.core.Target(name="local", api=f"http://127.0.0.1:{srv.server_address[1]}", key="k")
            checks = [fake_check("a.1", "checks_a", [])[0], fake_check("b.1", "checks_b", [])[0]]
            ran = []
            with patch.object(giga.core, "run_check", lambda c, t, r: ran.append(c.id) or {"check": c.id, "status": "pass"}):
                out = list(giga.serial_pool(checks, target, "r1", 2))
            self.assertEqual(sorted(r["check"] for r in out), ["a.1", "b.1"])
            self.assertEqual(sorted(ran), ["a.1", "b.1"])
            self.assertTrue(any(p.startswith("/v1/browsers") for p in seen))   # the hold asked the target
        finally:
            srv.shutdown()


if __name__ == "__main__":
    unittest.main()
