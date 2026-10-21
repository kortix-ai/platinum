"""The exam: what every candidate is rated on. Fixed, versioned, and kept apart
from the candidates (FRAMEWORK.md §2: the loop "cannot edit its own exam").

A candidate is anything that produces a change: a code-evolving agent swarm, the
Codex proposer, a human PR, a branch, a config. However it was made, it is rated
the same way: interleaved blocks against prod's baseline on the twin, under the
same load, scored by one number with hard gates in front of it.

Bump EXAM_VERSION whenever a scenario, a weight or a gate changes. Scores compare
only within one version; the leaderboard shows the version on every row.
"""
from __future__ import annotations

import math
import statistics
from statistics import NormalDist

EXAM_VERSION = "exam-v4"

# Load profiles. "default" is prod's shape; "max" is the stress exam (6-wide
# bursts, twice the background stop/start rate) for candidates that claim
# headroom. Sized for the 64 GB twin: 6 x 8 GB guests is its ceiling.
#
# What we optimize: the time a prod user waits for a sandbox, weighted by how
# prod's requests actually arrive (prod, 24 h, 2026-10-14/15, read-only):
#   resume   13,862 starts a day vs 3,140 creates: 82 % of the boots users wait
#            for are resumes. Weighted 0.45, not 0.82, because the twin resumes
#            from its local snapshot and prod's cross-host resumes add an S3 fetch
#            the twin does not model.
#   churn    nearly every prod create runs next to background byte-moving (backups,
#            archives, snapshot saves: ~4.6 heavy ops in flight per host at all times)
#   solo     87 % of creates are alone on their host (k = 1); the quiet-host case
#   burst*   13 % of creates overlap another create on the same host
#   hotgate  a create on a hot template while snapshot fetches hold the heavy-op gate:
#            ~3 % of creates, but 23 % of slow-create time (P9)
EXAMS = {
    "exam-v1": {  # creates only (2026-10-15 16:50)
        "profiles": {"default": ("solo", "burst4", "hotgate", "churn"),
                     "max": ("solo", "burst6", "churn2x", "hotgate")},
        "weights": {"default": {"churn": 0.55, "solo": 0.25, "burst4": 0.12, "hotgate": 0.08},
                    "max": {"churn2x": 0.45, "solo": 0.15, "burst6": 0.25, "hotgate": 0.15}},
    },
    "exam-v2": {  # + resume: the boot users wait for most
        "profiles": {"default": ("resume", "solo", "burst4", "hotgate", "churn"),
                     "max": ("resume", "solo", "burst6", "churn2x", "hotgate")},
        "weights": {"default": {"resume": 0.45, "churn": 0.30, "solo": 0.12, "burst4": 0.08, "hotgate": 0.05},
                    "max": {"resume": 0.35, "churn2x": 0.30, "solo": 0.10, "burst6": 0.15, "hotgate": 0.10}},
    },
    "exam-v3": {  # exam-v2's load and weights, scored right (stats-toolbox.md items 1-2):
        # a Hodges-Lehmann shift of log latency per ABBA block pair, bursts as one unit
        # per burst, resume timed on the host; the weighted score gets a confidence
        # interval whose variance is pooled with the suite's own A/A history.
        "method": "hl",
        "profiles": {"default": ("resume", "solo", "burst4", "hotgate", "churn"),
                     "max": ("resume", "solo", "burst6", "churn2x", "hotgate")},
        "weights": {"default": {"resume": 0.45, "churn": 0.30, "solo": 0.12, "burst4": 0.08, "hotgate": 0.05},
                    "max": {"resume": 0.35, "churn2x": 0.30, "solo": 0.10, "burst6": 0.15, "hotgate": 0.10}},
    },
    "exam-v4": {  # OEC v4 (metrics-design.md §7, metrics-inventory.md): prod user-wait-seconds saved per day.
        # Weights = each phase group's measured share of prod user wait (72 h, 2026-10-13..15):
        # resume.fetch 70 % (the stop-snap is assembled through CAS at /start: ~94 % of
        # resumes today), resume.restore 19 %, creates 12 % split by how they arrive
        # (busy host / overlap / hot gate). solo has weight 0: the most sensitive and
        # least aligned scenario, a screening signal, not part of the objective.
        "method": "hl",
        "profiles": {"default": ("resume_remote", "resume", "churn", "burst4", "hotgate", "solo")},
        "weights": {"default": {"resume_remote": 0.70, "resume": 0.19, "churn": 0.087, "burst4": 0.013, "hotgate": 0.010, "solo": 0.0}},
        "prod_wait_s_per_day": 130000,   # covered user-wait seconds/day the weights apportion
        "uncovered": {"create.cp_tx": "~1.5 s x 3,140/day of create transaction + pickup the twin's CP does not model",
                      "start.503_retries": "/start answers 503 on 27.5 % of calls (prod-only)"},
        "win_score": 0.995,               # >= 0.5 % of total prod wait
    },
    "exam-v5": {  # DERIVED, not hand-set: prod_weights.py --hours 24 --project .122 (2026-10-16 ~11:40 UTC).
        # 24 h of prod host-agent journals, 5 hosts: 15,475 fetch-resumes (88 % of resumes at the
        # 15-min stop-snap TTL), 2,024 local resumes, 2,511 creates, each costed at the canary
        # build's per-op times (.122, a35360a0): the world every candidate faces after the full
        # roll. exam-v4's .70 on resume_remote came from a 72 h estimate; the 4 h morning window
        # read .50 (time of day), the 24 h read .86. Re-derive (exam-v6) when the eviction policy
        # changes: #1602's 60-min TTL turns ~90 % of fetch-resumes local and flips the mix.
        "method": "hl",
        "profiles": {"default": ("resume_remote", "resume", "churn", "burst4", "hotgate", "solo")},
        "weights": {"default": {"resume_remote": 0.863, "resume": 0.062, "churn": 0.059, "burst4": 0.009, "hotgate": 0.007, "solo": 0.0}},
        "prod_wait_s_per_day": 63921,    # covered user-wait seconds/day after the full roll (prod_weights.py)
        "derived_from": "prod_weights.py --hours 24 --project .122",
        "uncovered": {"start.timeouts": "39 /start hit the 5-min timeout in 24 h (~13.1k user-s/day; 38 zombie-stuck)",
                      "start.503_retries": "~15.6 % of /start answered 503 after #1596 (CPU-bound on .121; #1604 relocates)",
                      "exec": "~238k execs/day at p50 ~44 ms (~10k user-s/day), no twin scenario"},
        "win_score": 0.995,
    },
}
# Same objective, stricter evidence contract. Keep v1-v5 available for historical
# ledgers; never silently re-label a published score under changed gates.
EXAMS["exam-v6"] = {**EXAMS["exam-v5"], "strict_evidence": True}
EXAMS["exam-v7"] = {**EXAMS["exam-v6"], "independent_evidence": True}
EXAM_VERSION = "exam-v7"
PROFILES = EXAMS[EXAM_VERSION]["profiles"]
WEIGHTS = EXAMS[EXAM_VERSION]["weights"]

# Gates are feasibility-first: a red gate is a FAIL, never traded against speed.
REGRESSION_TOL = 0.05   # a scenario more than 5 % slower ...
REGRESSION_P = 0.01     # ... at Mann-Whitney p < 0.01 fails the candidate
WIN_SCORE = 0.99        # a WIN must be >= 1 % faster prod-weighted ...
WIN_P = 0.01            # ... with at least one scenario better at p < 0.01


def mwu(a, b):
    """Two-sided Mann-Whitney U p-value, normal approximation with tie correction."""
    n1, n2 = len(a), len(b)
    if not n1 or not n2:
        return 1.0
    allv = sorted([(v, 0) for v in a] + [(v, 1) for v in b])
    ranks, i, ties = [0.0] * len(allv), 0, 0.0
    while i < len(allv):
        j = i
        while j + 1 < len(allv) and allv[j + 1][0] == allv[i][0]:
            j += 1
        r = (i + j) / 2.0 + 1.0
        for k in range(i, j + 1):
            ranks[k] = r
        t = j - i + 1
        ties += t ** 3 - t
        i = j + 1
    r1 = sum(r for r, (_, g) in zip(ranks, allv) if g == 0)
    u1 = r1 - n1 * (n1 + 1) / 2.0
    n = n1 + n2
    sd = math.sqrt(n1 * n2 / 12.0 * ((n + 1) - ties / (n * (n - 1)))) if n > 1 else 0.0
    if sd == 0:
        return 1.0
    z = (abs(u1 - n1 * n2 / 2.0) - 0.5) / sd
    return math.erfc(z / math.sqrt(2.0))


def q(v, p):
    v = sorted(v)
    return v[min(len(v) - 1, int(p * (len(v) - 1)))] if v else None


def score(rows, profile="default", exam=EXAM_VERSION, suite_rows=None):
    """rows: one per (block, arm, scenario) with samples/units, n, verified, invalid.
    suite_rows: the 24/7 suite's ledger, the A/A noise reference (exam-v3+).
    Returns the scorecard: verdict, prod-weighted score, per-scenario detail, gates."""
    if EXAMS[exam].get("method") == "hl":
        return score_hl(rows, profile, exam, suite_rows)
    w = EXAMS[exam]["weights"][profile]
    per, gates = {}, []
    invalid = sorted({r["invalid"] for r in rows if r.get("invalid")})
    for r in rows:
        if r.get("n") is not None and r.get("verified") is not None and r["verified"] < r["n"]:
            msg = f"{r['scenario']} block {r['block']} arm {r['arm']}: {r['verified']}/{r['n']} creates verified"
            # A create that fails under PROD's agent says the twin is broken, not the candidate.
            (invalid if r["arm"] == "A" else gates).append(msg)
    for name in w:
        a = [v for r in rows if r["scenario"] == name and r["arm"] == "A" and not r.get("invalid") for v in r["samples"]]
        b = [v for r in rows if r["scenario"] == name and r["arm"] == "B" and not r.get("invalid") for v in r["samples"]]
        if not a or not b:
            gates.append(f"{name}: no valid samples (A {len(a)}, B {len(b)})")
            continue
        ma, mb = statistics.median(a), statistics.median(b)
        p = mwu(b, a)
        per[name] = {"base_p50": ma, "cand_p50": mb, "ratio": mb / ma, "p": p,
                     "base_p90": q(a, .9), "cand_p90": q(b, .9), "tail_ratio": q(b, .9) / q(a, .9),
                     "n": [len(a), len(b)], "weight": w[name]}
        if mb > ma * (1 + REGRESSION_TOL) and p < REGRESSION_P:
            gates.append(f"{name}: {100 * (mb / ma - 1):+.1f}% slower at p={p:.2g}")
    if invalid:
        return {"exam": exam, "profile": profile, "verdict": "INVALID", "invalid": invalid,
                "per_scenario": per, "gates": gates}
    covered = sum(per[s]["weight"] for s in per)
    s = math.exp(sum(per[k]["weight"] * math.log(per[k]["ratio"]) for k in per) / covered) if per else None
    tail = math.exp(sum(per[k]["weight"] * math.log(per[k]["tail_ratio"]) for k in per) / covered) if per else None
    if gates:
        verdict = "FAIL"
    elif s is not None and s <= WIN_SCORE and any(v["ratio"] < 1 and v["p"] < WIN_P for v in per.values()):
        verdict = "WIN"
    else:
        verdict = "NEUTRAL"
    return {"exam": exam, "profile": profile, "verdict": verdict,
            "score": s, "speedup_pct": None if s is None else round(100 * (1 - s), 2),
            "tail_speedup_pct": None if tail is None else round(100 * (1 - tail), 2),
            "per_scenario": per, "gates": gates}


# ───────────────────────── exam-v3: HL shift + A/A-calibrated interval ─────────────────────────
#
# Why (stats-toolbox.md §0, an A/A replay of 126 prod-vs-prod ratings): the v1/v2
# score (ratio of pooled medians) has an A/A sd of 0.97 %, as large as the 1 % WIN
# bar; burst4's pooled median sits on a 400 ms clone step and swings ±10 %; and a
# pooled per-create Mann-Whitney rejects solo in 7 % of A/A ratings at p<0.01,
# because the unit of independence is the block, not the create.

RESUME_FLOOR = 0.06   # per-pair sd of a scenario with no A/A history yet: resume_remote's measured A/A spread
                      # (2026-10-16, 3 same-binary twin runs: per-pair ratios 0.94..1.07); 0.03 was a guess
BURSTS = ("burst4", "burst6")


def units_of(row):
    """The exam's unit list for one (block, scenario) row: stored units, else (old
    ledgers) one burst stat per block for bursts, else the per-create samples."""
    if row.get("units"):
        return [u for u in row["units"] if u]
    if row.get("scenario") in BURSTS and row.get("stat"):
        return [row["stat"]]
    return [u for u in (row.get("samples") or []) if u]


def hl_log(a, b):
    """Two-sample Hodges-Lehmann shift of log values: median{log b_j - log a_i}."""
    la, lb = [math.log(x) for x in a if x > 0], [math.log(x) for x in b if x > 0]
    if not la or not lb:
        return None
    return statistics.median(y - x for x in la for y in lb)


def qn_scale(x):
    """Rousseeuw-Croux Qn: a robust sd (normal-consistent), with small-n corrections."""
    n = len(x)
    if n < 2:
        return 0.0
    diffs = sorted(abs(a - b) for i, a in enumerate(x) for b in x[i + 1:])
    h = n // 2 + 1
    k = h * (h - 1) // 2
    d = diffs[min(len(diffs) - 1, k - 1)]
    small = {2: 0.399, 3: 0.994, 4: 0.512, 5: 0.844, 6: 0.611, 7: 0.857, 8: 0.669, 9: 0.872}
    c = small.get(n, n / (n + 1.4) if n % 2 else n / (n + 3.8))
    return 2.2219 * d * c


def t_quantile(p, nu):
    """Student-t quantile: exact for nu 1-2, Cornish-Fisher expansion above."""
    if nu <= 0:
        return float("inf")
    if nu == 1:
        return math.tan(math.pi * (p - 0.5))
    if nu == 2:
        return (2 * p - 1) / math.sqrt(2 * p * (1 - p))
    z = NormalDist().inv_cdf(p)
    return (z + (z ** 3 + z) / (4 * nu) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * nu ** 2)
            + (3 * z ** 7 + 19 * z ** 5 + 17 * z ** 3 - 15 * z) / (384 * nu ** 3))


def positive_values(values):
    """Timing observations must be real, finite, positive milliseconds."""
    return isinstance(values, (list, tuple)) and all(
        isinstance(x, (int, float)) and not isinstance(x, bool)
        and math.isfinite(x) and x > 0 for x in values)


def cohort_errors(rows, required):
    """Reject partial/ambiguous blocks instead of changing the exam's weights."""
    errors, seen, arms = [], set(), {}
    timed = [r for r in rows if r.get("scenario") in required]
    for r in timed:
        b, s, a = r.get("block"), r["scenario"], r.get("arm")
        if type(b) is not int or b < 0:
            errors.append(f"{s}: missing or invalid block identity")
            continue
        key = (b, s)
        if key in seen:
            errors.append(f"duplicate metric row: block {b} {s}")
        seen.add(key)
        if a not in ("A", "B") or (b in arms and arms[b] != a):
            errors.append(f"inconsistent arm in block {b}")
        arms[b] = a
        n, v = r.get("n"), r.get("verified")
        if not (type(n) is int and type(v) is int and n > 0 and 0 <= v <= n):
            errors.append(f"{s} block {b}: missing or invalid verification counts")
        for field in ("units", "samples", "client_samples"):
            if r.get(field) is not None and not positive_values(r[field]):
                errors.append(f"{s} block {b}: invalid {field}")
        if not r.get("units") and not r.get("samples") and r.get("stat") is not None:
            if not positive_values([r["stat"]]):
                errors.append(f"{s} block {b}: invalid stat")
        # An observed candidate failure is charged below, not converted to missing data.
        if v == n and n and not units_of(r):
            errors.append(f"{s} block {b}: no timing observations")
        if v == n and type(n) is int and n > 0:
            for field in ("samples", "client_samples"):
                values = r.get(field)
                if (field == "samples" or values) and (
                    not isinstance(values, (list, tuple)) or len(values) != n
                ):
                    errors.append(f"{s} block {b}: {field} do not cover all verified trials")
    for b in arms:
        missing = sorted(s for s in required if (b, s) not in seen)
        if missing:
            errors.append(f"block {b}: missing weighted scenarios {', '.join(missing)}")
    blocks = sorted(arms)
    if not blocks or len(blocks) % 2 or any(
        {arms[a], arms[b]} != {"A", "B"} for a, b in zip(blocks[::2], blocks[1::2])
    ):
        errors.append("incomplete A/B block cohort")
    for a in ("A", "B"):
        fingerprints = {(r.get("md5"), r.get("kernel")) for r in timed if r.get("arm") == a}
        if len(fingerprints) != 1 or any(not md5 or not kernel for md5, kernel in fingerprints):
            errors.append(f"{a}: missing or mismatched metric fingerprint")
    return errors


def _independent_cohort_errors(rows, required):
    """v7: block labels, trial identity and correctness are part of the evidence."""
    timed = [r for r in rows if r.get("scenario") in required]
    errors = []
    blocks = sorted({r["block"] for r in timed if type(r.get("block")) is int})
    if blocks != list(range(len(blocks))):
        errors.append("timed blocks are not a contiguous trial starting at block 0")
    arm = {r["block"]: r.get("arm") for r in timed if type(r.get("block")) is int}
    order = "".join(arm[b] if arm[b] in ("A", "B") else "?" for b in blocks)
    if not any(order == (pattern * ((len(order) + 3) // 4))[:len(order)]
               for pattern in ("ABBA", "BAAB")):
        errors.append("timed blocks do not follow ABBA or BAAB order")
    evidence = [r for r in rows if r.get("scenario") in required
                or r.get("scenario") in ("giga", "giga_continuity")]
    trial_ids = {r.get("trial_id") for r in evidence}
    if len(trial_ids) != 1 or any(not isinstance(t, str) or not t for t in trial_ids):
        errors.append("missing or mixed trial identity")
    correctness = [r for r in rows if r.get("scenario") == "giga"]
    if not correctness:
        errors.append("missing paired giga correctness evidence")
    for r in correctness:
        if type(r.get("n")) is not int or r["n"] <= 0 or type(r.get("verified")) is not int:
            errors.append("missing or invalid paired giga correctness counts")
    return errors


def aa_pool(suite_rows, weights, strict=False):
    """The suite's own A/A history as a noise reference: consecutive valid runs of
    prod code with one fingerprint, scored against each other the way a rating
    scores a block pair. Returns sigma0/nu0 for the weighted log score, the same per
    scenario, and the weighted scenarios with no history (whose variance must come
    from the rating itself)."""
    return _aa_pool(suite_rows, weights, strict)


def _aa_pool(suite_rows, weights, strict=False, independent=False):
    """Historical sliding pairs, or v7 disjoint runs with auditable identities."""
    runs = [r for r in suite_rows if not r.get("invalid")]
    if strict:
        runs = [r for r in runs if all((r.get("fingerprint") or {}).get(k)
                                      for k in ("agent_md5", "kernel"))]
    if runs:
        fp = lambda r: ((r.get("fingerprint") or {}).get("agent_md5"), (r.get("fingerprint") or {}).get("kernel"))
        last = fp(runs[-1])
        runs = [r for r in runs if fp(r) == last]
    if independent:
        ids, timestamps = {}, {}
        for r in runs:
            rid, ts = r.get("id"), r.get("ts")
            if (not isinstance(rid, str) or not rid or isinstance(ts, bool)
                    or not isinstance(ts, (int, float)) or not math.isfinite(ts) or ts <= 0):
                continue
            ids[rid] = ids.get(rid, 0) + 1
            timestamps[ts] = timestamps.get(ts, 0) + 1
        runs = [r for r in runs if ids.get(r.get("id")) == 1
                and timestamps.get(r.get("ts")) == 1]
        runs.sort(key=lambda r: r["ts"])
    W = sum(weights.values())
    pooled, per = [], {s: [] for s in weights}
    pairs = zip(runs[::2], runs[1::2]) if independent else zip(runs, runs[1:])
    for a, b in pairs:
        tot, n_s = 0.0, 0
        for s, w in weights.items():
            ra, rb = (a.get("scenarios") or {}).get(s), (b.get("scenarios") or {}).get(s)
            if not ra or not rb or ra.get("invalid") or rb.get("invalid"):
                continue
            if strict and any(
                sc.get("error") or type(sc.get("n")) is not int
                or sc.get("n", 0) <= 0 or sc.get("verified") != sc.get("n")
                or any(sc.get(k) is not None and not positive_values(sc[k])
                       for k in ("units", "samples", "client_samples"))
                or (sc.get("stat") is not None and not positive_values([
                    sc["stat"].get("value") if isinstance(sc["stat"], dict) else sc["stat"]]))
                for sc in (ra, rb)
            ):
                continue
            if independent and any(
                type(sc.get("verified")) is not int
                or not isinstance(sc.get("samples"), (list, tuple))
                or len(sc["samples"]) != sc["n"]
                or (sc.get("client_samples") and len(sc["client_samples"]) != sc["n"])
                for sc in (ra, rb)
            ):
                continue
            h = hl_log(units_of({**ra, "scenario": s, "stat": (ra.get("stat") or {}).get("value")}),
                       units_of({**rb, "scenario": s, "stat": (rb.get("stat") or {}).get("value")}))
            if h is None:
                continue
            per[s].append(h)
            tot += w * h
            n_s += 1
        # Only a pair that measured EVERY weighted scenario is a sample of the composite's
        # noise. A pair without resume_remote (0.863 of the weight) has almost none of it,
        # and pooling such pairs put sigma0 at 2.6 % against ~7 % between real A/A runs
        # (red-team, 2026-10-16): a 1-pair A/A then claimed "faster, CI [0.9, 11.9] %",
        # and only the client cross-check stopped it from being a WIN.
        if weights and n_s == len(weights):
            pooled.append(tot / W)
    missing = [s for s, v in per.items() if len(v) < 3]
    if strict and len(pooled) < 3:
        # Disjoint per-metric histories are not observations of composite noise.
        missing = list(weights)
    return {"sigma0": qn_scale(pooled), "nu0": max(0, len(pooled) - 1), "n_pairs": len(pooled),
            "per_scenario": {s: {"sigma0": qn_scale(v), "nu0": max(0, len(v) - 1)} for s, v in per.items() if len(v) >= 3},
            "missing": missing}


def _boot_block_median_diff(pairs, draws=2000, seed=7):
    """The same median difference, resampling paired blocks, not correlated trials."""
    import random
    rnd = random.Random(seed)
    diffs = []
    for _ in range(draws):
        sampled = rnd.choices(pairs, k=len(pairs))
        a = [x for ra, _ in sampled for x in ra]
        b = [x for _, rb in sampled for x in rb]
        diffs.append(statistics.median(a) - statistics.median(b))
    diffs.sort()
    return diffs[int(0.025 * draws)], diffs[int(0.975 * draws) - 1]



def _boot_median_diff(a, b, draws=2000, seed=7):
    """95% bootstrap CI of median(a) - median(b), resampling each arm on its own."""
    import random
    rnd = random.Random(seed)
    d = sorted(statistics.median(rnd.choices(a, k=len(a))) - statistics.median(rnd.choices(b, k=len(b)))
               for _ in range(draws))
    return d[int(0.025 * draws)], d[int(0.975 * draws) - 1]

def score_hl(rows, profile="default", exam=EXAM_VERSION, suite_rows=None):
    w_all = EXAMS[exam]["weights"][profile]
    strict = EXAMS[exam].get("strict_evidence", False)
    independent = EXAMS[exam].get("independent_evidence", False)
    present = {r["scenario"] for r in rows}
    screening = sorted(s for s, v in w_all.items() if not v and s in present)
    w = {s: v for s, v in w_all.items() if v and (strict or s in present)}
    dropped = (sorted(s for s, v in w_all.items() if v and s not in present)
               if strict else sorted(set(w_all) - set(w)))
    W = sum(w.values())
    pool = suite_rows or []
    if strict:
        # A different binary/kernel is not this baseline's A/A calibration.
        bases = {(r.get("md5"), r.get("kernel")) for r in rows
                 if r.get("arm") == "A" and r.get("scenario") in w}
        pool = [r for r in pool if ((r.get("fingerprint") or {}).get("agent_md5"),
                                   (r.get("fingerprint") or {}).get("kernel")) in bases
                and all((r.get("fingerprint") or {}).get(k) for k in ("agent_md5", "kernel"))]
    if independent:
        held_out = {r.get("source_run_id") for r in rows if r.get("source_run_id")}
        pool = [r for r in pool if r.get("id") not in held_out]
    aa = _aa_pool(pool, w, strict=strict, independent=independent)
    gates = []
    invalid = sorted({r["invalid"] for r in rows if r.get("invalid")})
    if strict:
        invalid.extend(cohort_errors(rows, w))
    if independent:
        invalid.extend(_independent_cohort_errors(rows, w))
    for r in rows:
        if r.get("scenario") == "giga":
            # Release gate (verify/giga): checks that pass on the baseline arm and fail on the
            # candidate. A check failing on both arms is pre-existing and not charged.
            if r.get("giga_failed"):
                gates.append("giga correctness: the candidate breaks " + "; ".join(
                    f"{f['check']} ({f['detail'][:120]})" for f in r["giga_failed"]))
            elif strict and r.get("giga_error"):
                invalid.append("giga correctness: " + r["giga_error"])
            continue
        if r.get("scenario") == "giga_continuity":
            # Continuity gate (verify/giga/CONTINUITY.md): a workflow the baseline keeps uninterrupted
            # under a load condition and the candidate interrupts; any state loss on the candidate.
            if r.get("continuity_broken"):
                gates.append("giga continuity: the candidate interrupts " + "; ".join(
                    f"{f['cell']} ({'; '.join(f.get('why') or [])[:100]})" for f in r["continuity_broken"]))
            if r.get("continuity_severity1"):
                gates.append("giga continuity SEVERITY-1 state loss: " + "; ".join(r["continuity_severity1"])[:300])
            continue
        if strict and (type(r.get("n")) is not int or type(r.get("verified")) is not int):
            continue  # cohort_errors already records malformed/missing counts
        if independent and not (r["n"] > 0 and 0 <= r["verified"] <= r["n"]):
            continue  # Malformed counts are missing authority, not an observed failure.
        if r.get("n") is not None and r.get("verified") is not None and r["verified"] < r["n"]:
            msg = f"{r['scenario']} block {r['block']} arm {r['arm']}: {r['verified']}/{r['n']} verified"
            (invalid if r["arm"] == "A" else gates).append(msg)
    correctness_failed = bool(gates)
    if invalid:
        return {"exam": exam, "profile": profile, "verdict": "FAIL" if independent and correctness_failed else "INVALID",
                "invalid": invalid, "gates": gates, "per_scenario": {}}
    by = {(r["block"], r["scenario"]): r for r in rows}
    # Only the timed scenarios say which arm a block ran. The giga correctness and continuity rows
    # always say arm B (they test the candidate) and carry the block they ran after: in a BAAB
    # confirmation that is block 1 = arm A, so they relabelled it B, left no A/B pair, and voided
    # every BAAB confirmation as "no complete A/B block pair" (release-prod-62b3e0c-confirm, 2026-10-18).
    arm = {r["block"]: r["arm"] for r in rows if r.get("scenario") in w}
    blocks = sorted(arm)
    pairs = [(b0, b1) for b0, b1 in zip(blocks[0::2], blocks[1::2]) if {arm[b0], arm[b1]} == {"A", "B"}]
    h = {s: [] for s in w}      # per scenario, one HL per pair
    d = []                      # per pair, the weighted log score
    for b0, b1 in pairs:
        ba, bb = (b0, b1) if arm[b0] == "A" else (b1, b0)
        tot, ok = 0.0, True
        for s, ws in w.items():
            ra, rb = by.get((ba, s)), by.get((bb, s))
            x = hl_log(units_of(ra), units_of(rb)) if ra and rb else None
            if x is None:
                ok = False
                continue
            h[s].append(x)
            tot += ws * x
        if ok:
            d.append(tot / W)
    n_p = len(d)
    if not n_p:
        # A candidate that failed every trial of a scenario leaves no units to pair.
        # That is the loudest FAIL there is, not a harness problem (red-team BROKEN,
        # 2026-10-16: a resume that always cold-boots read INVALID).
        return {"exam": exam, "profile": profile, "verdict": "FAIL" if gates else "INVALID",
                "invalid": [] if gates else ["no complete A/B block pair"], "gates": gates, "per_scenario": {}}
    s_r2 = statistics.variance(d) if n_p > 1 else 0.0
    nu0, sigma0 = aa["nu0"], aa["sigma0"]
    # Scenarios the A/A pool lacks: their part of the pair variance comes from the
    # rating itself, never below a conservative floor.
    miss_var = sum((w[s] / W) ** 2 * max(statistics.variance(h[s]) if len(h[s]) > 1 else 0.0, RESUME_FLOOR ** 2)
                   for s in aa.get("missing", []) if s in w)
    nu = nu0 + n_p - 1
    var = ((nu0 * sigma0 ** 2 + (n_p - 1) * s_r2) / nu if nu > 0 else s_r2) + miss_var
    se = math.sqrt(var / n_p)
    tq = t_quantile(0.975, max(nu, 1))
    L = statistics.mean(d)
    S, S_lo, S_hi = math.exp(L), math.exp(L - tq * se), math.exp(L + tq * se)
    per = {}
    for s in w:
        if not h[s]:
            continue
        th = statistics.mean(h[s])
        ps = aa.get("per_scenario", {}).get(s)
        own = statistics.variance(h[s]) if len(h[s]) > 1 else 0.0
        if ps:
            nus = ps["nu0"] + len(h[s]) - 1
            vs = (ps["nu0"] * ps["sigma0"] ** 2 + (len(h[s]) - 1) * own) / max(nus, 1)
        else:
            nus, vs = len(h[s]) - 1, max(own, RESUME_FLOOR ** 2)
        ses = math.sqrt(vs / len(h[s]))
        ts = t_quantile(0.975, max(nus, 1))
        a_units = [u for b0, b1 in pairs for r in [by.get(((b0 if arm[b0] == "A" else b1), s))] if r for u in units_of(r)]
        b_units = [u for b0, b1 in pairs for r in [by.get(((b1 if arm[b0] == "A" else b0), s))] if r for u in units_of(r)]
        per[s] = {"ratio": math.exp(th), "ci": [math.exp(th - ts * ses), math.exp(th + ts * ses)],
                  "base_p50": statistics.median(a_units) if a_units else None, "cand_p50": statistics.median(b_units) if b_units else None,
                  "base_p90": q(a_units, .9), "cand_p90": q(b_units, .9), "n": [len(a_units), len(b_units)],
                  "weight": w[s], "aa": bool(ps), "p": None}
        if math.exp(th) > 1 + REGRESSION_TOL and th - ts * ses > 0:
            gates.append(f"{s}: {100 * (math.exp(th) - 1):+.1f}% slower, 95% CI [{100 * (per[s]['ci'][0] - 1):+.1f}, {100 * (per[s]['ci'][1] - 1):+.1f}]%")
    # Validity (exam-v4): the client must see what the host reports. A candidate
    # that moves work past its own timing lines claims a host improvement the
    # client does not get. Per scenario, on the pooled samples of each arm:
    #   host_impr   = median(A host) - median(B host)
    #   client_impr = median(A client) - median(B client), with a 95% bootstrap CI
    # INVALID only when the host claims a MATERIAL improvement (>= 25 ms) and the
    # client's CI says it got less than half of it. A point comparison fired on
    # noise: #1595 (2026-10-15 23:45) local resume, host 6 ms, client -171 ms with
    # a ~600 ms client spread at n=8 (the previous run of the same binaries: -105 ms
    # the other way), and voided a -58% resume_remote win the client saw in full.
    # The other direction is a regression, not a validity problem: a client that is
    # significantly slower (CI wholly above max(25 ms, 5%) of the baseline) is a
    # FAIL gate even when the host's own timing did not move.
    timing, unconfirmed = {}, []
    for s_ in w:
        def pooled(arm, client):
            out = []
            for r in rows:
                if r["scenario"] == s_ and r["arm"] == arm and r.get("client_samples") and units_of(r):
                    out += list(r["client_samples"] if client else units_of(r))
            return out
        hA, hB, cA, cB = pooled("A", False), pooled("B", False), pooled("A", True), pooled("B", True)
        if not (hA and hB and cA and cB):
            continue
        host_impr = statistics.median(hA) - statistics.median(hB)
        client_impr = statistics.median(cA) - statistics.median(cB)
        if independent:
            client_pairs = []
            for b0, b1 in pairs:
                ba, bb = (b0, b1) if arm[b0] == "A" else (b1, b0)
                ra, rb = by[(ba, s_)], by[(bb, s_)]
                if not ra.get("client_samples") or not rb.get("client_samples"):
                    client_pairs = []
                    break
                client_pairs.append((ra["client_samples"], rb["client_samples"]))
            if len(client_pairs) != len(pairs):
                continue  # A measured subset cannot confirm the full host cohort.
            lo, hi = _boot_block_median_diff(client_pairs)
        else:
            lo, hi = _boot_median_diff(cA, cB)
        timing[s_] = {"host_impr_ms": round(host_impr, 1), "client_impr_ms": round(client_impr, 1),
                      "client_impr_ci_ms": [round(lo, 1), round(hi, 1)]}
        if host_impr >= 25.0 and hi < 0.5 * host_impr:
            return {"exam": exam, "profile": profile, "verdict": "FAIL" if independent and correctness_failed else "INVALID",
                    "gates": gates, "per_scenario": {},
                    "invalid": [f"{s_}: the host reports {host_impr:.0f} ms better, the client sees {client_impr:.0f} ms "
                                f"(95% CI {lo:.0f}..{hi:.0f}): work moved past the host's own timing?"], "timing": timing}
        if host_impr >= 25.0 and w[s_] >= 0.05 and lo <= 0:
            unconfirmed.append(f"{s_}: host {host_impr:.0f} ms better, the client's 95% CI {lo:.0f}..{hi:.0f} ms does not confirm it yet")
        tol = max(25.0, 0.05 * statistics.median(cA))
        if hi < -tol:
            gates.append(f"{s_}: the client sees {-client_impr:.0f} ms slower (95% CI {-hi:.0f}..{-lo:.0f} ms), "
                         f"whatever the host's own timing says")
    win_score = EXAMS[exam].get("win_score", WIN_SCORE)
    # The composite is a gate too. Per-scenario gates need each scenario's own CI to
    # clear +5 %, which the noisy dominant one (resume_remote) rarely does at 1-2
    # pairs: +300 ms on resume_remote alone, an 8.8 % slower composite with its CI
    # wholly above 1, rated NEUTRAL (red-team, 2026-10-16). Mirror of the WIN bar.
    if S_lo > 1 and S >= 2 - win_score:
        gates.append(f"composite: {100 * (S - 1):+.1f}% slower prod-weighted, 95% CI "
                     f"[{100 * (S_lo - 1):+.1f}, {100 * (S_hi - 1):+.1f}]%")
    # A WIN rests on what the client saw. Improvements the client did not confirm (no
    # client samples, e.g. hotgate, or a client CI reaching 0) are taken out of the
    # score for the WIN decision; regressions always count. The 25 ms "unconfirmed"
    # rule above covers big claims; this covers the many small ones a hill-climb can
    # stack below it (host-only claims are what moving work past a log line buys).
    L_conf = L
    legacy = not strict and not any(r.get("client_samples") for r in rows)
    for s_, x in ((s_, statistics.mean(h[s_])) for s_ in w if h[s_] and not legacy):
        tm = timing.get(s_)
        if x < 0 and not (tm and tm["client_impr_ci_ms"][0] > 0):
            L_conf -= (w[s_] / W) * x
    if independent and n_p < 2:
        unconfirmed.append("both arms must run in both block positions before a WIN")
    if gates:
        verdict = "FAIL"
    elif S_hi < 1 and S <= win_score and not unconfirmed and math.exp(L_conf) <= win_score:
        verdict = "WIN"
    else:
        verdict = "NEUTRAL"  # incl. a host-timed win the client has not confirmed: more pairs, never a WIN on host timing alone
    # What this rating could certify (80 % power, one-sided 5 %): the MDE above the bar.
    mde = 100 * ((1 - WIN_SCORE) + (NormalDist().inv_cdf(0.95) + NormalDist().inv_cdf(0.80)) * se)
    return {"exam": exam, "profile": profile, "verdict": verdict, "score": S, "log_score": L, "se": se,
            "pair_log_scores": [round(x, 6) for x in d], "sigma_pair": math.sqrt(var),
            "evalue": None if independent else evalue(d, math.sqrt(var)),
            **({"evalue_unavailable": "estimated A/A and candidate variance is not a fixed Gaussian null bound"}
               if independent else {}),
            "speedup_pct": round(100 * (1 - S), 2), "ci_pct": [round(100 * (1 - S_hi), 2), round(100 * (1 - S_lo), 2)],
            "tail_speedup_pct": None, "certifies_pct": round(mde, 2), "pairs": n_p, "per_scenario": per, "gates": gates,
            "scenarios_not_measured": dropped, "screening_only": screening, "timing": timing, "unconfirmed": unconfirmed,
            "score_client_confirmed": math.exp(L_conf),
            **_pws(exam, profile, per, S, S_lo, S_hi),
            "noise": {"pair_sd_pct": round(100 * math.sqrt(var), 3), "aa_sigma0_pct": round(100 * sigma0, 3), "aa_nu0": nu0,
                      "own_sd_pct": round(100 * math.sqrt(s_r2), 3) if n_p > 1 else None, "missing_from_aa": aa.get("missing", [])}}


# ───────────────────────── sequential early stop (stats-toolbox.md item 3) ─────────────────────────
# A rating looks after each ABBA block pair. O'Brien-Fleming boundaries over K
# planned looks, one-sided alpha 0.05 on "faster than the WIN bar":
#   z_k = (speedup above the bar) / se_k,  WIN early when z_k >= c * sqrt(K / k)
# (c: 1.645, 1.68, 1.71, 1.73 for K = 1..4). Non-binding futility: stop as NEUTRAL
# when z_k <= 0 before the last look (the observed speedup is not even above the
# bar). A broken baseline stops at once (INVALID). FAIL is decided only at the end:
# peeking for harm would need its own spending. Simulated (sigma_pair 0.57 %):
# ~1.2 pairs per rating on a mixed stream instead of 2, i.e. ~1.6x ratings/day.
OBF_C = {1: 1.645, 2: 1.68, 3: 1.71, 4: 1.73}


def interim(card, k, K):
    """Decision after look k of K planned (each look = one more ABBA pair)."""
    # A look comes every 2 blocks, so look 1 has seen only "A then B": arm and position are
    # the same thing there, and whatever the second block gains (a warmer cache) lands on B.
    # The host-vs-client check voided two unrelated ratings that way on 2026-10-18 (#1673,
    # #1679: host ~30 ms better on resume, client ~0, at one block per arm). INVALID stops a
    # rating only once both arms have run in both positions; the final card still decides.
    if card.get("verdict") == "INVALID" and (k >= 2 or k >= K):
        return {"decision": "STOP_INVALID", "k": k, "K": K}
    if card.get("verdict") == "INVALID":
        return {"decision": "CONTINUE", "k": k, "K": K, "invalid_unbalanced": card.get("invalid")}
    if card.get("se") is None or k >= K:
        return {"decision": "CONTINUE" if k < K else "FINAL", "k": k, "K": K}
    z = (-card["log_score"] - math.log(1 / WIN_SCORE)) / card["se"] if card["se"] > 0 else 0.0
    bound = OBF_C.get(K, 1.75) * math.sqrt(K / k)
    if card.get("gates"):
        return {"decision": "CONTINUE", "k": k, "K": K, "z": round(z, 2), "bound": round(bound, 2)}
    if z >= bound and (not EXAMS.get(card.get("exam"), {}).get("strict_evidence")
                       or card.get("verdict") == "WIN"):
        return {"decision": "STOP_WIN", "k": k, "K": K, "z": round(z, 2), "bound": round(bound, 2)}
    if z <= 0:
        return {"decision": "STOP_FUTILE", "k": k, "K": K, "z": round(z, 2), "bound": round(bound, 2)}
    return {"decision": "CONTINUE", "k": k, "K": K, "z": round(z, 2), "bound": round(bound, 2)}


# ───────────────────────── e-values and online FDR (stats-toolbox.md item 7) ─────────────────────────
# Per pair j: x_j = -d_j - ln(1/WIN_SCORE), the speedup above the WIN bar. A grid
# mixture of Gaussian likelihood ratios is an e-value for "speedup <= bar":
#   E = mean over D in GRID of exp(lambda * sum x_j - k * lambda^2 * sigma^2 / 2), lambda = D / sigma^2
# (valid under any stopping time, so early stops keep it honest). The leaderboard
# stream is controlled with e-LOND (Xu & Ramdas): the t-th confirmation is a
# discovery when E_t >= 1 / alpha_t, alpha_t = ALPHA * gamma_t * (R_{t-1} + 1), which
# keeps the false-discovery rate <= ALPHA over the whole stream, under any
# dependence. Never run e-BH over a growing board: its threshold rises with K and
# past WINs would flip.
EVALUE_GRID = (0.005, 0.01, 0.02, 0.04)
FDR_ALPHA = 0.05


def evalue(d, sigma):
    if not d or not sigma or sigma <= 0:
        return None
    sx = sum(-x - math.log(1 / WIN_SCORE) for x in d)
    k = len(d)
    vals = []
    for D in EVALUE_GRID:
        lam = D / sigma ** 2
        vals.append(math.exp(min(700.0, lam * sx - k * lam ** 2 * sigma ** 2 / 2)))
    return sum(vals) / len(vals)


def lond_gamma(t):
    """LORD's default spending sequence (Javanmard & Montanari 2018), sums to ~1."""
    t = max(t, 2)
    return 0.0772 * math.log(t) / (t * math.exp(math.sqrt(math.log(t))))


def elond(stream, alpha=FDR_ALPHA):
    """stream: e-values in arrival order. Returns (is_discovery, alpha_t) per item."""
    out, R = [], 0
    for t, e in enumerate(stream, 1):
        a_t = alpha * lond_gamma(t) * (R + 1)
        hit = e is not None and e >= 1 / a_t
        R += hit
        out.append((hit, a_t))
    return out


# ───────────────────────── power and allocation planner (stats-toolbox.md item 4) ─────────────────────────
# Variance components per scenario from the suite's own history (log units):
#   sigma_w  within a run (unit to unit), Qn of log units, median over runs
#   sigma_b  between runs beyond what sigma_w explains: Qn(run centers)^2 - c * sigma_w^2 / m
#            (c = pi/2: the run center is a median)
# A block pair's weighted log score then has variance
#   sigma_D^2 = 2 * sum_s (w_s/W)^2 * (sigma_b^2 + c * sigma_w^2 / m_s)
# which gives the effect K pairs certify (80 % power, one-sided 5 %, above the bar)
# and the Neyman split of units across scenarios for the same twin minutes.
UNIT_MINUTES = {"solo": 6 / 60, "burst4": 30 / 60 / 4, "hotgate": 30 / 60, "churn": 8 / 60, "resume": 25 / 60}


def plan(suite_rows, weights, pairs=2, units_now=None):
    units_now = units_now or {"solo": 12, "burst4": 3, "hotgate": 6, "churn": 12, "resume": 8}
    runs = [r for r in suite_rows if not r.get("invalid")]
    W = sum(weights.values())
    c = math.pi / 2
    comp, unknown = {}, []
    for s in weights:
        logs = []
        for r in runs:
            sc = (r.get("scenarios") or {}).get(s)
            if not sc or sc.get("invalid") or sc.get("error"):
                continue
            u = units_of({**sc, "scenario": s, "stat": (sc.get("stat") or {}).get("value")})
            if len(u) >= 2:
                logs.append([math.log(x) for x in u if x > 0])
        if len(logs) < 3:
            unknown.append(s)
            continue
        m = statistics.median(len(x) for x in logs)
        sw = statistics.median(qn_scale(x) for x in logs)
        centers = [statistics.median(x) for x in logs]
        s_center = qn_scale(centers)  # EMPIRICAL run-to-run spread of the center: units in a run are not iid
        sb2 = max(0.0, s_center ** 2 - c * sw ** 2 / m)
        comp[s] = {"sigma_w_pct": round(100 * sw, 3), "sigma_center_pct": round(100 * s_center, 3),
                   "sigma_b_pct": round(100 * math.sqrt(sb2), 3), "iid_predicted_center_pct": round(100 * math.sqrt(c * sw ** 2 / m), 3),
                   "units": m, "runs": len(logs)}
    # The pair variance uses the empirical center spread. (An iid-within-run model,
    # c*sigma_w^2/m, over-predicts it ~3x on churn/hotgate: their spread is a stable
    # bimodal shape, not noise, so the allocation hint below is only a hint.)
    var_pair = sum(2 * (weights[s] / W) ** 2 * (comp[s]["sigma_center_pct"] / 100) ** 2 for s in comp)
    for s in unknown:  # no history yet: the exam's conservative floor
        var_pair += 2 * (weights[s] / W) ** 2 * RESUME_FLOOR ** 2
    sd = math.sqrt(var_pair)
    zz = NormalDist().inv_cdf(0.95) + NormalDist().inv_cdf(0.80)
    certify = {k: round(100 * ((1 - WIN_SCORE) + zz * sd / math.sqrt(k)), 2) for k in (1, 2, 4, 8)}
    # Neyman: units proportional to w * sigma_w / sqrt(minutes per unit), same total minutes
    known = [s for s in comp]
    cur_min = sum(units_now.get(s, 0) * UNIT_MINUTES.get(s, 0.1) for s in known)
    score = {s: weights[s] * comp[s]["sigma_w_pct"] / math.sqrt(UNIT_MINUTES.get(s, 0.1)) for s in known}
    tot = sum(score[s] * math.sqrt(UNIT_MINUTES.get(s, 0.1)) for s in known) or 1
    neyman = {s: max(1, round(score[s] / tot * cur_min / math.sqrt(UNIT_MINUTES.get(s, 0.1)))) for s in known}
    return {"components": comp, "no_history": unknown, "pair_sd_pct": round(100 * sd, 3), "certifies_pct_by_pairs": certify,
            "pairs_planned": pairs, "units_now": {s: units_now.get(s) for s in weights}, "neyman_units": neyman}


def _pws(exam, profile, per, S, S_lo, S_hi):
    """exam-v4+: the objective in user-wait seconds per day saved on prod (positive =
    saved), per scenario and in total, with the score's CI mapped through."""
    total = EXAMS[exam].get("prod_wait_s_per_day")
    if not total:
        return {}
    w = EXAMS[exam]["weights"][profile]
    W = sum(v for v in w.values() if v)
    by = {s: round(total * (w[s] / W) * (1 - v["ratio"])) for s, v in per.items() if w.get(s)}
    return {"wait_s_saved_per_day": round(total * (1 - S)), "wait_s_saved_ci": [round(total * (1 - S_hi)), round(total * (1 - S_lo))],
            "wait_s_saved_by_scenario": by, "prod_wait_s_per_day": total, "uncovered": EXAMS[exam].get("uncovered")}
