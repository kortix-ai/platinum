"""Small files written to a shared volume through the files API are whole, create-only and replaceable.

A new file of at most 8 KiB commits with its bytes in one metadata transaction
(hosts/sharedfs/internal/fileapi/write.go put); a longer one, and a replacement, goes by a temporary
name and a rename. A caller sees no difference: the sizes around the edge read back, eight creates of
one name have one winner, and no temporary name is ever listed.

SKIPS where no host serves shared volumes.
"""
from __future__ import annotations

import concurrent.futures as cf
import os

from checks_deep_volumes import _VOL, Vols, get, put
from checks_sharedfs import _volume
from core import Fail, check

EDGE = 8 << 10


@check("volume.shared.small_new_files", "volume", kind="correctness", cost="light")
def small_new_files(ctx):
    with _VOL:
        vols = Vols(ctx)
        try:
            v = _volume(ctx, vols, "small")
            want = {f"/s/f{n}.bin": os.urandom(n) for n in (0, 1, 64, 65, 4096, EDGE - 1, EDGE, EDGE + 1)}
            for rnd in ("new", "replaced"):
                for p, data in want.items():
                    code, b, _ = put(ctx, v, p, data, mkdirs="true")
                    if code not in (200, 201) or (b or {}).get("size", len(data)) != len(data):
                        raise Fail(f"PUT {p} ({rnd}) -> {code}: {str(b)[:160]}")
                for p, data in want.items():
                    code, body, _ = get(ctx, v, p)
                    if code != 200 or (body or b"") != data:
                        raise Fail(f"GET {p} ({rnd}) -> {code}, {len(body or b'')} bytes, not the {len(data)} written")
                want = {p: os.urandom(len(d)) for p, d in want.items()}
            bodies = [f"writer {i} ".encode() * 100 for i in range(8)]
            with cf.ThreadPoolExecutor(8) as ex:
                codes = [c for c, _, _ in ex.map(lambda b: put(ctx, v, "/s/once.txt", b, overwrite="false"), bodies)]
            won = [b for c, b in zip(codes, bodies) if c in (200, 201)]
            if len(won) != 1 or any(c not in (200, 201, 409, 412) for c in codes):
                raise Fail(f"eight creates of one name with overwrite=false -> {codes}, want one 201 and the rest refused")
            code, body, _ = get(ctx, v, "/s/once.txt")
            if code != 200 or body != won[0]:
                raise Fail(f"GET /s/once.txt -> {code}: not the bytes of the write that was taken")
            code, ls, _ = ctx.req("GET", f"/v1/volumes/{v}/files?path=/s")
            names = sorted(e.get("path") for e in (ls or {}).get("entries", [])) if code == 200 else []
            if names != sorted([*want, "/s/once.txt"]):
                raise Fail(f"listing -> {code}: {names}")
        finally:
            vols.cleanup()
