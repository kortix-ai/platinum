"""giga.py --serial-pool: which serial checks may share a pool or run in chains side by side, and how the pool and
the chains run them (local, no target)."""
import inspect
import io
import os
import re
import sys
import threading
import time
import types
import unittest
from contextlib import contextmanager, redirect_stdout
from types import SimpleNamespace
from unittest.mock import patch

import giga
from core import REGISTRY, Skip

giga.load_checks()

# Global switches other than flags.browsers_enabled: a check that turns one changes every browser on the target.
OTHER_FLAGS = re.compile(r"DISPLAY_FLAG|TARGETING_FLAG|FORK_FLAG|flags\.(?!browsers_enabled)[a-z_]+|residential\.[a-z_]+")
HERE = os.path.dirname(os.path.abspath(__file__))
_CONFIG_TS = open(os.path.join(HERE, "..", "..", "apps", "api", "src", "config.ts")).read()
# Every config key the control plane registers ('flags.x': { type: ... } in apps/api/src/config.ts).
CONFIG_KEYS = frozenset(re.findall(r"^\s*'([a-z]\w*\.[\w.]+)':\s*\{", _CONFIG_TS, re.M))
_PATCH = _CONFIG_TS[_CONFIG_TS.index("export const ORG_OVERRIDE_PATCH_FIELDS"):]
# Every field of limits.org_overrides[org] the admin PATCH takes.
OVERRIDE_FIELDS = frozenset(re.findall(r"'(\w+)'", _PATCH[:_PATCH.index("]);")]))
# Override fields that are also everyday JSON keys ("sandboxes", "volumes"): a literal of one proves nothing.
COMMON_WORDS = frozenset({"browsers", "sandboxes", "volumes", "templates", "apps", "tier", "regions", "pools", "inference",
                          "credentials", "cell", "inflight"})
# Config keys a browsers-chain check may name, each read and found to change browsers only (giga.py SERIAL_CHAINS).
# A key not here keeps its check out of the chain until someone reads what it changes.
BROWSER_ONLY_KEYS = frozenset({
    "flags.browsers_enabled",          # the /v1/browsers namespace, browser templates, warm images and warm pools
    "flags.fork_stop_keeps_memory",    # keepForkMemory, sent only WHEN the stopped sandbox is a browser
    "residential.targeting_enabled",   # a managed proxy's targeting
    "browsers.warm_pool_size", "browsers.warm_pool_buckets", "browsers.default_platform",
    "browsers.warm_pool_fallback_floor", "browsers.warm_pool_fills", "browsers.prefer_hosts", "browsers.platform_auto",
    "flags.browser_fast_cdp_connect", "flags.browser_fit_window",
    "limits.org_overrides",            # read back only: a PUT is refused 409 (admin.ts), the PATCH's fields are below
})
# Org override fields a browsers-chain check may set: each is read only for a browser's create or its residential exit.
BROWSER_ONLY_OVERRIDES = frozenset({
    "captchaSolving", "captchaClick", "browserActionSpeed", "browserReducedMotion", "proxySaver", "proxySaverAds", "browserExitRace",
    "browserWarmPool", "browserWarmPoolSize", "residentialTargeting", "residentialProvider",
    "browserWarmPoolSizes", "browserWarmPoolFallbackFloor", "browserFastClaim", "browserPreferHosts", "browserExitFilter",
    "browserClipboardPaste", "browserPlatformAuto", "captchaSlide", "captchaCarry", "browserBlockRecovery",
    "browserBlockLadder", "browserBlockCloudflare", "browserBlockPerimeterX", "browserFastReady", "browserExitZones",
})
# What the launch checks switch, one each, for every browser the org creates (camoWave3: browsers.unlocked's page).
LAUNCH_OVERRIDES = {"browsers.bfcache": "browserBackForwardCache", "browsers.lean_launch": "browserLeanLaunch",
                    "browsers.unlocked": "browserUnlocked"}
# The platform chain's switches: POST /v1/sandboxes/:id/fork {"memory": true}, the agents' stub model, and the warm
# page cache list (keyed by template id: the check lists only the template it built).
PLATFORM_KEYS = frozenset({"flags.memory_clone", "agents.test_model_enabled", "flags.restore_attach_fast", "flags.l2_bind_group_commit", "flags.meter_bind_group_commit", "templates.page_cache_warm"})
# Read for a plain sandbox's stop, an inline image's template and the org's own template captures: never for a browser.
PLATFORM_OVERRIDES = frozenset({"stopKeepsForkMemory", "inlineStateful", "templateCompact", "templateDensify",
                                "templateZeroHoles", "guestSrsoMicrocode"})
# The org's per-sandbox caps and placement: every create of the org reads them, whatever chain it is in.
ORG_CAPS = re.compile(r"\bmaxCpu\b|\bmaxRamMb\b|\bramOvercommit\b|\bmaxTotal")
# The serial tail of gate b0f9aff20 (2026-12-07 06:27, 1123 s one at a time) in its order, and where each goes now.
GATE_TAIL = [
    ("browsers.resume_twice", "browsers"), ("browsers.pause_keeps_tabs", "browsers"), ("browsers.memory_pressure", None),
    ("browsers.proxy_targeting", "browsers"), ("browsers.action_speed", "browsers"), ("browsers.proxy_saver", "browsers"),
    ("browsers.block_ads", "browsers"), ("browsers.captcha_challenge_click", "browsers"),
    ("browsers.captcha_wait_ends_on_checkbox", None), ("browsers.captcha_widget_click", "browsers"),
    ("browsers.captcha_turnstile_render", "browsers"), ("browsers.cost_guardrails", "browsers"),
    ("browsers.humanoid_day", None), ("browsers.live_display", None), ("browsers.exit_race", "browsers"),
    ("browsers.instant_release", None), ("browsers.restart_on_request", None), ("mcp.browser_tools", "browsers"),
    ("mcp.browser_captcha", "browsers"), ("browsers.vcpu4", None), ("browsers.warm_pool", "browsers"),
    ("capacity.org_ram_overcommit", None), ("compat.agent_browser", None), ("compat.browserbase_steel_sdk", None),
    ("compat.kernel_browseruse_hyperbrowser_anchor_sdk", None), ("compat.own_clients_core_flow", None),
    ("sandbox.delete_claim_tail_burst", None), ("sandbox.delete_plan_tail_burst", None),
    ("sandbox.delete_terminal_tail_burst", None), ("volume.drive_to_shared.live", "platform"),
    ("startkind.resume.local_under_host_load", None), ("snapshot.memory_clone_processes_survive", "platform"),
    ("snapshot.memory_fork_running_source", "platform"), ("volume.shared.cross_host_visibility", "platform"),
    ("volume.shared.concurrent_files_tree_hash", "platform"), ("volume.shared.same_file_race", "platform"),
    ("volume.shared.persists_stop_start", "platform"), ("volume.shared.private_cap_ignores_shared", "platform"),
    ("volume.shared.xattrs_listing_and_cross_host_rm", "platform"), ("volume.shared.small_fsyncs_read_back", None),
    ("volume.shared.sqlite_two_hosts", "platform"), ("template.stateful_burst_restore", None),
    ("workers.lifecycle_under_load", None), ("workers.cell_serves_activated_version", None),
]


def _ours(obj):
    try:
        return os.path.abspath(inspect.getsourcefile(inspect.unwrap(obj))).startswith(HERE)
    except (TypeError, OSError):
        return False


def reach(fn, depth=3):
    """A check's source, the sources of the giga functions and classes it calls (in any checks module, through
    @contextmanager, `mod.helper` too), `depth` calls deep, and the values of the string constants they name: a
    switch behind a helper (memory_clone_on -> FLAG = "flags.memory_clone") is in the helper, not in the check."""
    seen, texts, frontier = set(), [], [fn]
    for _ in range(depth + 1):
        nxt = []
        for f in frontier:
            f = inspect.unwrap(f)
            if id(f) in seen:
                continue
            seen.add(id(f))
            try:
                src = inspect.getsource(f)
            except (TypeError, OSError):
                continue
            texts.append(src)
            mod = sys.modules.get(getattr(f, "__module__", None))
            if mod is None:
                continue
            for a, b in re.findall(r"\b([A-Za-z_]\w*)(?:\.([A-Za-z_]\w*))?", src):
                obj = getattr(mod, a, None)
                if b and isinstance(obj, types.ModuleType):
                    obj = getattr(obj, b, None)
                if isinstance(obj, str):
                    texts.append(repr(obj))
                elif (inspect.isfunction(obj) or inspect.isclass(obj)) and _ours(obj):
                    nxt.append(obj)
        frontier = nxt
    return "\n".join(texts)


def literals(src):
    """Quoted names, and a config key written into an admin URL ("/internal/admin/config/placement.regions")."""
    return set(re.findall(r"""["']([\w.]+)["']""", src)) | set(re.findall(r"/internal/admin/config/([\w.]+)", src))


def config_keys(src):
    return literals(src) & CONFIG_KEYS


def override_fields(src):
    """Override fields named anywhere (an everyday word aside), and every field a {"set": {...}} literal sets, everyday
    words included: {"set": {"tier": "pro"}} changes every limit of the org."""
    in_set = {k for body in re.findall(r"""["']set["']\s*:\s*\{([^}]*)\}""", src)
              for k in re.findall(r"""["'](\w+)["']\s*:""", body)}
    return ((literals(src) & OVERRIDE_FIELDS) - COMMON_WORDS) | (in_set & OVERRIDE_FIELDS)


class Allowlist(unittest.TestCase):
    def test_every_listed_check_is_a_registered_serial_browser_check(self):
        for cid in giga.SERIAL_POOL_SAFE:
            c = REGISTRY.get(cid)
            self.assertIsNotNone(c, f"{cid} is listed in SERIAL_POOL_SAFE but no check has that id (renamed?)")
            self.assertTrue(c.serial and c.cost != "destructive" and c.category == "browsers", cid)

    def test_no_listed_check_turns_another_global_flag_or_counts_the_org(self):
        # Through the helpers each check calls (reach): a flag switched in a helper is the check's switch too.
        for cid in sorted(giga.SERIAL_POOL_SAFE):
            src = reach(REGISTRY[cid].fn)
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
        self.assertIsNotNone(OTHER_FLAGS.search(reach(fn)))
        self.assertIn("flags.memory_clone", config_keys(reach(fn)))
        for cid in ("browsers.pause_keeps_tabs", "browsers.live_display", "browsers.resume_twice"):
            self.assertIsNotNone(OTHER_FLAGS.search(reach(REGISTRY[cid].fn)), cid)
        # A helper in another module and a field behind a constant (GRANT = "browserDisplayStream") are read too.
        self.assertIn("browserDisplayStream", override_fields(reach(REGISTRY["browsers.live_display"].fn)))
        self.assertIn("residentialTargeting", override_fields(reach(REGISTRY["browsers.proxy_targeting"].fn)))
        self.assertTrue({"maxCpu", "maxRamMb"} <= literals(reach(REGISTRY["browsers.vcpu4"].fn)))
        # A key inline in an admin URL, and an everyday-word field in a "set" literal, are switches too.
        self.assertEqual(config_keys('ctx.req("PUT", "/internal/admin/config/flags.memory_clone", {"value": True})'),
                         {"flags.memory_clone"})
        self.assertEqual(override_fields('_patch(ctx, admin, org, {"set": {"tier": "pro"}})'), {"tier"})
        self.assertEqual(override_fields('b.get("sandboxes") or {"tier": 1}'), set())


class ChainLists(unittest.TestCase):
    """SERIAL_CHAINS: what may run beside what. The guard reads every check through the helpers it calls, against
    the config keys and org override fields apps/api/src/config.ts registers, as a reviewer would."""

    def test_the_registries_were_read(self):
        self.assertIn("flags.memory_clone", CONFIG_KEYS)
        self.assertIn("flags.browsers_enabled", CONFIG_KEYS)
        self.assertGreater(len(CONFIG_KEYS), 100)
        self.assertTrue({"maxCpu", "browserWarmPool", "execLongStream", "schedBurstSpread"} <= OVERRIDE_FIELDS)
        self.assertLessEqual(BROWSER_ONLY_KEYS | PLATFORM_KEYS, CONFIG_KEYS)
        self.assertLessEqual(BROWSER_ONLY_OVERRIDES | set(LAUNCH_OVERRIDES.values()), OVERRIDE_FIELDS)

    def test_every_chained_check_is_a_registered_serial_check_in_one_chain_and_no_pool(self):
        self.assertEqual(sum(len(ids) for ids in giga.SERIAL_CHAINS.values()), len(giga.SERIAL_CHAIN_OF),
                         "a check is listed in two chains")
        for cid, chain in giga.SERIAL_CHAIN_OF.items():
            c = REGISTRY.get(cid)
            self.assertIsNotNone(c, f"{cid} is listed in SERIAL_CHAINS[{chain}] but no check has that id (renamed?)")
            self.assertTrue(c.serial and c.cost != "destructive" and c.kind == "correctness", cid)
            self.assertNotIn(cid, giga.SERIAL_POOL_SAFE, f"{cid}: a pooled check runs in the pool, not a chain")

    def test_no_parallel_check_reaches_a_browser(self):
        # Why the browser side may run beside the parallel pass: nothing there makes, lists or switches a browser, or
        # relies on them being off. A parallel check that starts to must turn serial first.
        for c in REGISTRY.values():
            if c.kind == "correctness" and not c.serial and c.cost != "destructive":
                src = reach(c.fn)
                for mark in ("/v1/browsers", "browsers_on", "flags.browsers_enabled"):
                    self.assertNotIn(mark, src, f"{c.id} reaches {mark}: the browser checks run beside it")

    def test_no_parallel_check_names_a_browser_switch(self):
        switches = (BROWSER_ONLY_KEYS | BROWSER_ONLY_OVERRIDES | set(LAUNCH_OVERRIDES.values())) - {"limits.org_overrides"}
        for c in REGISTRY.values():
            if c.kind == "correctness" and not c.serial and c.cost != "destructive":
                # It sends a sandbox's own metadata key of that name, and takes any provider back.
                named = {"residentialProvider"} if c.id == "network.residential_provider_recorded" else set()
                src = reach(c.fn)
                self.assertEqual((config_keys(src) | override_fields(src)) & switches, named, c.id)

    def test_the_browsers_chain_is_browser_checks_and_the_platform_chain_makes_no_browser_unheld(self):
        for cid in giga.SERIAL_CHAINS["browsers"]:
            self.assertEqual(REGISTRY[cid].category, "browsers", cid)
        for cid in giga.SERIAL_CHAINS["platform"]:
            src = reach(REGISTRY[cid].fn)
            self.assertNotEqual(REGISTRY[cid].category, "browsers", cid)
            if cid != "guest.srso_org_override":   # its browser is its own, under the hold of the whole stage
                for mark in ("/v1/browsers", "with browsers_on"):
                    self.assertNotIn(mark, inspect.getsource(REGISTRY[cid].fn), cid)

    def test_the_launch_checks_each_turn_one_switch_of_their_own(self):
        self.assertEqual(set(LAUNCH_OVERRIDES), set(giga.SERIAL_LAUNCH_TOGETHER))
        self.assertEqual(giga.SERIAL_LAUNCH_TOGETHER & (giga.SERIAL_POOL_SAFE | set(giga.SERIAL_CHAIN_OF)), set())
        for cid, field in LAUNCH_OVERRIDES.items():
            c = REGISTRY[cid]
            self.assertTrue(c.serial and c.cost != "destructive" and c.category == "browsers", cid)
            src = reach(c.fn)
            self.assertEqual(override_fields(src) - {"camoWave3"}, {field}, cid)
            self.assertEqual(config_keys(src), {"flags.browsers_enabled"}, cid)
        # A launch switch takes every new browser of the org off its live image: no check beside them may set one.
        for cid in giga.SERIAL_POOL_SAFE | giga.SERIAL_CHAINS["browsers"]:
            self.assertEqual(override_fields(reach(REGISTRY[cid].fn)) & set(LAUNCH_OVERRIDES.values()), set(), cid)

    def test_no_global_switch_is_shared_between_chains_or_with_the_org(self):
        # The extended global-flag guard: what a chain's checks switch is read for browsers only (browsers) or never for
        # one (platform), never the same key in two chains, and never the org's per-sandbox caps every create reads.
        keys = {name: set() for name in giga.SERIAL_CHAINS}
        fields = {name: set() for name in giga.SERIAL_CHAINS}
        for cid, chain in giga.SERIAL_CHAIN_OF.items():
            src = reach(REGISTRY[cid].fn)
            keys[chain] |= config_keys(src)
            fields[chain] |= override_fields(src)
            self.assertIsNone(ORG_CAPS.search(src), f"{cid} sets the org's per-sandbox caps: it must run alone")
        self.assertLessEqual(keys["browsers"], BROWSER_ONLY_KEYS,
                             f"the browsers chain names {sorted(keys['browsers'] - BROWSER_ONLY_KEYS)}: read what it "
                             "changes; only a browser-only key may sit beside the other checks")
        self.assertLessEqual(fields["browsers"], BROWSER_ONLY_OVERRIDES,
                             f"the browsers chain sets {sorted(fields['browsers'] - BROWSER_ONLY_OVERRIDES)}: an org "
                             "override every create of the org may read")
        held = {"flags.browsers_enabled"}          # srso_org_override's browser: on for the whole stage, never switched
        self.assertLessEqual(keys["platform"] - held, PLATFORM_KEYS, sorted(keys["platform"] - held - PLATFORM_KEYS))
        self.assertLessEqual(fields["platform"], PLATFORM_OVERRIDES, sorted(fields["platform"] - PLATFORM_OVERRIDES))
        self.assertEqual((keys["platform"] - held) & keys["browsers"], set())
        self.assertEqual(fields["platform"] & fields["browsers"], set())
        # The global-flag guard of the pool covers the chains' flags too: no pooled check switches one.
        for cid in giga.SERIAL_POOL_SAFE:
            src = reach(REGISTRY[cid].fn)
            for k in (keys["platform"] | keys["browsers"]) - {"flags.browsers_enabled", "limits.org_overrides"}:
                self.assertNotIn(k, src, f"pooled {cid} names {k}, a chain's switch")

    def test_what_loads_hosts_times_itself_or_spends_org_limits_is_in_no_chain(self):
        # The rule (2026-12-07): deliberate host load or a time a neighbour skews keeps a check alone, and so does the
        # org write limiter, placement on one host's image and the org's per-sandbox caps.
        alone = {"browsers.memory_pressure", "browsers.instant_release", "browsers.restart_on_request",
                 "browsers.captcha_wait_ends_on_checkbox", "browsers.humanoid_day", "browsers.vcpu4",
                 "capacity.org_ram_overcommit", "startkind.resume.local_under_host_load", "template.stateful_burst_restore",
                 "sandbox.delete_claim_tail_burst", "sandbox.delete_plan_tail_burst", "sandbox.delete_terminal_tail_burst",
                 "compat.own_clients_core_flow", "workers.lifecycle_under_load", "workers.cell_serves_activated_version",
                 "browsers.live_display", "volume.shared.small_fsyncs_read_back", "volume.shared.bulk_writes_read_back",
                 "browsers.captcha_solve_seen_at_once", "browsers.captcha_turnstile_at_detection",
                 "browsers.fresh_network_settled", "browsers.fresh_restore_no_link_wait", "browsers.restore_launch_burst",
                 "browsers.proxy_prestart", "browsers.dense_template_clone", "browsers.region_default",
                 "template.delete_during_materialize", "sandbox.delete_answer_frees_pool", "sandbox.org_default_pool",
                 "sandbox.warm_pool_claim", "sandbox.warm_pool_batch_claim", "placement.compact_reservation_burst",
                 "placement.burst_spread_adaptive"}
        for cid in alone:
            self.assertIn(cid, REGISTRY, cid)
        self.assertEqual(sorted(alone & (set(giga.SERIAL_CHAIN_OF) | giga.SERIAL_POOL_SAFE | giga.SERIAL_LAUNCH_TOGETHER)), [])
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
        pooled, launch, chained, alone = giga.serial_plan(tail, 3)
        self.assertEqual((pooled, launch), ([], []))
        self.assertEqual([(c.id, giga.SERIAL_CHAIN_OF[c.id]) for c in chained], [(c, k) for c, k in GATE_TAIL if k])
        self.assertEqual([c.id for c in alone], [c for c, k in GATE_TAIL if k is None])   # registry order, as before

    def test_a_check_not_proven_safe_runs_alone(self):
        new = fake("browsers.brand_new", "checks_browsers_brand_new", category="browsers")
        _, _, chained, alone = giga.serial_plan([REGISTRY["browsers.warm_pool"], new, REGISTRY["volume.shared.same_file_race"]], 3)
        self.assertEqual([c.id for c in chained], ["browsers.warm_pool", "volume.shared.same_file_race"])
        self.assertEqual(alone, [new])

    def test_without_a_pool_every_serial_check_runs_alone(self):
        tail = [REGISTRY[cid] for cid, _ in GATE_TAIL] + [REGISTRY["browsers.fence"]]
        self.assertEqual(giga.serial_plan(tail, 1), ([], [], [], tail))

    def test_pooled_checks_stay_in_the_pool(self):
        pooled, _, chained, alone = giga.serial_plan([REGISTRY["browsers.fence"], REGISTRY["browsers.warm_pool"]], 3)
        self.assertEqual(([c.id for c in pooled], [c.id for c in chained], alone),
                         (["browsers.fence"], ["browsers.warm_pool"], []))


class Recorder:
    """core.run_check stand-in: records starts and ends, how many ran at once, and sleeps each check's ms. The checks in
    `meet` wait for each other once started (a barrier): they must all be running at once, or the barrier breaks and
    the run fails, so "side by side" never rests on two sleeps happening to overlap on a loaded runner."""

    def __init__(self, ms, meet=()):
        self.ms, self.lock, self.live, self.peak, self.log = ms, threading.Lock(), 0, 0, []
        self.meet, self.barrier = set(meet), threading.Barrier(max(1, len(meet)), timeout=10)

    def __call__(self, c, target, run_id, **_):
        with self.lock:
            self.live += 1
            self.peak = max(self.peak, self.live)
            self.log.append(("start", c.id, self.live))
        if c.id in self.meet:
            self.barrier.wait()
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
    def run_chains(self, checks, ms, meet=()):
        rec = Recorder(ms, meet)
        with patch.object(giga, "SERIAL_CHAINS", CHAINS), \
                patch.object(giga, "SERIAL_CHAIN_OF", {c: k for k, ids in CHAINS.items() for c in ids}), \
                patch.object(giga.core, "run_check", rec):
            out = [r["check"] for r in giga.serial_chains(checks, SimpleNamespace(), "r1")]
        return out, rec

    def test_chains_run_side_by_side_and_each_one_check_at_a_time_in_order(self):
        checks = [fake(c, "m") for c in ("a.1", "b.1", "a.2", "b.2", "a.3")]
        out, rec = self.run_chains(checks, {}, meet=("a.1", "b.1"))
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
    """cmd_run end to end with stand-in checks: the browser side beside the parallel pass, the launch checks together,
    then every unlisted serial check alone with nothing beside it."""
    SIDES = {"browsers": frozenset({"b.1", "b.2"}), "platform": frozenset({"v.1", "v.2"})}
    EVERY = ["par.1", "par.2", "p.1", "p.2", "b.1", "b.2", "l.1", "l.2", "v.1", "v.2", "solo.1", "solo.2"]

    def run_cmd(self, serial_pool, meet=(), hold_raises=None):
        reg = {c.id: c for c in (
            fake("par.1", "checks_par", serial=False), fake("par.2", "checks_par", serial=False), fake("p.1", "checks_p1"),
            fake("p.2", "checks_p2"), fake("b.1", "checks_b"), fake("b.2", "checks_b"), fake("l.1", "checks_l1"),
            fake("l.2", "checks_l2"), fake("v.1", "checks_v"), fake("v.2", "checks_v"), fake("solo.1", "checks_solo"),
            fake("solo.2", "checks_solo2", cost="destructive"))}
        rec, holds = Recorder({}, meet), []

        @contextmanager
        def browsers_on(ctx, template=True):
            if hold_raises:
                raise hold_raises
            holds.append("on")
            try:
                yield
            finally:
                holds.append("off")
        target = SimpleNamespace(name="local", allow=("heavy", "destructive"), run_budget=None, run_created=0, version="")
        a = SimpleNamespace(feature=None, check=None, target="local", max_sandboxes=None, only=None, category=None,
                            exclude=None, match=None, cost=None, parallel=4, serial_pool=serial_pool, longest_first=None,
                            out=None, sha="git:x", label=None, rerun_of=None, series=None)
        with patch.object(giga, "load_checks", return_value=reg), \
                patch.object(giga.core.Target, "load", return_value=target), \
                patch.object(giga.core, "run_check", rec), \
                patch.object(giga.importlib, "import_module", return_value=SimpleNamespace(browsers_on=browsers_on)), \
                patch.object(giga, "SERIAL_POOL_SAFE", frozenset({"p.1", "p.2"})), \
                patch.object(giga, "SERIAL_LAUNCH_TOGETHER", frozenset({"l.1", "l.2"})), \
                patch.object(giga, "SERIAL_CHAINS", self.SIDES), \
                patch.object(giga, "SERIAL_CHAIN_OF", {c: k for k, ids in self.SIDES.items() for c in ids}), \
                redirect_stdout(io.StringIO()):
            rc = giga.cmd_run(a)
        self.assertEqual(rc, 0)
        self.assertEqual(sorted(e[1] for e in rec.log if e[0] == "start"), sorted(self.EVERY))   # each exactly once
        return rec, holds

    def assert_alone(self, rec, *cids):
        for cid in cids:
            i, j = rec.at("start", cid), rec.at("end", cid)
            self.assertEqual((rec.log[i][2], j), (1, i + 1), f"{cid} ran beside another check")

    def test_the_browser_checks_run_beside_the_parallel_ones(self):
        # A barrier: the run fails unless a pooled browser check and a parallel check are running at once.
        rec, holds = self.run_cmd(3, meet=("par.1", "p.1"))
        self.assertEqual((holds[0], holds[-1]), ("on", "off"))
        self.assert_alone(rec, "solo.1", "solo.2")

    def test_the_launch_checks_run_together_after_every_other_browser_check(self):
        rec, _ = self.run_cmd(3, meet=("l.1", "l.2"))
        browsers_end = max(rec.at("end", c) for c in ("p.1", "p.2", "b.1", "b.2"))
        self.assertGreater(min(rec.at("start", c) for c in ("l.1", "l.2")), browsers_end)
        self.assertGreater(rec.at("start", "b.1"), max(rec.at("end", c) for c in ("p.1", "p.2")))   # pool, then chain
        self.assertGreater(rec.at("start", "b.2"), rec.at("end", "b.1"))

    def test_the_platform_chain_follows_the_parallel_pass_one_at_a_time(self):
        rec, _ = self.run_cmd(3)
        self.assertGreater(rec.at("start", "v.1"), max(rec.at("end", c) for c in ("par.1", "par.2")))
        self.assertGreater(rec.at("start", "v.2"), rec.at("end", "v.1"))
        last = max(rec.at("end", c) for c in self.EVERY if not c.startswith("solo"))
        for solo in ("solo.1", "solo.2"):
            self.assertGreater(rec.at("start", solo), last)

    def test_browsers_that_cannot_be_held_run_after_the_others_with_nothing_beside_them(self):
        rec, holds = self.run_cmd(3, hold_raises=Skip("no operator credential"))
        self.assertEqual(holds, [])
        self.assert_alone(rec, "p.1", "p.2", "b.1", "b.2", "l.1", "l.2", "solo.1", "solo.2")

    def test_without_a_pool_the_serial_checks_run_one_at_a_time_as_before(self):
        rec, holds = self.run_cmd(1)
        self.assertEqual(holds, [])
        serial = [e for e in rec.log if e[0] == "start" and not e[1].startswith("par")]
        self.assertEqual([e[1] for e in serial],
                         ["p.1", "p.2", "b.1", "b.2", "l.1", "l.2", "v.1", "v.2", "solo.1", "solo.2"])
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
