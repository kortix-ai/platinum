"""Code contexts (POST /v1/sandboxes/:id/run-code with `context`, docs/code-interpreter.md#keep-state-between-calls):
a named Python interpreter keeps its variables between calls, answers the last expression as results, reports an
exception as data, keeps contexts apart, starts fresh on reset, and comes back with its state after a stop that
saved memory."""
from __future__ import annotations

from core import Fail, check


def _cell(ctx, sid, code, context="main", **extra):
    code_, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/run-code", {"code": code, "context": context, **extra}, timeout=90)
    if code_ != 200 or not isinstance(b, dict):
        raise Fail(f"run-code {code[:40]!r} in {context} -> {code_}: {str(b)[:200]}")
    return b, ms


def _plain(b):
    return [r.get("data") for r in (b.get("results") or []) if r.get("type") == "text/plain"]


@check("exec.run_code_context_keeps_state", "exec", kind="correctness", cost="heavy", needs=("fleet",))
def run_code_context_keeps_state(ctx):
    """x = 41 in context main, then x + 1 answers text/plain 42 without starting the interpreter again; an object
    with _repr_html_ answers text/html; 1/0 answers exception ZeroDivisionError with x still defined; context b
    does not see x; reset starts main fresh; after a stop that saved memory and a start, main still has x.
    Times run_code_context_cell_ms (a cell in a running context, at the API)."""
    sid, _ = ctx.create()
    first, _ = _cell(ctx, sid, "x = 41")
    if first.get("context_started") is not True or first.get("exception") is not None:
        raise Fail(f"first cell: context_started={first.get('context_started')} exception={first.get('exception')}")
    b, ms = _cell(ctx, sid, "print('hi')\nx + 1")
    if _plain(b) != ["42"] or b.get("stdout") != "hi\n" or b.get("context_started") is not False:
        raise Fail(f"x + 1 in a running context: results {b.get('results')} stdout {b.get('stdout')!r} started {b.get('context_started')}")
    ctx.metric("run_code_context_cell_ms", round(ms))

    h, _ = _cell(ctx, sid, "class H:\n    def _repr_html_(self): return '<b>ok</b>'\nH()")
    if not any(r.get("type") == "text/html" and r.get("data") == "<b>ok</b>" for r in h.get("results") or []):
        raise Fail(f"an object with _repr_html_ answered {h.get('results')}")

    e, _ = _cell(ctx, sid, "1/0")
    if (e.get("exception") or {}).get("name") != "ZeroDivisionError" or e.get("exit_code") != 1:
        raise Fail(f"1/0 answered exception {e.get('exception')} exit {e.get('exit_code')}")
    if _plain(_cell(ctx, sid, "x")[0]) != ["41"]:
        raise Fail("x was lost after a cell raised")

    other, _ = _cell(ctx, sid, "x", context="b")
    if (other.get("exception") or {}).get("name") != "NameError":
        raise Fail(f"context b saw main's x: {other.get('results')} {other.get('exception')}")

    fresh, _ = _cell(ctx, sid, "x", reset=True)
    if fresh.get("context_started") is not True or (fresh.get("exception") or {}).get("name") != "NameError":
        raise Fail(f"reset kept main's state: started {fresh.get('context_started')} {fresh.get('results')}")

    _cell(ctx, sid, "x = 41")
    code, st, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped", {}, timeout=240)
    if code not in (200, 202):
        raise Fail(f"stop -> {code}: {str(st)[:160]}")
    ctx.wait_state(sid, {"stopped"}, timeout=300)
    saved = (st or {}).get("memory_saved") if isinstance(st, dict) else None
    code, sa, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running", {}, timeout=240)
    if code not in (200, 202):
        raise Fail(f"start -> {code}: {str(sa)[:160]}")
    ctx.wait_state(sid, {"running"}, timeout=300)
    back, _ = _cell(ctx, sid, "x")
    if saved is True:
        if _plain(back) != ["41"] or back.get("context_started") is not False:
            raise Fail(f"after a stop that saved memory, main answered {back.get('results')} started {back.get('context_started')}")
    else:
        ctx.note(f"the stop answered memory_saved={saved}: the context restarted (started {back.get('context_started')})")
        if back.get("context_started") is not True:
            raise Fail("a disk-only stop lost the interpreter but the answer did not say context_started")
