"""A resident mounted START preserves mount identity and dirty guest bytes."""
import gutil as g
from checks_deep_volumes import _VOL, Vols, shared_template, mount_of
from core import Fail, check


def cycles(ctx, sid):
    mount = mount_of(ctx, sid, '/data')
    if not mount or mount.get('state') != 'mounted':
        raise Fail(f'initial resident mount is not ready: {mount}')
    mid = mount['id']
    for n in range(2):
        want = f'resident-cycle-{n}'
        ctx.exec(sid, f"printf '{want}' > /data/resident.txt")
        g.stop(ctx, sid)
        g.start(ctx, sid)
        def ready():
            current = mount_of(ctx, sid, '/data')
            if not current or current.get('id') != mid:
                raise Fail(f'START lost resident mount {mid}: {current}')
            return current.get('state') == 'mounted'
        g.until(ready, 90, 1, 'resident mount after START')
        got, _, _ = ctx.exec(sid, 'cat /data/resident.txt')
        if got.strip() != want:
            raise Fail(f'resident cycle {n}: wrong bytes {got!r}, wanted {want!r}')


@check('volume.deep.resident_mounted_start_cycles', 'volume', kind='correctness', cost='heavy')
def resident_mounted_start_cycles(ctx):
    """Two dirty-write stop/start cycles retain the required mount and bytes.

    A public contract check: the API does not expose whether capacity booking
    and source-pin reads overlapped. Real-DB tests and bin/rt prove that branch.
    No forced relocation or operator access is used.
    """
    _, template = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            vid, _ = vols.make('resident-start')
            sid, _ = ctx.create(template=template, volumes={'/data': {'volume': vid}})
            g.until(lambda: (mount_of(ctx, sid, '/data') or {}).get('state') == 'mounted',
                    90, 1, 'initial resident mount')
            cycles(ctx, sid)
        finally:
            vols.cleanup()
