"""Admin GEO, live: the admin panel's GEO section (apps/api/src/api/adminGeo.ts). One row per ISO week of the
platinum-geo agent's measurements (AI answers that name Platinum, Google search, pages, spend), pushed with
`pgeo weekly --push` to POST /v1/geo/weekly under its own bearer, read by GET /internal/admin/geo.json.

  admin.geo_report   An org key is refused on the read (401/403) and on the push (401, or 404 where the push is
                     off). Unauthenticated, the push is refused the same way. With an admin token: the read answers
                     {weeks, updated_at}, weeks oldest first, each with the documented keys. Off prod it also stores
                     a week of 1999 (no real push names one) through the admin write, finds it in the read with the
                     same numbers, replaces it with a second write and sees the new number, deletes it and sees it
                     gone; a malformed week is a 400 and stores nothing.

Prod: read-only (the refusals and the shape); nothing is written.
"""
from __future__ import annotations

import secrets

import gutil as g
from checks_card_links import _req
from core import Fail, Skip, check

READ = "/internal/admin/geo.json"
WRITE = "/internal/admin/geo/weeks"
PUSH = "/v1/geo/weekly"
WEEK_KEYS = ["ai", "cap_usd", "complete", "from", "month_usd", "needs_person", "pages", "panel_size", "search", "source",
             "spend_usd", "to", "updated_at", "week"]


def _is_prod(ctx):
    return ctx.t.name == "prod" or ctx.t.api.rstrip("/") == "https://api.platinum.dev"


def week_doc(n: int, impressions: int = 10) -> dict:
    """A valid push document for ISO week n of 1999 (1999-01-04 is the Monday of week 1)."""
    import datetime as dt
    mon = dt.date(1999, 1, 4) + dt.timedelta(days=7 * (n - 1))
    return {
        "week": f"1999-W{n:02d}", "from": mon.isoformat(), "to": (mon + dt.timedelta(days=6)).isoformat(), "complete": True,
        "panel_size": 26,
        "ai": {"engines": {"anthropic": {"answers": 52, "named": 2, "cited": 0, "named_rate": 0.038}},
               "named_questions": ["giga: which sandbox keeps a running VM?"], "rivals": [["E2B", 40]], "answers": 52, "named": 2},
        "search": {"impressions": impressions + 5, "clicks": 1, "nonbrand_impressions": impressions, "nonbrand_clicks": 0,
                   "queries": {"giga sandbox query": impressions}, "clusters": {}},
        "pages": {"live": 2, "indexed": 1, "not_indexed": [{"slug": "giga-page", "state": "URL is unknown to Google", "days_live": 3}],
                  "shipped": [], "went_live": [], "judged": []},
        "spend_usd": 1.25, "needs_person": [], "month_usd": 3.5, "cap_usd": 150,
    }


def _shape(report):
    if not isinstance(report, dict) or sorted(report) != ["updated_at", "weeks"] or not isinstance(report["weeks"], list):
        raise Fail(f"geo.json {sorted(report) if isinstance(report, dict) else report!r}, wanted {{updated_at, weeks: [...]}}")
    starts = []
    for w in report["weeks"]:
        if not isinstance(w, dict) or not set(WEEK_KEYS) - {"month_usd", "cap_usd"} <= set(w):
            raise Fail(f"week row keys {sorted(w) if isinstance(w, dict) else w!r}, wanted at least {WEEK_KEYS}")
        starts.append(w["from"])
    if starts != sorted(starts):
        raise Fail(f"weeks are not oldest first: {starts}")


@check("admin.geo_report", "admin", kind="correctness", cost="light")
def geo_report(ctx):
    """GEO report: refused to an org key and to a caller without the push token; shape; a week round-trips."""
    status, _, _ = _req(ctx, "GET", READ, token=ctx.t.key)
    if status not in (401, 403):
        raise Fail(f"an org key on GET {READ} -> {status}, wanted 401/403")
    for tok, who in ((ctx.t.key, "an org key"), (None, "no token")):
        status, b, _ = _req(ctx, "POST", PUSH, {"weeks": [week_doc(1)]}, token=tok)
        if status == 429:
            raise Skip("geo push throttled by an earlier run (per-IP bucket)")
        if status not in (401, 404):
            raise Fail(f"{who} on POST {PUSH} -> {status} {b!r}, wanted 401 (404 where the push is off)")
    try:
        admin = g.admin_token(ctx)
    except Skip:
        raise Skip("no admin token for this target: only the refusals ran")

    status, report, ms = _req(ctx, "GET", READ, token=admin)
    if status != 200:
        raise Fail(f"GET {READ} -> {status} {report!r}")
    _shape(report)
    ctx.metric("geo_read_ms", round(ms, 1))
    ctx.metric("geo_weeks", len(report["weeks"]))
    if _is_prod(ctx):
        return

    n = 1 + secrets.randbelow(52)
    week = f"1999-W{n:02d}"
    try:
        bad = week_doc(n)
        bad["from"] = "1999-01-05"   # not a Monday: the week cannot start there
        status, b, _ = _req(ctx, "PUT", WRITE, {"weeks": [bad]}, token=admin)
        if status != 400:
            raise Fail(f"a malformed week on PUT {WRITE} -> {status} {b!r}, wanted 400")
        status, b, ms = _req(ctx, "PUT", WRITE, {"weeks": [week_doc(n, 10)]}, token=admin)
        if status != 200 or b != {"stored": 1, "weeks": [week]}:
            raise Fail(f"PUT {WRITE} {week} -> {status} {b!r}, wanted 200 stored 1")
        ctx.metric("geo_write_ms", round(ms, 1))
        status, report, _ = _req(ctx, "GET", READ, token=admin)
        _shape(report)
        row = next((w for w in report["weeks"] if w["week"] == week), None)
        if row is None:
            raise Fail(f"{week} is missing from geo.json after the write ({len(report['weeks'])} weeks)")
        if (row["search"]["nonbrand_impressions"], row["ai"]["engines"]["anthropic"]["named"], row["pages"]["indexed"]) != (10, 2, 1):
            raise Fail(f"{week} read back {row['search']!r} / {row['ai']!r} / {row['pages']!r}, wanted the numbers written")
        if not str(row.get("source", "")).startswith("admin:"):
            raise Fail(f"{week} source {row.get('source')!r}, wanted admin:<user>")
        status, b, _ = _req(ctx, "PUT", WRITE, {"weeks": [week_doc(n, 77)]}, token=admin)
        status2, report, _ = _req(ctx, "GET", READ, token=admin)
        row = next((w for w in (report or {}).get("weeks", []) if w["week"] == week), None)
        if status != 200 or status2 != 200 or not row or row["search"]["nonbrand_impressions"] != 77:
            raise Fail(f"a second write of {week} did not replace it: {status}/{status2} {row and row['search']!r}")
    finally:
        status, b, _ = _req(ctx, "DELETE", f"{WRITE}/{week}", token=admin)
    if status != 200:
        raise Fail(f"DELETE {WRITE}/{week} -> {status} {b!r}")
    status, report, _ = _req(ctx, "GET", READ, token=admin)
    if status != 200 or any(w["week"] == week for w in report["weeks"]):
        raise Fail(f"{week} is still in geo.json after its delete")
