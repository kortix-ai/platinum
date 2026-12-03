"""GET /v1/browsers v2: the keyset cursor, the status filter and the stored end of a browser.

`browsers.list_cursor` makes no sandbox. It reads the org's browser history (status=all) once as a
single page, then pages through the same list two rows at a time by `next_cursor`, and asserts that
the pages are that single read exactly, in order: no id twice, none missing, each page at most its
limit, `next_cursor` null only on the last page. Rows created while it pages are newer than the
single read and never appear after the first page. A tampered cursor, a cursor sent with other
filters and a cursor sent with an offset are each a 400.

`browsers.list_paging` creates three browsers, pages through the browsers created since it began
(status=all&created_after) one at a time, and creates a fourth between the first two pages: the
three come back once each, newest first, and the fourth never shows on a later page, only on a
fresh first page. It then deletes all four: the default list (live browsers) no longer shows them,
status=ended does, each with end_reason `deleted`, and a get of one still answers with it.
Every browser it creates is deleted in a finally, and its sandbox is adopted by the run.
"""
import base64
import json
import time
import urllib.parse
from datetime import datetime, timedelta, timezone

from checks_browsers import _create_running, browsers_on, failure_metric
from core import Fail, Skip, check

_PAGE = 2
_MAX_PAGES = 60


def _page(ctx, query):
    code, b, _ = ctx.req("GET", f"/v1/browsers?{query}", retry_503=False)
    if code != 200 or not isinstance(b, dict) or not isinstance(b.get("rows"), list) or not isinstance(b.get("has_more"), bool):
        raise Fail(f"GET /v1/browsers?{query[:120]} -> {code}: {str(b)[:200]}")
    if "next_cursor" not in b:
        raise Fail(f"GET /v1/browsers answered {sorted(b)} with no next_cursor: this API does not page by cursor")
    return b


def _key(row):
    return (str(row.get("created_at")), str(row.get("id")))


def _walk(ctx, query, limit, between=None):
    """Every page of `query` by cursor: (ids in order, pages). `between(i)` runs after page i."""
    ids, pages = [], 0
    cursor = None
    while True:
        q = f"{query}&limit={limit}" + (f"&cursor={urllib.parse.quote(cursor)}" if cursor else "")
        b = _page(ctx, q)
        pages += 1
        if len(b["rows"]) > limit:
            raise Fail(f"page {pages} holds {len(b['rows'])} rows, over its limit {limit}")
        ids += [r["id"] for r in b["rows"]]
        if between:
            between(pages)
        if not b["has_more"]:
            if b["next_cursor"] is not None:
                raise Fail(f"the last page (page {pages}) still carries a next_cursor")
            return ids, pages, b
        if not isinstance(b["next_cursor"], str) or not b["next_cursor"]:
            raise Fail(f"page {pages} says has_more but carries no next_cursor")
        if pages >= _MAX_PAGES:
            return ids, pages, b
        cursor = b["next_cursor"]


def _dupes(ids):
    seen, out = set(), []
    for i in ids:
        if i in seen:
            out.append(i)
        seen.add(i)
    return out


def _refused(ctx, query, want_code):
    code, b, _ = ctx.req("GET", f"/v1/browsers?{query}", retry_503=False)
    if code != 400 or not isinstance(b, dict) or b.get("code") != want_code:
        raise Fail(f"GET /v1/browsers?{query[:80]}... -> {code} {str(b)[:160]}, want 400 {want_code}")


def _tampered(cursor):
    """The same cursor with its position moved and the old signature kept."""
    prefix, body, sig = cursor.split(".")
    pad = "=" * (-len(body) % 4)
    pos = json.loads(base64.urlsafe_b64decode(body + pad))
    pos["t"] = "2099-01-01T00:00:00.000Z"
    moved = base64.urlsafe_b64encode(json.dumps(pos, separators=(",", ":")).encode()).decode().rstrip("=")
    return f"{prefix}.{moved}.{sig}"


@check("browsers.list_cursor", "browsers", kind="correctness", cost="light")
def browsers_list_cursor(ctx):
    """Paging the org's browser history by cursor returns one single read exactly: no repeat, no gap, in order."""
    code, _, _ = ctx.req("GET", "/v1/browsers?limit=1", retry_503=False)
    if code == 404:
        raise Skip("browsers are switched off on this target")
    with failure_metric(ctx):
        ref = _page(ctx, "status=all&limit=100")["rows"]
        if len(ref) < 3:
            raise Skip(f"this org has {len(ref)} browser(s) in its history: fewer than 3 to page through")
        head = _key(ref[0])
        ids, pages, _ = _walk(ctx, "status=all", _PAGE)
        # Rows created since the single read are newer than its first row: they may only lead the
        # first page. Everything else must be the single read's rows, in its order.
        by_id = {r["id"]: r for r in ref}
        fresh = [i for i in ids if i not in by_id]
        paged = [i for i in ids if i in by_id]
        dupes = _dupes(ids)
        if dupes:
            raise Fail(f"{len(dupes)} id(s) on two pages: {dupes[:5]}")
        want = [r["id"] for r in ref[:len(paged)]]
        if paged != want:
            gone = [i for i in want if i not in paged]
            raise Fail(f"paging by cursor returned {len(paged)} of the single read's first {len(want)} rows; "
                       f"missing or out of order from {gone[:5] or paged[:5]}")
        if len(ref) < 100 and pages < _MAX_PAGES and len(paged) != len(ref):
            raise Fail(f"the walk ended after {len(paged)} of {len(ref)} rows")
        ctx.metric("paged_rows", len(paged))
        ctx.metric("pages", pages)
        ctx.metric("created_while_paging", len(fresh))
        if fresh:
            ctx.note(f"{len(fresh)} browser(s) created while paging, each newer than {head[0]}")

        first = _page(ctx, "status=all&limit=1")
        c = first["next_cursor"]
        _refused(ctx, f"status=all&limit=1&cursor={urllib.parse.quote(_tampered(c))}", "invalid_cursor")
        _refused(ctx, f"status=ended&limit=1&cursor={urllib.parse.quote(c)}", "invalid_cursor")
        _refused(ctx, f"status=all&limit=1&offset=1&cursor={urllib.parse.quote(c)}", "bad_request")
        second = _page(ctx, f"status=all&limit=1&cursor={urllib.parse.quote(c)}")
        if second["rows"] and second["rows"][0]["id"] == first["rows"][0]["id"]:
            raise Fail("the cursor's page repeats the row the page before it ended on")


@check("browsers.list_paging", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_list_paging(ctx):
    """Browsers created while a caller pages never repeat or push a row out; deleted ones end with end_reason deleted."""
    with browsers_on(ctx), failure_metric(ctx):
        _list_paging(ctx)


def _list_paging(ctx):
    # A second's margin for a clock that runs ahead of the API's; the window holds only what this
    # check and anything running beside it created.
    since = (datetime.now(timezone.utc) - timedelta(seconds=1)).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
    made = []
    try:
        for _ in range(3):
            bid, _, _ = _create_running(ctx)
            made.append(bid)
            time.sleep(0.01)
        window = f"status=all&created_after={urllib.parse.quote(since)}"
        ref = _page(ctx, f"{window}&limit=100")["rows"]
        ref_ids = [r["id"] for r in ref]
        if [m for m in made if m not in ref_ids]:
            raise Fail(f"the window lists {ref_ids}, not every browser this check made ({made})")

        late = []

        def create_between(page):
            if page == 1:
                late.append(_create_running(ctx)[0])
                made.append(late[0])

        ids, pages, _ = _walk(ctx, window, 1, between=create_between)
        dupes = _dupes(ids)
        if dupes:
            raise Fail(f"{len(dupes)} id(s) on two pages: {dupes}")
        if late[0] in ids:
            raise Fail(f"the browser created after the first page showed on page {ids.index(late[0]) + 1}")
        # Anything another check created after the single read is newer than all of it, so it can
        # only lead the first page; the rest must be the single read, in its order.
        extra = [i for i in ids if i not in ref_ids]
        if ids[:len(extra)] != extra:
            raise Fail(f"rows outside the single read appear after its rows: {extra}")
        if ids[len(extra):] != ref_ids:
            raise Fail(f"paging returned {ids[len(extra):]}, the single read {ref_ids}")
        for m in made[:3]:
            if ids.count(m) != 1:
                raise Fail(f"{m} came back {ids.count(m)} times")
        fresh = [r["id"] for r in _page(ctx, f"{window}&limit=100")["rows"]]
        if late[0] not in fresh:
            raise Fail(f"a fresh first page does not show the browser created while paging: {fresh}")
        ctx.metric("paged_ids", len(ids))
        ctx.metric("pages", pages)

        for bid in made:
            code, b, _ = ctx.req("DELETE", f"/v1/browsers/{bid}")
            if code != 200:
                raise Fail(f"DELETE {bid} -> {code}: {str(b)[:160]}")
        live = [r["id"] for r in _page(ctx, f"created_after={urllib.parse.quote(since)}&limit=100")["rows"]]
        if any(m in live for m in made):
            raise Fail(f"the default list still shows deleted browsers: {[m for m in made if m in live]}")
        ended = {r["id"]: r for r in _page(ctx, f"status=ended&created_after={urllib.parse.quote(since)}&limit=100")["rows"]}
        for m in made:
            r = ended.get(m)
            if not r or r.get("status") != "deleted" or r.get("end_reason") != "deleted" or not r.get("ended_at"):
                raise Fail(f"status=ended shows {m} as {r and {k: r.get(k) for k in ('status', 'end_reason', 'ended_at')}}")
        code, one, _ = ctx.req("GET", f"/v1/browsers/{made[0]}")
        if code != 200 or one.get("end_reason") != "deleted":
            raise Fail(f"GET of a deleted browser -> {code}: {str(one)[:160]}")
        ctx.metric("ended_listed", len(made))
    finally:
        for bid in made:
            ctx.req("DELETE", f"/v1/browsers/{bid}")
