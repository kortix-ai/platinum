#!/usr/bin/env python3
"""env_parity.py — does the load lane run the configuration prod runs, and does prod agree with itself?

The release gate's dynamic tests and latency run on the load lane. A switch prod has and the lane lacks
(or the reverse) means the gate tested a different code path than the one that ships. 2026-11-11: prod had
no EDGE_HINT_SECRET, the lane did, so every prod preview did a Postgres lookup the lane never made; when
PlanetScale reset connections, two prod edges hung for 490 s and no dynamic test could have seen it.

Input: snapshots from collect.sh (`<role>:<NAME>#<hash>` and, for knobs, `<role>:<NAME>=<value>`), labelled
`--prod label=file` / `--lane label=file`, and allow.json, which explains every intended difference:

  per_machine    {role: {NAME: why}}  values that legitimately differ between prod machines (a host's own IP)
  prod_only      {role: {NAME: why}}  set on prod, absent on the lane (a payment provider's key)
  lane_only      {role: {NAME: why}}  set on the lane, absent on prod (load-test throttles)
  value_differs  {role: {NAME: why}}  a knob both set, to different values
  knobs          [NAME]               non-secret switches whose value is compared, not only their presence

Everything else is drift. Exit 1 when there is any, 0 when none.
"""
import argparse
import json
import re
import sys
from collections import defaultdict

LINE = re.compile(r"^(?P<role>[a-z]+):(?P<name>[A-Za-z_][A-Za-z0-9_]*)(?:#(?P<hash>[0-9a-f]{12})|=(?P<value>.*))$")


def parse(text):
    """{role: {name: {"hashes": set, "value": str|None}}}"""
    out = defaultdict(dict)
    for raw in text.splitlines():
        m = LINE.match(raw.strip())
        if not m:
            continue
        e = out[m["role"]].setdefault(m["name"], {"hashes": set(), "value": None})
        if m["hash"]:
            e["hashes"].add(m["hash"])
        else:
            e["value"] = m["value"]
    return dict(out)


def _allowed(allow, kind, role, name):
    return name in (allow.get(kind, {}).get(role) or {})


def compare(prod, lane, allow):
    """prod, lane: {label: parsed snapshot}. Returns (drift, stale): drift is a list of
    (scope, role, what, name, value) — scope 'prod' (prod against itself) or 'lane' (lane against prod),
    `what` the shared reason ("missing on h1, h2", "set on prod, not on the lane", ...)."""
    drift, used = [], set()
    roles = sorted({r for snaps in (prod, lane) for s in snaps.values() for r in s})
    for role in roles:
        p_machines = {lbl: s[role] for lbl, s in prod.items() if role in s}
        l_machines = {lbl: s[role] for lbl, s in lane.items() if role in s}
        # 1. Prod against itself: every machine of a role carries the same names and values.
        for n in sorted({n for env in p_machines.values() for n in env}):
            have = [lbl for lbl, env in p_machines.items() if n in env]
            if len(have) != len(p_machines):
                if _allowed(allow, "per_machine", role, n):
                    used.add(("per_machine", role, n))
                    continue
                missing = sorted(set(p_machines) - set(have))
                what = (f"set only on {', '.join(sorted(have))}" if len(have) < len(missing)
                        else f"missing on {', '.join(missing)}")
                drift.append(("prod", role, what, n, None))
                continue
            groups = defaultdict(list)
            for lbl in have:
                groups[frozenset(p_machines[lbl][n]["hashes"])].append(lbl)
            if len(groups) > 1:
                if _allowed(allow, "per_machine", role, n):
                    used.add(("per_machine", role, n))
                    continue
                split = " | ".join(", ".join(sorted(g)) for g in sorted(groups.values(), key=len, reverse=True))
                drift.append(("prod", role, f"value differs between machines ({split})", n, None))
        if not l_machines or not p_machines:
            continue
        # 2. Prod against the lane: the same switches, and the same knob values.
        p_names = {n for env in p_machines.values() for n in env}
        l_names = {n for env in l_machines.values() for n in env}
        val = lambda ms, n: next((env[n]["value"] for env in ms.values() if n in env and env[n]["value"] is not None), None)
        for n in sorted(p_names - l_names):
            if _allowed(allow, "prod_only", role, n):
                used.add(("prod_only", role, n))
            else:
                drift.append(("lane", role, "set on prod, not on the lane", n, val(p_machines, n)))
        for n in sorted(l_names - p_names):
            if _allowed(allow, "lane_only", role, n):
                used.add(("lane_only", role, n))
            else:
                drift.append(("lane", role, "set on the lane, not on prod", n, val(l_machines, n)))
        for n in sorted(p_names & l_names):
            pv = {env[n]["value"] for env in p_machines.values() if n in env and env[n]["value"] is not None}
            lv = {env[n]["value"] for env in l_machines.values() if n in env and env[n]["value"] is not None}
            # Prod may run several values (one per region); the lane must run one of them.
            if pv and lv and not lv <= pv:
                if _allowed(allow, "value_differs", role, n):
                    used.add(("value_differs", role, n))
                else:
                    drift.append(("lane", role, "knob value differs", n, f"prod {'/'.join(sorted(pv))}, lane {'/'.join(sorted(lv))}"))
    stale = [f"{kind} {role}: {n}" for kind in ("per_machine", "prod_only", "lane_only", "value_differs")
             for role, entries in (allow.get(kind) or {}).items() for n in entries
             if (kind, role, n) not in used and role in roles]
    return drift, stale


def grouped(drift):
    """One line per (scope, role, reason): the names that share it, related prefixes folded."""
    by = defaultdict(list)
    for scope, role, what, n, v in drift:
        by[(scope, role, what)].append(f"{n}={v}" if v is not None else n)
    lines = []
    for (scope, role, what), names in sorted(by.items(), key=lambda kv: (kv[0][0] != "prod", kv[0][1], -len(kv[1]))):
        fam = defaultdict(list)
        for x in names:
            m = re.match(r"^(PT_JUICEFS|PT_VOLUME_S3|PT_STORAGE_NODE_UPSTREAM|PT_S3_PEER)_", x)
            fam[m.group(1) + "_*" if m else x].append(x)
        shown = [k if len(v) > 1 else v[0] for k, v in fam.items()]
        lines.append(f"{scope} {role}: {what}: {', '.join(shown)}")
    return lines


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--allow", required=True)
    ap.add_argument("--prod", action="append", default=[], metavar="LABEL=FILE")
    ap.add_argument("--lane", action="append", default=[], metavar="LABEL=FILE")
    ap.add_argument("--json", action="store_true", help="print {drift, stale} as JSON")
    a = ap.parse_args(argv)
    load = lambda specs: {s.split("=", 1)[0]: parse(open(s.split("=", 1)[1]).read()) for s in specs}
    with open(a.allow) as f:
        allow = json.load(f)
    prod, lane = load(a.prod), load(a.lane)
    if not prod or not lane:
        print("env-parity: need at least one --prod and one --lane snapshot", file=sys.stderr)
        return 2
    drift, stale = compare(prod, lane, allow)
    if a.json:
        print(json.dumps({"drift": [dict(zip(("scope", "role", "what", "name", "value"), d)) for d in drift],
                          "grouped": grouped(drift), "stale": stale}, indent=1))
    else:
        print(f"env-parity: {len(prod)} prod machine(s), {len(lane)} lane machine(s): "
              + (f"{len(drift)} unexplained difference(s)" if drift else "no unexplained difference"))
        for line in grouped(drift):
            print(f"  DRIFT {line}")
        for s in stale:
            print(f"  stale allow entry (no longer differs): {s}")
    return 1 if drift else 0


if __name__ == "__main__":
    sys.exit(main())
