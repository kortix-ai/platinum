"""Resident START public contract, including a same-sandbox request burst."""
import concurrent.futures as cf
import gutil as g
from core import Fail, check


@check('sandbox.resident_atomic_start_burst', 'sandbox', kind='correctness', cost='heavy')
def resident_atomic_start_burst(ctx):
    """Three stop/start cycles retain disk bytes; concurrent starts join cleanly.

    Development runs the registered check against its deployment, not the
    candidate. Real-DB fault/burst tests and bench RT counts prove the SQL lever.
    """
    sid, _ = ctx.create()
    ctx.exec(sid, "printf resident-atomic-start > /tmp/resident-atomic-marker")
    for _ in range(3):
        g.stop(ctx, sid)
        with cf.ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(lambda _: g.start(ctx, sid), range(4)))
        out, _, _ = ctx.exec(sid, 'cat /tmp/resident-atomic-marker')
        if out.strip() != 'resident-atomic-start':
            raise Fail(f'resident START lost marker: {out!r}')
