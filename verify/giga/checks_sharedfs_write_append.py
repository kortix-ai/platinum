"""A program on a shared volume writes in place and appends to one file by turns, while a sandbox on
another host appends to the same file: nothing of either may be lost, torn or doubled.

SKIPS where fewer than two hosts serve shared volumes."""
from __future__ import annotations

import json

from checks_deep_volumes import _VOL, Vols
from checks_sharedfs import MNT, _attach, _need_hosts, _place, _pmap, _volume
from core import Fail, check

SLOTS, SLOT, REC, SECS = 16, 1024, 64, 10

# argv: the file, who, write in place too (1) or only append (0). A record names its writer and its round.
TURNS = f"""import json,os,sys,time
p, who, both = sys.argv[1], sys.argv[2], sys.argv[3] == '1'
w, a = os.open(p, os.O_RDWR), os.open(p, os.O_WRONLY | os.O_APPEND)
n, t = 0, time.time()
while time.time() - t < {SECS}:
    if both:
        os.pwrite(w, f'{{n:015d}}|'.encode() * {SLOT // 16}, n % {SLOTS} * {SLOT})
    os.write(a, f'{{who}} {{n}}'.ljust({REC - 1}, '.').encode() + b'\\n')
    n += 1
    if n % 100 == 0:
        os.fsync(a)
took = time.time() - t
os.fsync(a); os.close(a); os.close(w)
print(json.dumps({{'n': n, 'a_second': round(n / took, 1)}}))"""

# argv: the file, rounds of a, rounds of b.
READ = f"""import json,sys
b, want = open(sys.argv[1], 'rb').read(), {{'a': int(sys.argv[2]), 'b': int(sys.argv[3])}}
bad, head, tail = [], b[:{SLOTS * SLOT}], b[{SLOTS * SLOT}:]
for s in range({SLOTS}):
    last = (want['a'] - 1 - s) // {SLOTS} * {SLOTS} + s
    got = head[s * {SLOT}:(s + 1) * {SLOT}]
    if last >= 0 and got != f'{{last:015d}}|'.encode() * {SLOT // 16}:
        bad.append(f'slot {{s}} should be of round {{last}}, is {{got[:16]!r}}')
if len(tail) != {REC} * sum(want.values()):
    bad.append(f'{{len(tail)}} appended bytes, {{{REC} * sum(want.values())}} were written')
seen = {{'a': [], 'b': []}}
for i in range(0, len(tail), {REC}):
    r = tail[i:i + {REC}].decode('latin1').rstrip('\\n').rstrip('.').split(' ')
    if len(r) == 2 and r[0] in seen and r[1].isdigit(): seen[r[0]].append(int(r[1]))
    else: bad.append(f'torn record at {{i}}: {{r!r}}'[:90])
for w in seen:
    if seen[w] != list(range(want[w])):
        bad.append(f'{{w}} appended {{want[w]}} records, {{len(seen[w])}} are there, in order: {{seen[w] == sorted(set(seen[w]))}}')
print(json.dumps(bad[:6]))"""


@check("volume.shared.write_and_append_by_turns", "volume", kind="correctness", cost="heavy", needs=("fleet",))
def write_and_append_by_turns(ctx):
    """Sandbox a writes a 1 KiB slot in place and appends a 64-byte record, by turns, for 10 s, with an fsync every
    100 rounds; sandbox b, on another host, appends its own records to the same file all the while. After both
    closed it, each sandbox must read every record of both once, whole and in its writer's order, and in each slot
    what a wrote there last.
    Metric: shared_write_append_rounds_s (a's rounds per second)."""
    with _VOL:
        vols = Vols(ctx)
        try:
            hosts = _need_hosts(ctx, 2)[:2]
            v = _volume(ctx, vols, "turns")
            got = _place(ctx, hosts, 1)
            sb = [got[h][0] for h in hosts]
            _pmap(lambda s: _attach(ctx, s, v), sb)
            f = f"{MNT}/turns/f"
            ctx.exec(sb[0], f"mkdir {MNT}/turns && head -c {SLOTS * SLOT} /dev/zero > {f} && sync {f}")
            for s in sb:
                ctx.exec(s, f"cat > /tmp/turns.py <<'PYEOF'\n{TURNS}\nPYEOF\ncat > /tmp/read.py <<'PYEOF'\n{READ}\nPYEOF")
            runs = _pmap(lambda i: json.loads(ctx.exec(sb[i], f"python3 /tmp/turns.py {f} {'ab'[i]} {1 - i}",
                                                       timeout_ms=120000)[0]), [0, 1])
            ctx.metric("shared_write_append_rounds_s", runs[0]["a_second"])
            ctx.note(f"a {runs[0]}, b {runs[1]}")
            for i, s in enumerate(sb):
                bad = json.loads(ctx.exec(s, f"python3 /tmp/read.py {f} {runs[0]['n']} {runs[1]['n']}")[0])
                if bad:
                    raise Fail(f"read in sandbox {'ab'[i]}: {bad}")
        finally:
            vols.cleanup()
