"""Lifecycle oracle for source-range cache publication.

Three distinct RAM generations exercise reuse of the same guest after snapshot
sources have been replaced. This checks user-visible integrity, not whether a
particular cache primitive executed. The official twin remote scenario covers
CAS restoration; a Dev run on main validates this oracle, not the candidate.
"""
from core import Fail, check, clock
import gutil as g
from checks_startkind import arm_state, verify_same_machine


@check("integrity.memory_cache_source_generations", "integrity", cost="heavy")
def memory_cache_source_generations(ctx):
    sid, _ = ctx.create(shape=(4, 8192, 20))
    g.arm_freeze_witness(ctx, sid)
    previous = None
    for generation in range(3):
        sha, pid = arm_state(ctx, sid, mb=64)
        if sha == previous:
            raise Fail("RAM generation did not change before stop")
        previous = sha
        mark = g.freeze_mark(ctx, sid)
        g.stop(ctx, sid)
        g.hold_stopped()
        t0 = clock()
        g.start(ctx, sid)
        skew = verify_same_machine(ctx, sid, sha, pid, f"source generation {generation}")
        ctx.time("source_generation_resume_verified", (clock() - t0) * 1000)
        ctx.metric(f"source_generation_{generation}_clock_skew_s", skew)
        witness = g.freeze_since(ctx, sid, mark)
        if witness["frozen_s"] < 0.5:
            raise Fail(f"source generation {generation}: no real stopped interval")
