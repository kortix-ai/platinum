"""A fresh mount reports its guest's cold read waits: one journal line, about 155 s after the first read."""
import os
import re

import gutil as g
from checks_deep_volumes import _VOL, Vols, must_put, mount_of
from core import Fail, check, clock

MIB = 1024 * 1024
LINE = re.compile(r"\S+ cold_read root=(?:true|false) window_s=(?P<window>\d+) reads=(?P<reads>\d+) wait_ms=(?P<wait>\d+) "
                  r"p50_ms=(?P<p50>[\d.]+) p95_ms=(?P<p95>[\d.]+) max_ms=(?P<max>[\d.]+) l2=(?P<l2>\d+) s3=(?P<s3>\d+) hist=(?P<hist>\S*)$")


def journal(ctx, sid, since, grep):
    return g.host_ssh(f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager -o cat | grep -F -- '{grep}' || true",
                      ctx=ctx, sid=sid, timeout=60)


@check('volume.cold_read_journal_line', 'volume', kind='correctness', cost='heavy')
def cold_read_journal_line(ctx):
    """Reading a volume no page or L1 holds writes exactly one cold_read line, its counts consistent."""
    with _VOL:
        vols = Vols(ctx)
        try:
            _, made = vols.make('cold-read')
            must_put(ctx, made['name'], '/blob.bin', os.urandom(24 * MIB))
            path = '/workspace-cold'
            sid, _ = ctx.create(volumes={path: {'volume': made['id']}})
            g.until(lambda: (mount_of(ctx, sid, path) or {}).get('state') == 'mounted', 90, 1, f'{path} mounted')
            mount = mount_of(ctx, sid, path)
            key = f"{mount['id']}/g"
            since = g.host_ssh("date '+%Y-%m-%d %H:%M:%S'", ctx=ctx, sid=sid).strip()
            t0 = clock()
            out, _, ms = ctx.exec(sid, f'cat {path}/blob.bin | wc -c')
            if out.strip() != str(24 * MIB):
                raise Fail(f'read of {path}/blob.bin: got {out!r}, took {ms} ms')

            def line():
                seen = [x for x in journal(ctx, sid, since, 'cold_read').splitlines() if key in x]
                return seen or None
            lines = g.until(line, 210, 5, 'the cold_read journal line')
            ctx.time('cold_read_line_after_first_read', (clock() - t0) * 1000)
            if len(lines) != 1:
                raise Fail(f'{key}: {len(lines)} cold_read lines, want 1: {lines}')
            m = LINE.search(lines[0])
            if not m:
                raise Fail(f'cold_read line unparsable: {lines[0]!r}')
            f = {k: (float(v) if k in ('p50', 'p95', 'max') else v if k == 'hist' else int(v)) for k, v in m.groupdict().items()}
            ctx.note(f"cold_read: {lines[0][lines[0].find('cold_read'):]}")
            buckets = dict(p.split(':') for p in f['hist'].split(',') if p)
            if f['window'] != 60:
                raise Fail(f'window_s={f["window"]}, want 60: {lines[0]!r}')
            if f['reads'] < 1:
                raise Fail(f'reads=0 after reading 24 MiB no L1 held: {lines[0]!r}')
            if sum(int(v) for v in buckets.values()) != f['reads']:
                raise Fail(f'hist sums to {sum(int(v) for v in buckets.values())}, reads={f["reads"]}: {lines[0]!r}')
            if f['l2'] + f['s3'] > f['reads'] or f['wait'] <= 0 or not (0 < f['p50'] <= f['p95'] <= f['max'] * 1.25 + 0.01):
                raise Fail(f'inconsistent counts: {lines[0]!r}')
        finally:
            vols.cleanup()
