"""The all-optional mounted START shape: parked rows must become due again."""
import gutil as g
from checks_deep_volumes import _VOL, Vols, shared_template, must_put, mount_of
from core import Fail, check


def cycle(ctx, sid):
    """Stop first, then verify START keeps both optional mount identities and bytes."""
    before = {}
    for path in ('/optional-a', '/optional-b'):
        m = mount_of(ctx, sid, path)
        if not m or m.get('state') != 'mounted':
            raise Fail(f'{path}: initial optional mount is not mounted: {m}')
        before[path] = m['id']
    g.stop(ctx, sid)
    g.start(ctx, sid)
    for path, mid in before.items():
        def ready():
            m = mount_of(ctx, sid, path)
            if not m or m.get('id') != mid:
                raise Fail(f'{path}: START lost or replaced optional mount {mid}: {m}')
            return m.get('state') == 'mounted'
        g.until(ready, 90, 1, f'{path} remounted after START')
        out, _, _ = ctx.exec(sid, f'cat {path}/seed.txt')
        if out.strip() != path:
            raise Fail(f'{path}: wrong bytes after START: {out!r}')


@check('volume.deep.optional_pair_stop_start', 'volume', kind='correctness', cost='heavy')
def optional_pair_stop_start(ctx):
    """Two optional disks survive stop/start as the same rows with their own bytes.

    This exercises the all-held late START case when stop parks the optional
    rows. It is a public contract check, not a claim that the CP took a given
    SQL branch; real-DB tests and bin/rt establish that separately.
    """
    _, template = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            mounts = {}
            for path, tag in [('/optional-a', 'opt-a'), ('/optional-b', 'opt-b')]:
                _, made = vols.make(tag)
                must_put(ctx, made['name'], '/seed.txt', path.encode())
                mounts[path] = {'volume': made['id'], 'required': False}
            sid, _ = ctx.create(template=template, volumes=mounts)
            for path in mounts:
                g.until(lambda: (mount_of(ctx, sid, path) or {}).get('state') == 'mounted', 90, 1, f'{path} initially mounted')
            cycle(ctx, sid)
        finally:
            vols.cleanup()


@check('volume.deep.speculative_held_start_cycles', 'volume', kind='correctness', cost='heavy')
def speculative_held_start_cycles(ctx):
    """Two all-optional START cycles preserve identities and dirty bytes.

    Development runs main, not this candidate; the committed contract check
    complements the real-DB claim/mount races and deterministic RT comparison.
    """
    _, template = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            mounts = {}
            for path, tag in [('/optional-a', 'spec-a'), ('/optional-b', 'spec-b')]:
                _, made = vols.make(tag)
                must_put(ctx, made['name'], '/seed.txt', path.encode())
                mounts[path] = {'volume': made['id'], 'required': False}
            sid, _ = ctx.create(template=template, volumes=mounts)
            for path in mounts:
                g.until(lambda: (mount_of(ctx, sid, path) or {}).get('state') == 'mounted',
                        90, 1, f'{path} initially mounted')
            for n in range(2):
                for path in mounts:
                    ctx.exec(sid, f"printf 'held-{n}' > {path}/dirty.txt")
                cycle(ctx, sid)
                for path in mounts:
                    out, _, _ = ctx.exec(sid, f'cat {path}/dirty.txt')
                    if out.strip() != f'held-{n}':
                        raise Fail(f'{path}: dirty bytes lost in cycle {n}: {out!r}')
        finally:
            vols.cleanup()
