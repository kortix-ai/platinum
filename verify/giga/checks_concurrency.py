"""Concurrency: racing calls on one sandbox never 5xx and never double-act; parallel
creates are distinct; bursts are admitted or refused with a known code; capacity returns
after create+delete (verify/e2e-deep.sh D 17-19, E 20-22, K 42; e2e-30 30)."""
from __future__ import annotations

import time

import gutil as g
from core import Fail, Skip, check


@check("concurrency.parallel_delete_one_sandbox", "concurrency")
def parallel_delete(ctx):
    """5 parallel DELETEs of one sandbox: at least one 2xx, the rest 2xx/4xx, never 5xx (e2e-deep 20)."""
    sid, _ = ctx.create()
    codes = g.parallel(5, lambda i: ctx.req("DELETE", f"/v1/sandboxes/{sid}", retry_503=False, retry_429=False)[0])
    ctx.metric("codes", sorted(codes))
    if not any(200 <= c < 300 for c in codes) or any(c >= 500 or c == 0 for c in codes):
        raise Fail(f"parallel DELETE codes {sorted(codes)}")


STOP_BUDGET_ROUNDS = 3
STOP_BUDGET_REFILL_S = 2


@check("concurrency.parallel_stop_one_sandbox", "concurrency")
def parallel_stop(ctx):
    """5 parallel stops of one running sandbox: at least one 200|202, the rest 200|202|409|429, never anything
    else, and it ends stopped (e2e-deep 21).

    429 is the org mutation budget (PT_ORG_MUT_RATE/BURST, 20/s, 60 burst), not the stop path: the suite's other
    checks share this org, and on the lane (2026-11-11) they spent up to 66 mutations in a second, so 3 of these 5
    stops were refused cleanly, [200, 409, 429, 429, 429], in 5 of ~18 runs across unrelated PRs. A refused stop
    still has to leave one that took and the box stopped; a 5xx or any other 4xx still fails.

    A round in which all five are 429 never reached the stop path, so it judged nothing: on the lane (2026-11-15,
    #3414 rolled on 7635ba5e8) the budget was empty and all five came back [429, 429, 429, 429, 429], failing a
    web-only PR (1 of the 11 lane rolls kept). Such a round is run again once the budget refills (2 s is 40 tokens
    at 20/s), at most STOP_BUDGET_ROUNDS rounds; the first round that reached the stop path is the one judged, and
    STOP_BUDGET_ROUNDS all-429 rounds still fail."""
    sid, _ = ctx.create()
    for attempt in range(1, STOP_BUDGET_ROUNDS + 1):
        codes = sorted(g.parallel(5, lambda i: ctx.req("POST", f"/v1/sandboxes/{sid}/stop", {}, retry_503=False, retry_429=False)[0]))
        if any(c != 429 for c in codes):
            break
        ctx.note(f"stop round {attempt}: all five refused by the org mutation budget")
        if attempt < STOP_BUDGET_ROUNDS:
            time.sleep(STOP_BUDGET_REFILL_S)
    ctx.metric("codes", codes)
    if not any(c in (200, 202) for c in codes) or any(c not in (200, 202, 409, 429) for c in codes):
        raise Fail(f"parallel stop codes {codes}" + (f" after {attempt} rounds" if attempt > 1 else ""))
    ctx.wait_state(sid, {"stopped"}, timeout=180)


@check("concurrency.parallel_creates_distinct", "concurrency", cost="heavy")
def parallel_create(ctx):
    """5 concurrent creates yield 5 distinct running sandboxes (warm-pool claim race, e2e-deep 42)."""
    def one(i):
        try:
            return ctx.create(metadata={"giga_par": str(i)})[0]
        except Fail as e:
            return f"FAIL:{e}"
    ids = g.parallel(5, one)
    ok = [x for x in ids if x.startswith("sbx_")]
    if len(ok) != 5 or len(set(ok)) != 5:
        raise Fail(f"5 parallel creates -> {len(ok)} ok, {len(set(ok))} distinct: {[x[:40] for x in ids if not x.startswith('sbx_')][:2]}")


BURST_BUDGET_ROUNDS = 3
BURST_BUDGET_REFILL_S = 5


@check("concurrency.burst_20_admitted_or_refused_cleanly", "concurrency", cost="heavy")
def burst_20(ctx):
    """20 simultaneous creates: each gets an id or a 429/503 with a machine code; nothing else (e2e-deep 22).

    A burst refused whole with 429s never reached the create path: the org's budget (its write bucket, its
    resource pool or its starts in flight) was already spent, and the heavy tier runs six checks at once in one
    org. Staging gate ca3144aac (lane, 2026-11-19 23:58:49): 66 creates by sibling checks in the minute before,
    then all 20 of this burst 429 in 355 ms, "nothing admitted". Such a round is raced again after
    BURST_BUDGET_REFILL_S, at most BURST_BUDGET_ROUNDS rounds; the first round that reached the create path is
    the one judged, and BURST_BUDGET_ROUNDS whole-refused rounds still fail. The refusal codes are kept."""
    ctx.reserve(20)
    body = {"template": ctx.t.template, "cpu": ctx.t.shape[0], "ram_mb": ctx.t.shape[1], "disk_gb": ctx.t.shape[2],
            "metadata": {"giga_run": ctx.run_id, "giga_burst": "1"}}
    for attempt in range(1, BURST_BUDGET_ROUNDS + 1):
        res = g.parallel(20, lambda i: ctx.req("POST", "/v1/sandboxes", body, timeout=180, retry_503=False, retry_429=False))
        ok, refused, other, why = 0, 0, [], {}
        for code, b, _ in res:
            if isinstance(b, dict) and b.get("id"):
                ok += 1
                ctx.adopt(b["id"])
            elif code in (429, 503) and isinstance(b, dict) and (b.get("code") or b.get("error")):
                refused += 1
                key = f"{code} {b.get('code') or 'no-code'}" + (f"/{b['bucket']}" if b.get("bucket") else "")
                why[key] = why.get(key, 0) + 1
            else:
                other.append(f"{code}:{str(b)[:60]}")
        if ok or other or any(not k.startswith("429 ") for k in why):
            break
        ctx.note(f"burst round {attempt}: all 20 refused by the org's budget {why}")
        if attempt < BURST_BUDGET_ROUNDS:
            time.sleep(BURST_BUDGET_REFILL_S)
    ctx.metric("admitted", ok)
    ctx.metric("refused", refused)
    ctx.metric("refusals", why)
    if other:
        raise Fail(f"burst of 20: {ok} ok, {refused} refused, {len(other)} other: {other[:3]}")
    if ok == 0:
        raise Fail(f"burst of 20: nothing admitted {why}" + (f" after {attempt} rounds" if attempt > 1 else ""))


def stable_value(read, reads=3, gap=3.0, limit=60.0, sleep=time.sleep, clock=time.time):
    """The value read() settles on: `reads` equal reads in a row, `gap` s apart, within
    `limit` s. None when it never settles (the fleet is not quiet)."""
    end, run, last = clock() + limit, 0, None
    while True:
        v = read()
        run = run + 1 if v == last else 1
        last = v
        if run >= reads:
            return v
        if clock() + gap > end:
            return None
        sleep(gap)


def released(alloc, base, peak, own):
    """Our boxes' allocation is back: the fleet is at or under its baseline, or under the peak
    by everything our creates took (a box of someone else's that came back meanwhile does
    not hold the check, 876e15ca8 gate 2026-11-14: base 62, usually 70)."""
    return alloc <= base or (own > 0 and alloc <= peak - own)


@check("concurrency.capacity_returns_after_create_delete", "concurrency", cost="destructive")
def capacity_returns(ctx):
    """Host cpu_allocated returns to its baseline after 5 create+delete (e2e-deep 18-19). Twin only:
    reads /v1/admin/hosts with the bench admin token and needs a quiet fleet: the baseline is read
    once the fleet total has settled (3 equal reads), and the check skips when it never does."""
    tok = g.admin_token(ctx)

    def alloc():
        code, body = g.raw(ctx, "GET", "/v1/admin/hosts", auth=False, headers={"Authorization": f"Bearer {tok}"})
        rows = g.jbody(body)
        rows = rows if isinstance(rows, list) else (rows or {}).get("hosts") or []
        return sum(int(h.get("cpu_allocated") or h.get("cpuAllocated") or 0) for h in rows)
    # 876e15ca8 gate 2026-11-14: the destructive phase starts while the heavy phase's boxes
    # are still settling; a base read mid-churn (62, against 70 on 13 earlier gates) left the
    # check waiting for a total another box had already raised again.
    base = stable_value(alloc)
    if base is None:
        raise Skip("the fleet's cpu_allocated never settled for 9 s within 60 s: not a quiet fleet")
    ids = []
    for _ in range(5):
        ids.append(ctx.create()[0])
    peak = alloc()
    own = 0
    for sid in ids:
        code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=20)
        own += int((b or {}).get("cpu") or 0) if code == 200 and isinstance(b, dict) else 0
    ctx.metric("cpu_allocated", {"base": base, "peak": peak, "own": own})
    for sid in ids:
        ctx.delete(sid)
    last = [None]

    def back():
        a = last[0] = alloc()
        return [a] if released(a, base, peak, own) else None   # a list: 0 allocated is falsy
    try:
        final = g.until(back, 90, 3, "our boxes' cpu_allocated released")[0]
    except Fail:
        raise Fail(f"cpu_allocated not back in 90 s: base {base}, peak {peak}, our boxes {own}, last {last[0]}")
    ctx.metric("cpu_allocated", {"base": base, "peak": peak, "own": own, "final": final})
    if peak <= base:
        raise Fail(f"creates did not raise cpu_allocated ({base} -> {peak}): accounting not observed")
