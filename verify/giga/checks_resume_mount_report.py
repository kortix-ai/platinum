"""A memory resume's mounted report: sent while the image restores, seen by the caller as mounted."""
import gutil as g
from checks_deep_volumes import _VOL, Vols, must_put, mount_of
from core import Fail, check


def cycle(ctx, sid, path, mid, want):
    """Stop, start, then read the mount the moment the start has answered."""
    g.stop(ctx, sid)
    g.start(ctx, sid)
    m = mount_of(ctx, sid, path)
    if not m or m.get('id') != mid:
        raise Fail(f'{path}: START lost or replaced mount {mid}: {m}')
    if m.get('state') != 'mounted':
        raise Fail(f'{path}: START answered running with the mount {m.get("state")}: {m}')
    out, _, _ = ctx.exec(sid, f'cat {path}/seed.txt')
    if out.strip() != want:
        raise Fail(f'{path}: wrong bytes after START: {out!r}, want {want!r}')


@check('volume.deep.resume_answers_mounted', 'volume', kind='correctness', cost='heavy')
def resume_answers_mounted(ctx):
    """A running answer means mounted, and what a resumed guest writes survives the next resume."""
    with _VOL:
        vols = Vols(ctx)
        try:
            _, made = vols.make('resume-report')
            must_put(ctx, made['name'], '/seed.txt', b'first')
            path = '/workspace-report'
            sid, _ = ctx.create(volumes={path: {'volume': made['id']}})
            g.until(lambda: (mount_of(ctx, sid, path) or {}).get('state') == 'mounted', 90, 1, f'{path} initially mounted')
            mid = mount_of(ctx, sid, path)['id']
            cycle(ctx, sid, path, mid, 'first')
            # A write after the resume goes through the daemon the report un-fenced.
            ctx.exec(sid, f'printf second > {path}/seed.txt && sync')
            cycle(ctx, sid, path, mid, 'second')
        finally:
            vols.cleanup()
