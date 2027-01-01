#!/usr/bin/env python3
"""giga eval: does Platinum work, and how fast does every kind of start feel.

  python3 verify/giga/giga.py list
  python3 verify/giga/giga.py run --target bench [--only correctness|perf] [--category integrity,startkind] [--check id,...]
  python3 verify/giga/giga.py run --target prod --cost light --out /var/lib/giga/results.jsonl
  python3 verify/giga/giga.py summary --in results.jsonl [--json summary.json]
  python3 verify/giga/giga.py report --in results.jsonl --target dev [--run R] [--json f] [--flaky-out f]
  python3 verify/giga/giga.py devwatch --target dev      (per-deploy regression run; giga-devwatch.timer)
  python3 verify/giga/giga.py targets-check              (live targets.json vs deploy/targets.json)

Every check is in checks_*.py (see core.py for the contract). A run writes one
JSON line per check (status pass|fail|skip|error, timings, metrics) plus a run
header; `summary` folds the latest run per target into a pass matrix and the
start-kind latency table the panel shows. Exit 1 for any failed/error check,
including load/perf checks; exit 2 when the requested work was not proven.
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import contextlib
import glob
import importlib
import itertools
import json
import os
import queue
import sys
import time
import uuid

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import core  # noqa: E402


def load_checks():
    for path in sorted(glob.glob(os.path.join(os.path.dirname(os.path.abspath(__file__)), "checks_*.py"))):
        importlib.import_module(os.path.basename(path)[:-3])
    return core.REGISTRY


def select(reg, a, target, required_ids=None):
    out = []
    candidates = (reg[cid] for cid in required_ids) if required_ids is not None else reg.values()
    for c in candidates:
        if a.only and c.kind != a.only:
            continue
        if a.category and c.category not in a.category.split(","):
            continue
        if a.check and c.id not in a.check.split(","):
            continue
        # --exclude / --match take comma lists of id substrings, the way the bench routes checks that
        # need lane org B (FEATURE_ORG_CHECKS): its light proof runs the suite on the main lane org
        # with --exclude, then those checks on org B with --match. 2026-11-15: #3260's
        # account.capacity_refusal_hides_hosts needs GPU access, which no prod org (and so not the main
        # lane org) has, and failed every PR's light suite.
        if getattr(a, "exclude", None) and any(k and k in c.id for k in a.exclude.split(",")):
            continue
        if getattr(a, "match", None) and not any(k and k in c.id for k in a.match.split(",")):
            continue
        allowed = a.cost.split(",") if a.cost else list(target.allow)
        if c.cost not in allowed:
            continue
        # A check that needs its target set up for it (Check.requires_meta) is not selected until the target's meta
        # names every key: not a Skip, which a release gate counts against the release.
        meta = getattr(target, "meta", None) or {}
        if any(not meta.get(k) for k in getattr(c, "requires_meta", ())):
            continue
        out.append(c)
    return out


def _feature_ids(values):
    if not values:
        return []
    result = []
    for value in values:
        parts = value.split(",")
        if any(not part.strip() for part in parts):
            raise ValueError("feature IDs must not be empty")
        result.extend(part.strip() for part in parts)
    return result


def catalog_selection(feature_ids):
    import benchmark_catalog
    from loadlab_scenarios import scenario_presets
    return benchmark_catalog.resolve(feature_ids, checks=load_checks(), scenarios=scenario_presets())


def cmd_benchmark(a):
    """Definitions are local; live proofs reference only server-stored run IDs."""
    try:
        if a.action == "plan":
            import benchmark_plan
            result = benchmark_plan.plan(_feature_ids(a.features))
            import dynamic_cases
            result["native"]["case_definitions"] = dynamic_cases.catalog()
        elif a.action == "variation":
            import loadlab_variations
            result = loadlab_variations.get_variation(a.id)
            if result is None:
                raise ValueError("unknown variation: " + a.id)
        else:
            runs = a.reference_run if a.action == "pin" else a.candidate_run
            if len(runs) != 8 or len(set(runs)) != 8 or any(
                not run or run.strip() != run for run in runs
            ):
                raise ValueError("a complete cohort requires exactly eight distinct stored run IDs")
            import re
            if a.action == "pin":
                if not re.fullmatch(r"sha256:[0-9a-f]{64}", a.candidate_runtime_identity):
                    raise ValueError("candidate runtime identity must be a complete sha256 pin")
                features = _feature_ids(a.feature)
                # Resolve all refs locally before sending a compact authoritative request.
                catalog_selection(features)
                body = {"reference_run_ids": runs,
                        "candidate_runtime_identity": a.candidate_runtime_identity,
                        "feature_ids": features}
                endpoint = "/benchmark/pins"
            else:
                if not a.pin_id.strip() or a.pin_id.strip() != a.pin_id:
                    raise ValueError("pin ID must name a stored pin")
                if not re.fullmatch(r"(?:sha256:)?[0-9a-f]{64}", a.manifest_sha256):
                    raise ValueError("manifest authority must be a complete sha256")
                body = {"pin_id": a.pin_id, "manifest_sha256": a.manifest_sha256,
                        "candidate_run_ids": runs}
                endpoint = "/benchmark/decisions"
            from deploy import loadlab_nightly
            result = loadlab_nightly.call("POST", endpoint, body)
        print(json.dumps(result, indent=2))
        return 0
    except (ValueError, KeyError) as exc:
        print(f"Invalid benchmark request: {exc}", file=sys.stderr)
        return 2
    except Exception as exc:
        # A lost response is not permission to replay a pin or decision write.
        print(f"Benchmark request failed (not retried; inspect stored authority before resubmitting): "
              f"{type(exc).__name__}: {exc}", file=sys.stderr)
        return 2


def cmd_catalog(a):
    """Credential-free definitions/resolution/planning, not a run receipt."""
    import benchmark_catalog
    try:
        if a.action == "describe":
            result = benchmark_catalog.describe()
        else:
            result = catalog_selection(_feature_ids([*a.features, *(a.feature or [])]))
            if a.action == "plan":
                reg = load_checks()
                # No target is loaded: absent --cost means no cost narrowing in a
                # definition plan, not permission to execute against any target.
                target = type("CatalogPlan", (), {"allow": ("light", "heavy", "destructive")})()
                selected = select(reg, a, target, result["check_ids"])
                allowed = {c.id for c in selected}
                result = {**result, "selected_check_ids": [c.id for c in selected],
                          "excluded_checks": [{"id": cid, "reason": "excluded by kind/category/cost filters or target meta"}
                                              for cid in result["check_ids"] if cid not in allowed],
                          "execution_scope": "Giga checks only; suite refs require tests/test.ts resolution",
                          "target_safety": "not evaluated; run retains target, fixture and budget gates",
                          "certification": "not executed"}
        print(json.dumps(result, indent=2))
        return 0
    except ValueError as exc:
        print(f"Invalid catalog selection: {exc}", file=sys.stderr)
        return 2


def cmd_run(a):
    feature_values = getattr(a, "feature", None)
    if feature_values and a.check:
        print("No valid run: --check and --feature conflict", file=sys.stderr)
        return 2
    selection = None
    if feature_values:
        try:
            selection = catalog_selection(_feature_ids(feature_values))
        except ValueError as exc:
            print(f"No valid run: {exc}", file=sys.stderr)
            return 2
    reg = load_checks()
    target = core.Target.load(a.target)
    if a.max_sandboxes is not None:
        target.run_budget = a.max_sandboxes
    checks = select(reg, a, target, selection["check_ids"] if selection else None)
    requested = set(selection["check_ids"]) if selection else {x.strip() for x in (a.check or "").split(",") if x.strip()}
    omitted = requested - {c.id for c in checks}
    if omitted or not checks:
        print("No valid run: " + ("requested checks unknown or excluded by filters/cost/target meta: "
                                  + ", ".join(sorted(omitted)) if omitted else "no checks selected"),
              file=sys.stderr)
        if selection:
            print(json.dumps({"benchmark_catalog": selection, "selected_check_ids": [c.id for c in checks],
                              "excluded_checks": sorted(omitted), "certification": "not executed"}),
                  file=sys.stderr)
        return 2
    run_id = time.strftime("%Y%m%dT%H%M%S", time.gmtime()) + "-" + uuid.uuid4().hex[:6]
    label = a.label or target.name
    out = open(a.out, "a") if a.out else None
    header = {"run": run_id, "target": target.name, "label": label, "header": True, "checks": [c.id for c in checks],
              "ts": time.time(), "host": os.uname().nodename, "sha": a.sha or target_version(target)}
    if selection:
        header["benchmark_catalog"] = selection
        header["catalog_execution"] = {"scope": "selected Giga checks only; not full feature or under-load certification",
                                       "required_check_ids": selection["check_ids"], "excluded_checks": []}
    if a.rerun_of:
        header["rerun_of"] = a.rerun_of
    target.version = header["sha"] or ""
    if out:
        out.write(json.dumps(header) + "\n")
        out.flush()
    results = []
    # Correctness checks run in parallel (they are independent and cheap); destructive
    # ones (host-side tricks, fleet-wide accounting) and perf checks run one at a time
    # afterwards so they neither disturb nor measure each other. With --serial-pool N (N > 1), the
    # browser checks run beside the parallel ones and the serial ones proven to share nothing run
    # side by side (correctness); every other one still runs alone.
    corr = [c for c in checks if c.kind == "correctness" and c.cost != "destructive" and not c.serial]
    if getattr(a, "longest_first", None):
        corr = longest_first(corr, a.longest_first)
    serial = [c for c in checks if c.kind == "correctness" and (c.cost == "destructive" or c.serial)]
    perf = [c for c in checks if c.kind == "perf"]
    for r in itertools.chain(correctness(corr, serial, target, run_id, a.parallel, getattr(a, "serial_pool", 1) or 1,
                                         getattr(a, "longest_first", None)),
                             one_at_a_time(perf, target, run_id)):
        r["label"] = label
        results.append(r)
        _emit(r, out)
    if a.series:
        _series(results, a.series)
    failed = [r for r in results if r["status"] in ("fail", "error")]
    print(f"\n{label} run {run_id} ({target.run_created} sandboxes): {sum(r['status'] == 'pass' for r in results)} pass, "
          f"{sum(r['status'] == 'fail' for r in results)} fail, {sum(r['status'] == 'error' for r in results)} error, "
          f"{sum(r['status'] == 'skip' for r in results)} skip")
    if failed:
        return 1
    if not any(r["status"] == "pass" for r in results) or any(
            r["status"] != "pass" and r["check"] in requested for r in results):
        return 2
    return 0


# Serial checks that may share a pool with each other (--serial-pool N), 2026-12-06. A browser check is serial
# because browsers_on() turns the global flags.browsers_enabled on and back off around it, and one check turning it
# off under another broke both. serial_pool() holds the flag on for the whole pool, so each check's browsers_on()
# finds it on and changes nothing. A check is listed only when, read line by line, it also: turns no other global
# flag (display stream, residential targeting, fork_stop_keeps_memory: they change every browser), counts nothing
# org-wide (browsers.cost_* reads the org's running and total browsers), and loads the host on purpose for nothing
# it times (browsers.memory_pressure stays serial). Its lists and totals are scoped to its own run tag, browser or
# external_id. A check not listed here runs alone, as before; a new serial check is not pooled until it is listed.
# Gate 2026-12-06 02:32 (b1cc11a2c): these were 14.3 of the 19.0 serial minutes.
# 2026-12-07: answer_at_restore and the two credentials checks joined, read the same way: each makes and reads only
# its own browser or its own randomly named saved login, sets no flag or org override, and times nothing it asserts.
# files_large_upload joined the same way: its own browser and uploads only, no flag, and its upload time is not asserted.
# 2026-12-14: watch_holds_late_proxy joined: it starves and stops only its own guest's proxy, and asserts no time.
# 2026-12-24: handoff_drive joined, read the same way: its own browser and its own handoff only, no flag, no asserted time.
# The other serial browser checks stay out of the pool: each sets an org override or global config (action_speed, captcha_*,
# exit_race*, instant_release, proxy_saver, proxy_targeting, warm_pool*, live_display, pause_keeps_tabs), reads the
# org's totals (cost_*), asserts a time a neighbour skews (restart_on_request, memory_pressure), or needs two of its
# own creates restored from one host's image (humanoid_day); resume_twice (passes only with fork_stop_keeps_memory
# off) and proxy_targeting_contract name a global flag, which test_serial_pool's guard refuses in a listed check.
SERIAL_POOL_SAFE = frozenset({
    "browsers.recovers_when_stuck", "browsers.profile_exclusive", "browsers.profile_external_id",
    "browsers.live_image_randomness", "browsers.live_image", "browsers.restricted_cdp", "browsers.restricted_cdp_contract",
    "browsers.files", "browsers.files_contract", "browsers.large_screenshot", "browsers.solve_captchas", "browsers.fence",
    "browsers.browser_use_adapter", "browsers.recording_viewport", "browsers.recording_contract", "browsers.profile_persist",
    "browsers.profile_persist_contract", "browsers.live_links", "browsers.live_links_contract", "browsers.platform_pin",
    "browsers.platform_pin_contract", "browsers.proxy", "browsers.events", "browsers.full_profile",
    "browsers.full_profile_archive", "browsers.lifecycle", "browsers.live_allowed_origins", "browsers.live_origins_contract",
    "browsers.live_view_signals", "browsers.start_page_focus_and_mouse", "browsers.start_url_guarded_save",
    "browsers.start_url_contract", "browsers.restore_wake_list", "browsers.console_events", "browsers.extensions",
    "browsers.survive", "browsers.profiles", "browsers.tenancy", "browsers.profile_tenancy", "browsers.web_bot_auth",
    "browsers.web_bot_auth_own_key", "browsers.signing_keys", "browsers.camouflage_wave4", "browsers.camouflage_page",
    "browsers.restored_start", "browsers.root_no_barrier", "browsers.answer_at_restore", "browsers.credentials_contract",
    "browsers.credentials_login", "browsers.files_large_upload", "browsers.watch_holds_late_proxy", "browsers.handoff_drive",
})

# Serial browser checks that run at the same time as each other and beside no other browser check, 2026-12-14. Each
# turns one launch switch of every browser the org creates (browserBackForwardCache, browserLeanLaunch,
# browserUnlocked): a browser with one takes no live image (image.ts LIST_STEP_ENVS), which other browser checks
# assert. The three are list steps, which "compose, in any order" (image.ts listStep); each check reads only its own
# switch, and the override PATCH merges one field under a lock. About 120 of each one's 130 s waits for the config.
SERIAL_LAUNCH_TOGETHER = frozenset({"browsers.bfcache", "browsers.lean_launch", "browsers.unlocked"})


def serial_pool(checks, target, run_id, width, walls_path=None):
    """The pooled serial checks, `width` at a time, with browsers switched on once for all of them.

    Checks of one module run one after another in a chain (they may share module state); chains start longest
    first by walls_path (a past run's output), else in registry order. Yields each result as it finishes."""
    cb = importlib.import_module("checks_browsers")
    chains = {}
    for c in checks:
        chains.setdefault(getattr(c.fn, "__module__", c.id), []).append(c)
    order = list(chains.values())
    walls = past_walls(walls_path) if walls_path else None
    if walls is not None:
        # A chain the file does not know goes first, as in longest_first.
        order.sort(key=lambda ch: -sum(walls.get(c.id, float("inf")) for c in ch))
    # A real check context (core.Ctx: req, note, t), not a stand-in: the first gate with the pool (861bcd04b,
    # 2026-12-06) died on `'Target' object has no attribute 'req'` and none of the 69 pooled checks ran.
    hold_ctx = core.Ctx(target, run_id)
    hold = cb.browsers_on(hold_ctx)
    try:
        hold.__enter__()
    except (core.Skip, core.Fail) as e:
        # No hold (no operator credential, or the namespace never opened): every check runs alone, as before,
        # and reports for itself.
        print(f"[serial-pool] browsers not held ({e}): the {len(checks)} checks run one at a time", flush=True)
        for c in checks:
            yield core.run_check(c, target, run_id)
        return
    for n in hold_ctx.notes:
        print(f"[serial-pool] {n}", flush=True)
    print(f"[serial-pool] {len(checks)} checks in {len(order)} chains, {width} at a time, browsers held on", flush=True)
    try:
        with cf.ThreadPoolExecutor(max(1, width)) as ex:
            futs = [ex.submit(lambda ch=ch: [core.run_check(c, target, run_id) for c in ch]) for ch in order]
            for f in cf.as_completed(futs):
                yield from f.result()
    finally:
        hold.__exit__(None, None, None)


# Serial checks that run in chains (--serial-pool N > 1), 2026-12-07, widened 2026-12-14. A chain runs its checks one at
# a time in registry order, so nothing in it meets another check of its own kind; a serial check in no list runs
# alone at the end. A check is listed only when, read line by line, nothing it switches, counts or loads is touched by
# what runs beside its chain (browser_side and other_side below), and it asserts no time a neighbour skews (its bounds
# are liveness, many times what it measures):
# - browsers: each turns flags.browsers_enabled on and off around itself and may set a switch read only for a browser
#   (test_serial_pool BROWSER_ONLY_KEYS and BROWSER_ONLY_OVERRIDES name them all). cost_guardrails asks only for at
#   least one running browser; the warm-pool checks and prefer_hosts read the org's browsers, which is why no other
#   browser check runs beside the chain. Bounds: a click within 40-60 s, a pool claim within 240 s.
# - platform: no browser but srso_org_override's own (the hold covers it). Its switches are read for plain sandboxes
#   and the org's own templates only (PLATFORM_KEYS, PLATFORM_OVERRIDES); the volume checks hold gutil.VOLUME_LOCK and
#   move a sandbox that lands on the wrong host (checks_sharedfs _place). Bounds: a write visible in 10 s (5 ms
#   measured), trees agree in 30 s, a run's exec far inside the API's ~85 s cut.
# Alone, by what each holds: deliberate host load or a time a neighbour skews (browsers.memory_pressure,
# instant_release, restart_on_request, captcha_wait_ends_on_checkbox's 4.5 s, captcha_solve_seen_at_once's 1.8 s,
# captcha_turnstile_at_detection's 1.5 s, live_display's 1.5 s, fresh_*'s settle windows, volume.shared.small_fsyncs_
# and bulk_writes_read_back's writers, template.delete_during_materialize's aimed window, capacity.org_ram_overcommit,
# startkind.*under_host_load, placement.*burst*, template.stateful_burst_restore); browser templates recaptured under
# every browser (proxy_prestart, dense_template_clone); two creates restored from one host's image (humanoid_day);
# what every create of the org reads (browsers.vcpu4's caps, sandbox.org_default_pool, sandbox.warm_pool_claim, sandbox.warm_pool_batch_claim,
# browsers.region_default's placement.regions); the org's exact totals (sandbox.delete_answer_frees_pool); the org
# write limiter (sandbox.delete_*_tail_burst, compat.own_clients_core_flow, workers.*); compat's own browser flags.
# Gates of 2026-12-13 (six): the heavy run took 60-63 min, 40 of them one check at a time, 59 checks in no list.
SERIAL_CHAINS = {
    "browsers": frozenset({
        "browsers.resume_twice", "browsers.pause_keeps_tabs", "browsers.proxy_targeting", "browsers.action_speed",
        "browsers.action_speed_contexts", "browsers.reduced_motion",
        "browsers.proxy_saver", "browsers.block_ads", "browsers.captcha_challenge_click", "browsers.captcha_widget_click",
        "browsers.captcha_turnstile_render", "browsers.cost_guardrails", "browsers.exit_race", "mcp.browser_tools",
        "mcp.browser_captcha", "browsers.warm_pool", "browsers.warm_pool_fast_claim", "browsers.warm_pool_fallback_floor",
        "browsers.prefer_hosts", "browsers.exit_quality_create", "browsers.fast_cdp_connect", "browsers.fit_window",
        "browsers.live_clipboard_paste", "browsers.platform_auto", "browsers.captcha_datadome_slide",
        "browsers.captcha_recaptcha_token_waits_for_field", "browsers.captcha_solve_survives_reload",
        "browsers.recover_ladder", "browsers.recover_cloudflare", "browsers.recover_perimeterx",
        "browsers.captcha_hedged_solve",
    }),
    "platform": frozenset({
        "volume.drive_to_shared.live", "snapshot.memory_clone_processes_survive", "snapshot.memory_fork_running_source",
        "volume.shared.cross_host_visibility", "volume.shared.concurrent_files_tree_hash", "volume.shared.same_file_race",
        "volume.shared.persists_stop_start", "volume.shared.private_cap_ignores_shared",
        "volume.shared.xattrs_listing_and_cross_host_rm", "volume.shared.sqlite_two_hosts",
        "template.stateful_stop_keeps_memory", "template.stateful_compact_rootfs", "template.stateful_compact_only_rootfs",
        "sandbox.restore_attach_fast", "sandbox.l2_bind_group_commit", "sandbox.meter_bind_group_commit",
        "template.stateful_page_cache_warm",
        "sandbox.inline_stateful", "guest.srso_org_override", "agents.session_roundtrip",
        "agents.session_fork", "agents.secret_on_own_host",
    }),
}
SERIAL_CHAIN_OF = {cid: name for name, ids in SERIAL_CHAINS.items() for cid in ids}


def serial_plan(serial, width):
    """(pooled, launch, chained, alone) of the serial checks, each in registry order. Without a pool (width 1, the
    default) every one is alone, as before; a check in no list is always alone."""
    if width <= 1:
        return [], [], [], list(serial)
    pooled = [c for c in serial if c.id in SERIAL_POOL_SAFE]
    launch = [c for c in serial if c.id in SERIAL_LAUNCH_TOGETHER]
    chained = [c for c in serial if c.id in SERIAL_CHAIN_OF]
    listed = SERIAL_POOL_SAFE | SERIAL_LAUNCH_TOGETHER | set(SERIAL_CHAIN_OF)
    return pooled, launch, chained, [c for c in serial if c.id not in listed]


def beside(*lanes):
    """Iterators of results, each on its own thread; yields a result as its check finishes, so the run's output keeps up.
    An error of the runner itself (a check's own is its result) is raised once every lane has ended."""
    done = queue.Queue()

    def run(lane):
        try:
            for r in lane:
                done.put(r)
        finally:
            done.put(None)  # this lane is over, whatever happened

    if not lanes:
        return
    with cf.ThreadPoolExecutor(len(lanes)) as ex:
        futs = [ex.submit(run, lane) for lane in lanes]
        left = len(futs)
        while left:
            r = done.get()
            if r is None:
                left -= 1
            else:
                yield r
        for f in futs:
            f.result()


def one_at_a_time(checks, target, run_id):
    for c in checks:
        yield core.run_check(c, target, run_id)


def needs_apps(c):
    """Whether this check has Apps switched on for it (checks_apps.apps_on)."""
    return c.id.startswith("apps.") and hasattr(sys.modules.get(c.fn.__module__), "apps_on")


def with_apps_on(checks, target, run_id):
    """The checks that need Apps, one at a time, with Apps switched on once for all of them, 2026-12-27: turning it on
    takes 45 s, and the 59 checks of a gate did it each for itself (44 of their 66 min). The first that needs it does
    it, as it does when it runs alone, and fails if it cannot; where all of them Skip before that, nothing waits. If Apps
    cannot be put back the last check fails."""
    if not checks:
        return
    try:
        with importlib.import_module("checks_apps").kept_on():
            yield from one_at_a_time(checks[:-1], target, run_id)
            last = core.run_check(checks[-1], target, run_id)
    except core.Fail as e:
        last = {**last, "status": "fail", "detail": " | ".join(filter(None, (last["detail"], str(e))))}
    yield last


def at_once(checks, width, target, run_id):
    with cf.ThreadPoolExecutor(max(1, width)) as ex:
        yield from ex.map(lambda c: core.run_check(c, target, run_id), checks)


def serial_chains(checks, target, run_id):
    """The chained serial checks: each chain of SERIAL_CHAINS one check at a time, the chains side by side."""
    chains = {}
    for c in checks:
        chains.setdefault(SERIAL_CHAIN_OF[c.id], []).append(c)
    if chains:
        print("[serial-chains] " + " beside ".join(f"{k} ({len(v)})" for k, v in chains.items()), flush=True)
    yield from beside(*(one_at_a_time(ch, target, run_id) for ch in chains.values()))


@contextlib.contextmanager
def browsers_held(target, run_id):
    """Browsers switched on for everything inside; yields whether they are. A check's own browsers_on then finds them on
    and changes nothing, so none can switch them off under another."""
    hold = importlib.import_module("checks_browsers").browsers_on(core.Ctx(target, run_id))
    try:
        hold.__enter__()
    except (core.Skip, core.Fail) as e:
        print(f"[side-by-side] browsers not held ({e}): the browser checks wait for the parallel ones", flush=True)
        yield False
        return
    try:
        yield True
    finally:
        hold.__exit__(None, None, None)


def correctness(corr, serial, target, run_id, parallel, width, walls=None):
    """Every correctness check once. Width 1: the parallel checks, then each serial one alone. Wider: the browser side
    (the pool, the browsers chain, then the launch checks together) beside the other side (the parallel checks, then the
    platform chain), because no parallel check reaches a browser (test_serial_pool) and what the browser side switches
    is read for browsers only; then the rest, alone, those that need Apps at the end."""
    pooled, launch, chained, alone = serial_plan(serial, width)
    chain = lambda name: [c for c in chained if SERIAL_CHAIN_OF[c.id] == name]

    def browser_side():
        if pooled:
            yield from serial_pool(pooled, target, run_id, width, walls)
        yield from serial_chains(chain("browsers"), target, run_id)
        yield from at_once(launch, len(launch), target, run_id)

    def other_side():
        yield from at_once(corr, parallel, target, run_id)
        yield from serial_chains([c for c in chained if SERIAL_CHAIN_OF[c.id] != "browsers"], target, run_id)

    held = False
    if pooled or launch or chain("browsers"):
        with browsers_held(target, run_id) as held:
            if held:
                print(f"[side-by-side] {len(pooled) + len(launch) + len(chain('browsers'))} browser checks beside "
                      f"{len(corr) + len(chained) - len(chain('browsers'))} others", flush=True)
                yield from beside(browser_side(), other_side())
    if not held:
        yield from other_side()
        if pooled:
            yield from serial_pool(pooled, target, run_id, width, walls)
        yield from one_at_a_time(chain("browsers") + launch, target, run_id)
    # Apps last: nothing else runs while it is on.
    yield from one_at_a_time([c for c in alone if not needs_apps(c)], target, run_id)
    yield from with_apps_on([c for c in alone if needs_apps(c)], target, run_id)


def longest_first(checks, path):
    """The parallel checks ordered by a past run's wall time, longest first, so the pool never starts its longest
    check last. A check the file does not name goes first (a new check may be long); an unreadable file keeps the
    order. 2026-11-13, six lane full runs: 98 heavy checks, about 40 min of work, finished 4-wide in 11.6-11.9 min in
    registry order and would in 9.9-10.1 min longest-first, the floor (billing.usage_tracks_a_run alone is 281 s)."""
    walls = past_walls(path)
    if walls is None:
        return checks
    return sorted(checks, key=lambda c: -walls.get(c.id, float("inf")))


def past_walls(path):
    """{check id: its longest wall_ms} in a past run's output; None when the file cannot be read."""
    walls = {}
    try:
        with open(path) as fh:
            for line in fh:
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if isinstance(r, dict) and isinstance(r.get("check"), str) and isinstance(r.get("wall_ms"), (int, float)):
                    walls[r["check"]] = max(walls.get(r["check"], 0), r["wall_ms"])
    except OSError:
        return None
    return walls


def _series(results, path):
    """One compact row per check: what the time series, the panel and the perf alert read.
    t = {timing: [ms, ...]} exactly as the check recorded them."""
    with open(path, "a") as fh:
        for r in results:
            fh.write(json.dumps({"ts": round(r["ts"]), "run": r["run"], "target": r["target"], "label": r.get("label"),
                                 "check": r["check"], "category": r["category"], "kind": r["kind"],
                                 "status": r["status"], "wall_ms": r["wall_ms"], "sandboxes": r["sandboxes"],
                                 "t": r["timings"], "rate_limited": r.get("rate_limited")}) + "\n")


def _pct(v, q):
    v = sorted(v)
    return v[min(len(v) - 1, int(q * (len(v) - 1) + 0.5))]


def series_stats(path, hours=24, base_days=7):
    """Per timing key over the last `hours`: n, p50, p90, and the base_days median of each run's
    worst sample (the perf alert's baseline). Only passing checks count: a failed resume is not
    a fast or slow resume, it is a broken one."""
    now = time.time()
    rows = []
    for line in open(path):
        try:
            r = json.loads(line)
        except ValueError:
            continue
        if r.get("status") == "pass" and now - r["ts"] <= base_days * 86400:
            rows.append(r)
    out = {}
    for r in rows:
        for k, v in (r.get("t") or {}).items():
            if not v:
                continue
            e = out.setdefault(k, {"recent": [], "runs": []})
            if now - r["ts"] <= hours * 3600:
                e["recent"].extend(v)
            e["runs"].append(max(v))
    stats = {}
    for k, e in out.items():
        if not e["recent"]:
            continue
        stats[k] = {"n": len(e["recent"]), "p50": _pct(e["recent"], 0.5), "p90": _pct(e["recent"], 0.9),
                    "max": max(e["recent"]), "base_runs": len(e["runs"]), "base_median": _pct(e["runs"], 0.5)}
    return {"ts": now, "hours": hours, "base_days": base_days, "timings": stats}


def _emit(r, out):
    mark = {"pass": "PASS", "fail": "FAIL", "skip": "skip", "error": "ERR "}[r["status"]]
    t = " ".join(f"{k}={min(v) if len(v) == 1 else sorted(v)[len(v) // 2]:.0f}ms" for k, v in r["timings"].items())
    print(f"{mark} {r['check']:42s} {r['wall_ms'] / 1000:6.1f}s {t[:90]}  {r['detail'][:120] if r['status'] != 'pass' else ''}",
          flush=True)
    if out:
        out.write(json.dumps(r) + "\n")
        out.flush()


def cmd_summary(a):
    rows = [json.loads(x) for x in open(a.inp) if x.strip()]
    # One column per label (a target can run several sets: prod's 15-min pulse and hourly journey).
    lab = lambda r: r.get("label") or r["target"]  # noqa: E731
    latest = {}
    for r in rows:
        if r.get("header"):
            latest[lab(r)] = r["run"]
    per_target = {}
    for r in rows:
        if r.get("header") or latest.get(lab(r)) != r["run"]:
            continue
        per_target.setdefault(lab(r), []).append(r)
    summ = {"ts": time.time(), "targets": {}}
    for tgt, rs in per_target.items():
        starts = {}
        for r in rs:
            if r["category"] == "startkind" and r["status"] == "pass":
                for k, v in r["timings"].items():
                    starts.setdefault(k, []).extend(v)
        summ["targets"][tgt] = {
            "run": latest[tgt],
            "pass": sum(r["status"] == "pass" for r in rs), "fail": sum(r["status"] == "fail" for r in rs),
            "error": sum(r["status"] == "error" for r in rs), "skip": sum(r["status"] == "skip" for r in rs),
            "failed": [{"check": r["check"], "detail": r["detail"][:300]} for r in rs if r["status"] in ("fail", "error")],
            "checks": {r["check"]: {"status": r["status"], "category": r["category"], "kind": r["kind"],
                                    "timings": {k: sorted(v)[len(v) // 2] for k, v in r["timings"].items() if v}} for r in rs},
            "start_kinds": {k: {"n": len(v), "p50": sorted(v)[len(v) // 2], "p90": sorted(v)[int(0.9 * (len(v) - 1))],
                                "max": max(v)} for k, v in starts.items()},
        }
    if a.series and os.path.exists(a.series):
        summ["prod_series"] = series_stats(a.series)
    print(json.dumps(summ, indent=1)[:4000])
    if a.json:
        json.dump(summ, open(a.json, "w"))


def load_openapi(src):
    import urllib.request
    if src.startswith("http"):  # Cloudflare answers 403 to urllib's default User-Agent
        raw = urllib.request.urlopen(urllib.request.Request(src, headers={"User-Agent": "giga-eval/1"}), timeout=30).read()
    else:
        raw = open(src, "rb").read()
    return json.loads(raw)


def operations(spec, skip_tags=("internal",)):
    """[(tag, METHOD, template, regex)] for every operation outside skip_tags, most specific first."""
    import re
    ops = []
    for path, item in spec.get("paths", {}).items():
        for m, op in item.items():
            if m.lower() not in ("get", "post", "put", "patch", "delete"):
                continue
            tag = (op.get("tags") or ["untagged"])[0]
            if tag in skip_tags:
                continue
            rx = re.compile("^" + re.sub(r"\\{[^/]+?\\}", "[^/]+", re.escape(path)) + "$")
            ops.append((tag, m.upper(), path, rx))
    ops.sort(key=lambda o: (o[2].count("{"), -len(o[2])))  # literal segments beat parameters
    return ops


def cmd_coverage(a):
    """Which operations of the public API did a run exercise, and did a PASSING check do it?"""
    spec = load_openapi(a.openapi)
    skip = tuple(t for t in ("internal", "admin") if t not in (a.include or "").split(","))
    ops = operations(spec, skip)
    rows = [json.loads(x) for x in open(a.inp) if x.strip()]
    runs = {r["run"] for r in rows if r.get("header") and (not a.target or r["target"] == a.target)}
    if a.latest and runs:
        runs = {max(runs)}
    hit, hit_pass = {}, {}
    for r in rows:
        if r.get("header") or r.get("run") not in runs:
            continue
        for call in r.get("calls", []):
            m, p, code = call.split(" ", 2)
            for tag, om, tpl, rx in ops:
                if om == m and rx.match(p):
                    key = f"{om} {tpl}"
                    hit.setdefault(key, set()).add(r["check"])
                    if r["status"] == "pass":
                        hit_pass.setdefault(key, set()).add(r["check"])
                    break
    by_tag = {}
    for tag, om, tpl, _ in ops:
        key = f"{om} {tpl}"
        t = by_tag.setdefault(tag, {"total": 0, "exercised": 0, "passing": 0, "uncovered": []})
        t["total"] += 1
        t["exercised"] += key in hit
        t["passing"] += key in hit_pass
        if key not in hit_pass:
            t["uncovered"].append(key)
    total = sum(t["total"] for t in by_tag.values())
    passing = sum(t["passing"] for t in by_tag.values())
    print(f"coverage of {total} public operations: {passing} exercised by a passing check ({100 * passing / max(total, 1):.0f}%)")
    for tag, t in sorted(by_tag.items(), key=lambda kv: -kv[1]["total"]):
        print(f"  {tag:12s} {t['passing']:3d}/{t['total']:<3d} passing   {t['exercised'] - t['passing']:2d} exercised-but-failing")
    out = {"ts": time.time(), "total": total, "passing": passing, "by_tag": by_tag,
           "checks_per_op": {k: sorted(v) for k, v in hit_pass.items()}}
    if a.json:
        json.dump(out, open(a.json, "w"), indent=1)


def target_version(target, reads=1):
    """The deployed source version the target's API reports at GET / ("git:<sha12>"), or None.
    reads > 1 asks that many times and answers only when all agree (a blue-green swap in flight)."""
    import urllib.request
    seen = set()
    for _ in range(reads):
        try:
            req = urllib.request.Request(target.api + "/", headers={"User-Agent": "giga-eval/1"})
            with urllib.request.urlopen(req, timeout=15) as r:
                body = json.loads(r.read() or b"{}")
            seen.add(body.get("sourceVersion") or body.get("version"))
        except Exception:  # noqa: BLE001 — an unreachable target has no version
            seen.add(None)
        if reads > 1:
            time.sleep(2)
    return seen.pop() if len(seen) == 1 else None


def _ops(src):
    try:
        return operations(load_openapi(src), ("internal", "admin"))  # the public surface, as `coverage` counts it
    except Exception as e:  # noqa: BLE001 — coverage is optional in a report
        print(f"(no coverage: {e})", file=sys.stderr)
        return None


def cmd_report(a):
    """Scorecard of one run of a target, its diff against earlier results, and the flaky list."""
    import report
    runs = report.runs_of(report.load_rows(a.inp), a.target)
    if not runs:
        print(f"no runs of {a.target} in {a.inp}")
        return 2
    ids = [r for r, _ in runs]
    rid = a.run or ids[-1]
    if rid not in ids:
        print(f"run {rid} not found; latest runs: {ids[-5:]}")
        return 2
    fl = report.flaky(runs, upto=rid)
    d = report.diff(runs, rid, fl)
    card = report.scorecard(rid, dict(runs)[rid], _ops(a.openapi) if a.openapi else None)
    print(report.text(card, d, fl))
    if a.json:
        _write_json(a.json, {"ts": time.time(), "scorecard": card, "diff": d, "flaky": fl})
    if a.flaky_out:
        _write_json(a.flaky_out, {"ts": time.time(), "target": a.target, "window": report.FLAKY_WINDOW,
                                  "min_flips": report.FLAKY_FLIPS, "checks": report.flaky(runs)})
    return 1 if d["regression"] else 0


def _write_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(obj, fh, indent=1)
    os.replace(tmp, path)


def cmd_targets_check(a):
    """Drift between the live targets.json and the committed deploy/targets.json (no secrets in either)."""
    here = os.path.dirname(os.path.abspath(__file__))
    live_p = a.live or os.environ.get("GIGA_TARGETS", os.path.join(here, "targets.json"))
    committed_p = a.committed or os.path.join(here, "deploy", "targets.json")
    live, committed = json.load(open(live_p)), json.load(open(committed_p))
    drift = []

    def walk(x, y, path):
        if isinstance(x, dict) and isinstance(y, dict):
            for k in sorted(set(x) | set(y)):
                if k not in y:
                    drift.append(f"{path}{k}: only live = {json.dumps(x[k])[:120]}")
                elif k not in x:
                    drift.append(f"{path}{k}: only committed = {json.dumps(y[k])[:120]}")
                else:
                    walk(x[k], y[k], f"{path}{k}.")
        elif x != y:
            drift.append(f"{path[:-1]}: live {json.dumps(x)[:80]} != committed {json.dumps(y)[:80]}")
    walk(live, committed, "")
    print(f"targets drift {live_p} vs {committed_p}: " + ("none" if not drift else f"{len(drift)}"))
    for line in drift:
        print("  " + line)
    return 1 if drift else 0


def cmd_version(a):
    v = target_version(core.Target.load(a.target), reads=3)
    print(v or "")
    return 0 if v else 1


DEVWATCH_STATE = "/var/lib/giga/dev-watch.state.json"
DEVWATCH_OUT = "/var/lib/giga/dev-regressions.json"
SERVE_DIR = "/var/lib/bench-suite"  # bench-suite-http serves it on :8080 (the panel and `pae status` read there)
REPO = "kortix-ai/platinum"


def cmd_devwatch(a):
    """One pass of the per-deploy regression run: when the target's deployed version changed since the
    last pass, run the eval, retry what newly failed once, diff against the previous version's results,
    publish dev-regressions.json and alert on confirmed (non-flaky) regressions. Run under flock."""
    import subprocess
    import report
    target = core.Target.load(a.target)
    sha = target_version(target, reads=3)
    state = json.load(open(a.state)) if os.path.exists(a.state) else {}
    if not sha:
        print(f"{a.target}: no stable version at {target.api}/ — nothing to do")
        return 0
    if state.get("sha") == sha and not a.force:
        return 0
    # A new CP version means a push to main, which also rolls the Dev HOSTS (deploy-hosts runs beside
    # deploy-cp). Our stop/resume churn during that roll tripped its VM-count gate ("9 -> 0", reported by
    # the CH-roll session 2026-10-18). Wait until the version has been stable for a quiet period first.
    quiet = int(os.environ.get("GIGA_DEVWATCH_QUIET_S", "1500"))
    seen = state.get("pending") or {}
    if seen.get("sha") != sha:
        _write_json(a.state, {**state, "pending": {"sha": sha, "first_seen": time.time()}})
        print(f"{a.target}: {sha} first seen; waiting {quiet}s for its host roll to finish before running")
        return 0
    if time.time() - seen.get("first_seen", 0) < quiet and not a.force:
        return 0
    me = os.path.abspath(__file__)
    log = open(a.log, "a")
    log.write(f"\n==== {time.strftime('%Y-%m-%d %H:%M:%S UTC', time.gmtime())} {a.target} {state.get('sha')} -> {sha}\n")
    log.flush()
    timed_out = False
    env = dict(os.environ)
    extra_s = 0
    if a.continuity:  # the reduced continuity matrix (CONTINUITY.md) rides in the same run, after the checks
        env.update(GIGA_CONTINUITY="1", GIGA_CONT_ROWS=os.environ.get("GIGA_CONT_ROWS", "W1,W5,W6,W7,W8"),
                   GIGA_CONT_COLS=os.environ.get("GIGA_CONT_COLS", "C1,C2,C6"),
                   GIGA_CONT_REPS=os.environ.get("GIGA_CONT_REPS", "3"),
                   GIGA_CONT_SLICE_S=os.environ.get("GIGA_CONT_SLICE_S", "20"))
        extra_s = 1500
    try:
        subprocess.run([sys.executable, "-u", me, "run", "--target", a.target, "--cost", a.cost, "--sha", sha,
                        "--out", a.out], stdout=log, stderr=subprocess.STDOUT, timeout=a.timeout + extra_s, env=env)
    except subprocess.TimeoutExpired:
        timed_out = True
    runs = report.runs_of(report.load_rows([a.out]), a.target)
    mine = [rid for rid, e in runs if (e["header"] or {}).get("sha") == sha]
    if not mine:
        # Recorded, so the timer does not retry this version every 10 min; --force re-runs it.
        msg = f"{a.target} {sha}: the run produced no results (see {a.log})"
        _write_json(a.state, {"sha": sha, "run": None, "ts": time.time(), "error": msg})
        try:
            _write_json(os.path.join(SERVE_DIR, "giga-" + os.path.basename(a.result)),
                        {"ts": time.time(), "target": a.target, "sha_from": state.get("sha"), "sha_to": sha, "error": msg})
        except OSError:
            pass
        print(msg)
        return 1
    rid = mine[-1]
    d = report.diff(runs, rid)
    redo = [i["check"] for i in d["regression"]] + [i["check"] for i in d["new_failing"]]
    redo = [c for c in redo if not c.startswith("continuity.")][:a.max_retry]  # a matrix already repeats every cell
    if redo:  # a failure that passes on an immediate retry is a flake, not a regression
        try:
            subprocess.run([sys.executable, "-u", me, "run", "--target", a.target, "--cost", a.cost, "--sha", sha,
                            "--check", ",".join(redo), "--rerun-of", rid, "--out", a.out],
                           stdout=log, stderr=subprocess.STDOUT, timeout=1200)
        except subprocess.TimeoutExpired:
            pass
        runs = report.runs_of(report.load_rows([a.out]), a.target)
    fl = report.flaky(runs, upto=rid)
    d = report.diff(runs, rid, fl)
    card = report.scorecard(rid, dict(runs)[rid], _ops(a.openapi) if a.openapi else None)
    card["timed_out"] = card.get("timed_out") or timed_out
    sha_from = state.get("sha")
    short = lambda v: (v or "").replace("git:", "")
    res = {"ts": time.time(), "target": a.target, "sha_from": sha_from, "sha_to": sha, "run": rid,
           "against": d["against"],
           "compare": f"https://github.com/{REPO}/compare/{short(sha_from)}...{short(sha)}" if sha_from else None,
           "newly_failing": d["regression"], "newly_passing": d["fixed"], "flaky": d["flaky"],
           "new_failing": d["new_failing"], "known": d["known"], "drift": d["drift"],
           "continuity_worse": d.get("continuity_worse") or [], "continuity_better": d.get("continuity_better") or [],
           "flaky_checks": fl, "scorecard": card}
    _write_json(a.result, res)
    with open(os.path.splitext(a.result)[0] + ".jsonl", "a") as fh:
        fh.write(json.dumps({k: v for k, v in res.items() if k != "scorecard"} | {"counts": card["counts"]}) + "\n")
    try:
        _write_json(os.path.join(SERVE_DIR, "giga-" + os.path.basename(a.result)), res)
    except OSError:
        pass
    print(report.text(card, d, fl))
    # A continuity cell that became interrupted (✓/~ -> ✗) is a regression of a user workflow under load.
    broke = [i for i in (d.get("continuity_worse") or []) if i["now"] == "✗"]
    if (d["regression"] or broke) and not a.no_alert:
        sys.path[:0] = [os.path.dirname(me), os.path.join(os.path.dirname(me), "deploy")]
        import alert
        rng = f"{short(sha_from)[:9] or '?'}..{short(sha)[:9]}"
        for i in broke:
            try:
                code = alert.send(f"giga-eval: continuity {i['cell']} now interrupted on {a.target} {rng}",
                                  tags={"alertKey": f"giga.{a.target}.continuity.{i['cell']}", "severity": "warning",
                                        "target": a.target},
                                  extra={"prev": i["prev"], "reasons": i["reasons"], "run": rid, "compare": res["compare"]})
                print(f"alerted continuity {i['cell']} (HTTP {code})")
            except Exception as e:  # noqa: BLE001
                print(f"alert for continuity {i['cell']} FAILED: {e}")
        for i in d["regression"]:
            try:
                code = alert.send(f"giga-eval: {i['check']} regressed on {a.target} {rng}",
                                  tags={"alertKey": f"giga.{a.target}.{i['check']}", "severity": "warning",
                                        "target": a.target},
                                  extra={"detail": i["detail"], "retry": i.get("retry"), "run": rid,
                                         "compare": res["compare"]})
                print(f"alerted {i['check']} (HTTP {code})")
            except Exception as e:  # noqa: BLE001
                print(f"alert for {i['check']} FAILED: {e}")
    state = {"sha": sha, "run": rid, "ts": time.time(), "regressions": len(d["regression"])}
    _write_json(a.state, state)
    return 0


def _run_age_min(run):
    """Minutes since the UTC timestamp in a run id (20261016T140222-6d378c, ll-20261018T121207-f5c9).
    A run id without one counts as old (a tag giga wrote, of a run long gone). The old parser read
    run[:15], which never parses an ll- id, so every in-flight Load Lab box counted as old."""
    import loadkit as lk
    t0 = lk.run_started(run)
    return 1e9 if t0 is None else (time.time() - t0) / 60


def cmd_sweep(a):
    """Delete sandboxes giga runs left behind, each with its snapshots, in EVERY org giga holds a key for on the target:
    its own key, meta.org_key_files and meta.other_key_file (a Load Lab run spreads its boxes over
    all of them), plus any --key-file. Only boxes that belong to a giga run are touched: tagged
    metadata.giga_run, named after a run id (every Load Lab box is <ll id>-<hex>), or forked from
    one of those (a fork child carries no tag of ours); from the named run, or older than
    --older-min. Never anything else."""
    import loadkit as lk
    target = core.Target.load(a.target)
    path = os.environ.get("GIGA_TARGETS", os.path.join(os.path.dirname(__file__), "targets.json"))
    cfg = json.load(open(path))[a.target]
    keys = [(a.target, cfg["key_file"])] if a.main_only and cfg.get("key_file") else lk.key_files(cfg, a.target)
    keys += [(f"{a.target}:{os.path.basename(k)}", k) for k in (a.key_file or [])]
    orgs = lk.clients(target.api, keys, "sweep")
    if not any(c.t.key == target.key for _, c in orgs):   # a key_env target: its own key has no file
        orgs.insert(0, (a.target, core.Ctx(target, "sweep")))
    want = a.run.lower() if a.run else None
    found, deleted, bad_lists = [], 0, 0
    for label, c in orgs:
        rows, code = lk._list_all(c, "/v1/sandboxes")
        if code != 200:
            print(f"{label}: list -> HTTP {code}")
            bad_lists += 1
            continue
        live = [r for r in rows if r.get("state") not in ("deleted", "deleting")]
        runs = {str(lk.run_of(r)).lower() for r in live if lk.run_of(r)}
        pick = {want} if want else {r for r in runs if _run_age_min(r) >= a.older_min}
        seen = set()
        for run in sorted(pick):
            for r in lk.run_boxes(live, run):
                if r.get("id") not in seen:
                    seen.add(r.get("id"))
                    found.append((label, c, r.get("id"), a.run or run, r.get("state")))
    snaps_found = snaps_deleted = 0
    for label, c, sid, run, st in found:
        # Its snapshots first: in an org with durable snapshots they outlive the box, still count
        # against the org's snapshot cap, and no list shows them once the box is deleted. A box
        # whose snapshots could not be listed is kept for the next sweep (and counted as left).
        snaps, code = _box_snapshots(c, sid)
        if snaps is None:
            print(f"kept {sid} (run {run}, {st}, org {label}): its snapshot list -> HTTP {code}")
            continue
        for snap in snaps:
            code, _, _ = c.req("DELETE", f"/v1/sandboxes/{sid}/snapshots/{snap}", timeout=60)
            snaps_found += 1
            snaps_deleted += code in lk.GONE
            print(f"swept snapshot {snap} of {sid} (run {run}, org {label}) -> HTTP {code}")
        code, _, _ = c.req("DELETE", f"/v1/sandboxes/{sid}", timeout=60)
        deleted += code in lk.GONE
        print(f"swept {sid} (run {run}, {st}, org {label}) -> HTTP {code}")
    if not a.run:  # volumes carry no run tag: giga-* names older than any check (>= 2 h)
        import gutil
        gone = gutil.sweep_stale_volumes(core.Ctx(target, "sweep"), older_min=max(a.older_min, gutil.STALE_VOLUME_MIN), once=False)
        print(f"{target.name}: {len(gone)} stale giga volumes swept" + (f" ({', '.join(gone)})" if gone else ""))
    print(f"{target.name}: {len(found)} giga sandboxes left behind in {len(orgs)} org(s), {deleted} deleted"
          + (f"; {snaps_found} of their snapshots, {snaps_deleted} deleted" if snaps_found else "")
          + (f", {bad_lists} org list(s) failed" if bad_lists else ""))
    return 1 if len(found) != deleted or snaps_found != snaps_deleted or bad_lists else 0


def _box_snapshots(c, sid):
    """(snapshot ids, HTTP code) of GET /v1/sandboxes/:id/snapshots for one box the sweep is about
    to delete. A sealed browser's box refuses every snapshot route (403 profile_sealed), so it never
    had one taken: none. Any other failure, ids None: the box must not be deleted yet."""
    code, rows, _ = c.req("GET", f"/v1/sandboxes/{sid}/snapshots", timeout=60)
    if code == 403 and isinstance(rows, dict) and rows.get("code") == "profile_sealed":
        return [], code
    if code != 200 or not isinstance(rows, list):
        return None, code
    return [str(r["id"]) for r in rows if isinstance(r, dict) and str(r.get("id") or "").startswith("snap_")], code


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list")
    benchmark = sub.add_parser("benchmark", help="fixed benchmark definitions and server-stored cohort proofs")
    ba = benchmark.add_subparsers(dest="action", required=True)
    bp = ba.add_parser("plan", help="credential-free full definitions and exact eight-load plan")
    bp.add_argument("features", nargs="*")
    bv = ba.add_parser("variation", help="credential-free executable discovery payload")
    bv.add_argument("id")
    pin = ba.add_parser("pin", help="pin eight stored reference runs before candidate execution")
    pin.add_argument("--reference-run", action="append", required=True)
    pin.add_argument("--candidate-runtime-identity", required=True)
    pin.add_argument("--feature", action="append", default=[])
    decide = ba.add_parser("decide", help="evaluate eight actual candidate runs against stored authority")
    decide.add_argument("--pin-id", required=True)
    decide.add_argument("--manifest-sha256", required=True)
    decide.add_argument("--candidate-run", action="append", required=True)
    catalog = sub.add_parser("catalog", help="credential-free baseline/feature definitions and plans")
    actions = catalog.add_subparsers(dest="action", required=True)
    actions.add_parser("describe")
    for action in ("resolve", "plan"):
        cp = actions.add_parser(action)
        cp.add_argument("features", nargs="*")
        cp.add_argument("--feature", action="append", help="additive feature IDs; repeatable or comma-separated")
        if action == "plan":
            cp.add_argument("--only", choices=["correctness", "perf"])
            cp.add_argument("--category")
            cp.add_argument("--cost")
            cp.set_defaults(check=None)
    r = sub.add_parser("run")
    r.add_argument("--target", required=True)
    r.add_argument("--only", choices=["correctness", "perf"])
    r.add_argument("--category")
    r.add_argument("--check")
    r.add_argument("--exclude", help="comma list of id substrings: leave out every check whose id contains one")
    r.add_argument("--match", help="comma list of id substrings: run only checks whose id contains one")
    r.add_argument("--feature", action="append", help="baseline plus feature IDs; repeatable or comma-separated; conflicts with --check")
    r.add_argument("--cost", help="comma list; default = what the target allows")
    r.add_argument("--parallel", type=int, default=4)
    r.add_argument("--serial-pool", type=int, default=1, metavar="N",
                   help="above 1: run the browser checks beside the parallel ones, those in SERIAL_POOL_SAFE N at a time, "
                        "and the SERIAL_CHAINS side by side; the other serial checks one at a time, as without it")
    r.add_argument("--longest-first", metavar="JSONL",
                   help="start the parallel checks longest first, by their wall_ms in this past run's output")
    r.add_argument("--out")
    r.add_argument("--sha", help="record this as the target's version instead of reading GET /")
    r.add_argument("--rerun-of", help="this run retries checks of an earlier run (report folds it in)")
    rp = sub.add_parser("report")
    rp.add_argument("--in", dest="inp", nargs="+", required=True, help="result files or globs")
    rp.add_argument("--target", required=True)
    rp.add_argument("--run", help="default: the latest run of the target")
    rp.add_argument("--openapi", default="/var/lib/giga/openapi-prod.json", help="for API coverage; '' to skip")
    rp.add_argument("--json")
    rp.add_argument("--flaky-out", help="write the target's flaky list (the release gate reads it)")
    tc = sub.add_parser("targets-check")
    tc.add_argument("--live")
    tc.add_argument("--committed")
    vv = sub.add_parser("version")
    vv.add_argument("--target", required=True)
    dw = sub.add_parser("devwatch")
    dw.add_argument("--target", default="dev")
    dw.add_argument("--cost", default="light,heavy")
    dw.add_argument("--out", default="/var/lib/giga/dev.jsonl")
    dw.add_argument("--state", default=DEVWATCH_STATE)
    dw.add_argument("--result", default=DEVWATCH_OUT)
    dw.add_argument("--log", default="/var/lib/giga/dev-watch.log")
    dw.add_argument("--openapi", default="/var/lib/giga/openapi-prod.json")
    dw.add_argument("--timeout", type=int, default=3600, help="wall cap of the run, seconds")
    dw.add_argument("--max-retry", type=int, default=30)
    dw.add_argument("--force", action="store_true", help="run even if the version did not change")
    dw.add_argument("--no-alert", action="store_true")
    dw.add_argument("--continuity", action="store_true",
                    help="also run the reduced continuity matrix (W1,W5,W6,W7,W8 × C1,C2,C6; CONTINUITY.md) in the same run")
    r.add_argument("--label", help="name of this check set in summaries (default: the target), e.g. prod-journey")
    r.add_argument("--max-sandboxes", type=int, help="hard cap on sandboxes for the whole run")
    r.add_argument("--series", help="append one compact timing row per check here (prod time series)")
    sw = sub.add_parser("sweep")
    sw.add_argument("--target", required=True)
    sw.add_argument("--run", help="delete what this run left (default: every giga sandbox older than --older-min)")
    sw.add_argument("--older-min", type=float, default=90)
    sw.add_argument("--key-file", action="append", help="also sweep this org (a key file, mode 600); repeatable")
    sw.add_argument("--main-only", action="store_true", help="only the target's own key (not meta.org_key_files / other_key_file)")
    cv = sub.add_parser("coverage")
    cv.add_argument("--openapi", default="https://api.platinum.dev/openapi.json")
    cv.add_argument("--in", dest="inp", required=True)
    cv.add_argument("--target")
    cv.add_argument("--latest", action="store_true", help="only the latest run of the target")
    cv.add_argument("--include", help="also count these normally skipped tags, e.g. admin")
    cv.add_argument("--json")
    ll = sub.add_parser("loadlab-run", help="one Load Lab run (LOADLAB.md); started by loadlab.py via systemd-run")
    ll.add_argument("--spec", required=True)
    ll.add_argument("--id", required=True)
    s = sub.add_parser("summary")
    s.add_argument("--in", dest="inp", required=True)
    s.add_argument("--json")
    s.add_argument("--series", help="prod time series (giga.py run --series) to fold in as prod_series")
    a = ap.parse_args()
    if a.cmd == "benchmark":
        return cmd_benchmark(a)
    if a.cmd == "catalog":
        return cmd_catalog(a)
    if a.cmd == "list":
        for c in load_checks().values():
            print(f"{c.id:44s} {c.kind:11s} {c.category:12s} {c.cost:11s} {c.doc.splitlines()[0][:70] if c.doc else ''}")
        return 0
    if a.cmd == "loadlab-run":
        import loadlab_engine
        return loadlab_engine.main(a.spec, a.id)
    if a.cmd == "run":
        return cmd_run(a)
    if a.cmd == "coverage":
        return cmd_coverage(a)
    if a.cmd == "report":
        return cmd_report(a)
    if a.cmd == "targets-check":
        return cmd_targets_check(a)
    if a.cmd == "version":
        return cmd_version(a)
    if a.cmd == "devwatch":
        return cmd_devwatch(a)
    if a.cmd == "sweep":
        return cmd_sweep(a)
    return cmd_summary(a)


if __name__ == "__main__":
    sys.exit(main() or 0)
