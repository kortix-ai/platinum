"""volumes.open(name, type=...) through the Python SDK: the open-or-create PUT carries the type, so a
new volume is made of the type asked for, and an existing one opens as it is."""
from __future__ import annotations

import os
import sys
import uuid

from checks_deep_volumes import _VOL, Vols
from core import Fail, Skip, check

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "packages", "sdk-py"))


def _open(pt, name, **kw):
    """pt.volumes.open, with an SDK that takes no `type` reported as the failure it is."""
    try:
        return pt.volumes.open(name, **kw)
    except TypeError as e:
        raise Fail(f"volumes.open does not take {sorted(kw)}: {e}")


@check("volume.open_type", "volume", kind="correctness", cost="light")
def volume_open_type(ctx):
    """volumes.open(name, type="block") creates a block volume, also where an untyped open would make a
    shared one; opening it again with type="sharedfs" returns the same block volume (type is ignored for
    an existing volume); and type="sharedfs" creates a shared volume where a host serves them (a 503
    sharedfs_unavailable otherwise, never a block volume)."""
    from platinum import Platinum, PlatinumError

    with _VOL:
        vols = Vols(ctx)
        pt = Platinum(token=ctx.t.key, api_url=ctx.t.api)
        try:
            name = f"giga-opentype-{uuid.uuid4().hex[:8]}"
            try:
                v = _open(pt, name, type="block")
            except PlatinumError as e:
                if e.status == 404:
                    raise Skip(f"volumes are not enabled for this org on {ctx.t.name}")
                raise Fail(f"open {name} type=block -> {e.status} {e.code}: {str(e)[:160]}")
            vols.names.append(v.id)
            if v.type != "block":
                raise Fail(f"open {name} type=block made a {v.type!r} volume")
            again = _open(pt, name, type="sharedfs")
            if again.id != v.id or again.type != "block":
                raise Fail(f"reopen {name} type=sharedfs -> {again.id} {again.type!r}, not the block volume {v.id}")

            shared = f"giga-opentype-{uuid.uuid4().hex[:8]}"
            try:
                s = _open(pt, shared, type="sharedfs")
            except PlatinumError as e:
                if e.status == 503 and e.code == "sharedfs_unavailable":
                    ctx.note("no host serves shared volumes here: type=sharedfs answered 503 sharedfs_unavailable")
                    return
                raise Fail(f"open {shared} type=sharedfs -> {e.status} {e.code}: {str(e)[:160]}")
            vols.names.append(s.id)
            if s.type != "sharedfs":
                raise Fail(f"open {shared} type=sharedfs made a {s.type!r} volume")
        finally:
            vols.cleanup()
