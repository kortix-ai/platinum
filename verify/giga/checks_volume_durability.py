"""A volume's durability setting against what its mounts get (docs/volumes.md).

"fsync" reaches only the volume's single writer (a root disk or an exclusive
mount). An ordinary mount runs "commit", and every read says so.
"""
import gutil as g
from checks_deep_volumes import _VOL, Vols, must_put, mount_of
from core import Fail, check


@check('volume.durability_fsync_ordinary_mount_reports_effective', 'volume', kind='correctness', cost='heavy')
def durability_fsync_ordinary_mount(ctx):
    """An fsync volume mounted as an ordinary mount reads back as async, reason shared_mount."""
    with _VOL:
        vols = Vols(ctx)
        try:
            _, made = vols.make('durability')
            vid = made['id']
            must_put(ctx, made['name'], '/seed.txt', b'seed')
            code, b, _ = ctx.req('PATCH', f'/v1/volumes/{vid}', {'durability': 'fsync'})
            if code != 200 or not isinstance(b, dict) or b.get('durability') != 'fsync':
                raise Fail(f'PATCH durability fsync -> {code}: {str(b)[:200]}')
            got = (b.get('durability_effective', 'absent'), b.get('durability_fallback_reason', 'absent'))
            if got != (None, 'not_mounted'):
                raise Fail(f'PATCH on an unmounted fsync volume said {got}, want (None, not_mounted)')
            path = '/vol'
            sid, _ = ctx.create(volumes={path: {'volume': vid}})
            g.until(lambda: (mount_of(ctx, sid, path) or {}).get('state') == 'mounted', 90, 1, f'{path} mounted')
            m = mount_of(ctx, sid, path)
            if (m.get('durability'), m.get('durability_fallback_reason')) != ('commit', 'shared_mount'):
                raise Fail(f'ordinary mount of an fsync volume: {m}')
            code, v, _ = ctx.req('GET', f'/v1/volumes/{vid}')
            got = (v or {}).get('durability'), (v or {}).get('durability_effective'), (v or {}).get('durability_fallback_reason')
            if code != 200 or got != ('fsync', 'async', 'shared_mount'):
                raise Fail(f'GET volume -> {code}: durability/effective/reason {got}, want (fsync, async, shared_mount)')
        finally:
            vols.cleanup()
