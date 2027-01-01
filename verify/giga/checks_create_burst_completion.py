"""A burst of creates runs whole, and each create's host completion is audited once, in its own org.

Every statement the control plane sends is built by drizzle, and patches/drizzle-orm@0.45.2.patch builds them for less
CPU: revision 2, a single-pass builder, is() answered once per prototype and type, and a transaction's relational query
builders made on first use; revision 3, a plain chunk's branch taken on one read of its prototype, prepareTyping answered
per encoder prototype, a nested SQL's config reused. Every id the burst mints (commands, audit rows, billing events) is a
ulid drawn from a random-byte pool (patches/ulid@2.4.0.patch), and the running report's exec route prime and the
create's webhook import their modules once (apps/api/src/importOnce.ts). The one-trip completion of a running report (hosts.complete_pipelined) locks the
sandbox's row reading the 4 columns it uses instead of 77 (apps/api/src/api/hosts.ts oneTripSandboxLock). The text and
parameters of every statement are held to drizzle 0.45.2's own by apps/api/src/db/drizzleBuild.test.ts, the lock by
hosts.oneTripLock.test.ts, the completion by hosts.complete-one-trip.int.test.ts against Postgres; this is the live
smoke test: 18 creates sent at once, each waited to running, each answers one exec, and the org's audit log holds
exactly one host completion row for each (host.sandbox.create.done, or host.sandbox.restore_clone.done for a create
restored from its template's snapshot). It changes no setting. Without audit access (a key that is not an org owner/admin) the audit part is noted, not
failed. Every sandbox is deleted.
"""
from __future__ import annotations

import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

from core import Fail, check

BURST = 18           # under the per-IP spawn burst of 20
AUDIT_WAIT_S = 30    # the completion's audit row rides its COMMIT; the fallback insert is detached
PREFIX = "host.sandbox."
DONE = ("host.sandbox.create.done", "host.sandbox.restore_clone.done")   # the create's own command, run


def _audited(ctx, ids, since):
    """{sandbox id: its completion rows (DONE)} in the caller's org since `since`, or None without audit access.
    Rows are counted by their own id: a row that lands while the pages are read shifts the next page by one, and
    the row it pushes down must not count twice."""
    rows = {sid: set() for sid in ids}
    offset = 0
    while True:
        code, b, _ = ctx.req("GET", f"/v1/audit?action={PREFIX}&since={since}&limit=200&offset={offset}",
                             timeout=30, retry_503=True)
        if code == 403:
            return None
        if code != 200 or not isinstance(b, dict):
            raise Fail(f"GET /v1/audit?action={PREFIX} -> {code}: {str(b)[:160]}")
        for r in b.get("rows") or []:
            if isinstance(r, dict) and r.get("resourceId") in rows and r.get("action") in DONE:
                rows[r["resourceId"]].add(r.get("id"))
        if not b.get("has_more") or offset > 5000:
            return {sid: len(found) for sid, found in rows.items()}
        offset += 200


@check("create.burst_completion_audited", "lifecycle", kind="correctness", cost="heavy", serial=True)
def create_burst_completion_audited(ctx):
    """18 creates sent at once all run, each answers one exec, and each one's host completion is audited once in its org."""
    # The control plane's clock, not ours, stamps the rows: a window that opens 5 min early and is keyed by id.
    since = (datetime.now(timezone.utc) - timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
    ctx.reserve(BURST)
    try:
        body = ctx.create_body(shape=(1, 512, ctx.t.shape[2]), wait=True)

        def one(_):
            c, b, ms = ctx.req("POST", "/v1/sandboxes", body, timeout=180, retry_503=False)
            if isinstance(b, dict) and b.get("id"):
                ctx.adopt(b["id"])
            return c, (b if isinstance(b, dict) else {}), ms

        with ThreadPoolExecutor(max_workers=BURST) as pool:
            made = list(pool.map(one, range(BURST)))
        bad = [(c, str(b)[:120]) for c, b, _ in made if c not in (200, 201, 202) or not b.get("id")]
        if bad:
            raise Fail(f"{len(bad)} of {BURST} creates failed: {bad[:2]}")
        ids = [b["id"] for _, b, _ in made]
        if len(set(ids)) != BURST:
            raise Fail(f"{BURST} creates answered {len(set(ids))} distinct ids")
        for _, b, _ in made:
            if b.get("state") != "running":
                ctx.wait_state(b["id"], {"running"}, timeout=180)

        def run(sid):
            out, _, _ = ctx.exec(sid, ["sh", "-c", "echo ok"], timeout_ms=30000)
            return sid, out

        with ThreadPoolExecutor(max_workers=BURST) as pool:
            ran = list(pool.map(run, ids))
        wrong = [(sid, out[:80]) for sid, out in ran if "ok" not in out]
        if wrong:
            raise Fail(f"{len(wrong)} of {BURST} execs did not answer: {wrong[:2]}")
        ms = sorted(m for _, _, m in made)
        ctx.metric("burst_creates", BURST)
        ctx.metric("create_ms_p50", round(ms[len(ms) // 2]))
        ctx.metric("create_ms_max", round(ms[-1]))

        deadline = time.monotonic() + AUDIT_WAIT_S
        while True:
            seen = _audited(ctx, ids, since)
            if seen is None:
                ctx.note("no audit access with this key (403): the completion rows were not read")
                break
            missing = [sid for sid, n in seen.items() if n == 0]
            twice = [sid for sid, n in seen.items() if n > 1]
            if twice:
                raise Fail(f"{len(twice)} sandboxes have more than one completion row: {twice[:2]}")
            if not missing:
                ctx.metric("completions_audited", len(seen))
                break
            if time.monotonic() > deadline:
                raise Fail(f"{len(missing)} of {BURST} sandboxes have no completion row in their org after "
                           f"{AUDIT_WAIT_S} s: {missing[:2]}")
            time.sleep(1)
        return (f"{BURST} creates at once all ran, each answered one exec and was audited once; "
                f"create p50 {ms[len(ms) // 2]:.0f} ms, max {ms[-1]:.0f} ms")
    finally:
        with ctx.cleanup_phase():
            for sid in list(ctx.sandboxes):
                ctx.delete(sid)
