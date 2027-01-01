"""The Usage group's next-limit row (apps/web/app/dashboard/PlanPanel.tsx NextLimitRow, mounted by OrganizationTab.tsx).

Owners and admins see one row under the pool meters: the pool of the NEXT tier and what is still missing for it,
with one quiet action to Billing. The row has two halves, and this check reads both the way a browser would:

1. The served /dashboard scripts carry the row ("Next limit: " survives minification as a literal). A rollback of
   the web change fails it.
2. GET /v1/billing/tier, as the target org's owner key, answers 200 with the contract the row reads: when the
   org is on automatic tiers below the top rung, `next.tier` names a rung of `ladder` that publishes a finite
   pool (vCPU, RAM, disk) and `next.missing` is a list of strings. An org with automatic upgrades off, a hand-set
   plan or the top rung gets no row, and the check says so instead of inventing one.

The halves are independent. A key that cannot read /v1/billing/tier (403: owner/admin only) skips only half 2,
with a note; half 1 still runs, so a rollback of the web change fails the check on any target key. Neither half
needs an org on automatic tiers.

Origins as in checks_web_cm: the target's public web, or this checkout's web app served locally on a target with
no public web (the lane). Read-only, safe on prod.
"""
from __future__ import annotations

import math
import time
import urllib.parse

import checks_web_balance_art as art
import checks_web_cm as web
from core import Fail, Skip, check

MARKERS = ("Next limit: ",)


def missing_markers(js: str) -> list[str]:
    """The markers the scripts do not carry; [] = the row is there."""
    return [m for m in MARKERS if m not in js]


def tier_contract_problems(s) -> tuple[list[str], bool]:
    """(problems, row_expected) for one GET /v1/billing/tier body. row_expected is False when the server
    gives no next step (automatic upgrades off, a hand-set plan, the top rung): the dashboard shows no row."""
    if not isinstance(s, dict):
        return [f"body is {type(s).__name__}, not an object"], False
    if not isinstance(s.get("enabled"), bool) or not isinstance(s.get("managed"), bool):
        return ["enabled/managed are not booleans"], False
    if not (s["enabled"] and s["managed"]) or s.get("next") in (None, {}):
        return [], False
    nxt = s["next"]
    problems = []
    if not isinstance(nxt.get("tier"), str) or not nxt["tier"]:
        problems.append("next.tier is not a tier name")
    missing = nxt.get("missing")
    if not isinstance(missing, list) or not all(isinstance(m, str) for m in missing):
        problems.append(f"next.missing is not a list of strings: {missing!r}"[:160])
    ladder = s.get("ladder")
    if not isinstance(ladder, list):
        return problems + ["ladder is missing while next is set"], True
    rung = next((r for r in ladder if isinstance(r, dict) and r.get("tier") == nxt.get("tier")), None)
    if rung is None:
        return problems + [f"next.tier {nxt.get('tier')!r} is not a rung of ladder"], True
    lim = rung.get("limits") or {}
    for k in ("poolCpu", "poolRamMb", "poolDiskGb"):
        v = lim.get(k)
        if not isinstance(v, (int, float)) or isinstance(v, bool) or not math.isfinite(v) or v <= 0:
            problems.append(f"next rung's limits.{k} is {v!r}, wanted a positive number")
    return problems, True


@check("web.usage_next_limit", "web", kind="correctness", cost="light")
def web_usage_next_limit(ctx):
    """/dashboard ships the Usage group's next-limit row, and /v1/billing/tier answers the shape it reads."""
    _assert_tier_contract(ctx)
    origin = web.web_origin(ctx.t.api)
    if not origin:
        with web._local_origin(ctx.note) as local:
            ctx.note("dashboard served by this checkout: local next start (no public web on this target)")
            return _assert_bundle(ctx, local)
    return _assert_bundle(ctx, origin)


def _assert_tier_contract(ctx):
    """Half 2. A 403 (the key is not an owner/admin; the row is owner/admin only too) skips this half only."""
    code, body, _ = ctx.req("GET", "/v1/billing/tier")
    if code == 403:
        ctx.note("API contract half skipped: the target key cannot read /v1/billing/tier (owner/admin only, like the "
                 "row); the /dashboard bundle half still runs")
        return
    if code != 200:
        raise Fail(f"GET /v1/billing/tier -> {code}, wanted 200")
    problems, row_expected = tier_contract_problems(body)
    ctx.metric("usage_next_limit_row_expected", 1 if row_expected else 0)
    if problems:
        raise Fail(f"/v1/billing/tier does not carry what the next-limit row reads: {problems[:3]}")
    if not row_expected:
        ctx.note(f"this org gets no row (enabled={body.get('enabled')}, managed={body.get('managed')}, next={body.get('next')!r})")


def _assert_bundle(ctx, origin: str):
    t0 = time.perf_counter()
    code, hdrs, body, _ = web._fetch(f"{origin}/dashboard")
    if web._behind_sso(code, hdrs):
        raise Skip(f"{origin} is behind Vercel SSO for anonymous visitors ({code})")
    if code != 200:
        raise Fail(f"GET {origin}/dashboard -> {code}, wanted 200")
    srcs = art.scripts(body)
    if not srcs:
        raise Fail("/dashboard loads no script")
    js, bad = [], []
    for src in srcs:
        scode, _, sbody, _ = web._fetch(urllib.parse.urljoin(f"{origin}/dashboard", src))
        if scode != 200:
            bad.append(f"{src} -> {scode}")
        else:
            js.append(sbody)
    if bad:
        raise Fail(f"/dashboard scripts that do not load: {bad[:4]}")
    missing = missing_markers("\n".join(js))
    ctx.metric("usage_next_limit_markers", len(MARKERS) - len(missing))
    ctx.metric("usage_next_limit_ms", round((time.perf_counter() - t0) * 1000.0, 1))
    if missing:
        raise Fail(f"none of the {len(srcs)} scripts /dashboard loads carries {missing} (app/dashboard/PlanPanel.tsx NextLimitRow)")
