"""The control plane's leg to the shared volume service, encrypted (hosts/sharedfs/internal/sfstls,
apps/api/src/vol/sharedfsTls.ts).

Every shared volume file the files API reads or writes crosses the control plane's leg to metad's
file API (:7602), with the bearer that keys every volume credential. With PT_SHAREDFS_TLS_PINS set on
the control plane, every call to metad is TLS pinned to the lane's metad certificates (an http://
address is upgraded), and none is sent in clear or unverified.

The check writes a file to a new shared volume through the files API and reads it back (the path the
change edits must keep serving), then reads the control plane's own leg counters (/metrics, admin
token):
  - pins set (platinum_sharedfs_tls_pins 1): the calls were TLS, none plain, none refused;
  - no pins: the calls were plain and none was refused (the default, unchanged).

SKIPS where no host serves shared volumes, or without the admin token /metrics needs.
"""
from __future__ import annotations

from checks_deep_volumes import _VOL, Vols, get, must_put
from checks_load_cp import metrics
from checks_sharedfs import _volume
from core import Fail, Skip, check

LEG = 'platinum_sharedfs_leg_total{scheme="%s"}'
SCHEMES = ("tls", "plain", "refused")


@check("volume.shared.files_leg_tls", "volume", kind="correctness", cost="light", serial=True)
def shared_files_leg_tls(ctx):
    """A shared volume file round-trips through the files API; the CP's calls to metad are TLS when pinned."""
    with _VOL:
        vols = Vols(ctx)
        try:
            v = _volume(ctx, vols, "tls")
            before = metrics(ctx)
            data = (f"giga sharedfs tls {ctx.run_id}\n" * 4096).encode()
            must_put(ctx, v, "/tls/a.txt", data)
            code, body, _ = get(ctx, v, "/tls/a.txt")
            if code != 200 or body != data:
                raise Fail(f"read back /tls/a.txt -> {code}, {len(body or b'')} of {len(data)} bytes")
            after = metrics(ctx)
            if not before or not after:
                raise Skip("the CP's /metrics needs the admin token (meta.admin_key_file): the leg cannot be read here")
            if "platinum_sharedfs_tls_pins" not in after:
                raise Skip("this CP exports no platinum_sharedfs_tls_pins: it predates the encrypted shared volume leg")
            pinned = after["platinum_sharedfs_tls_pins"] == 1
            d = {s: after.get(LEG % s, 0.0) - before.get(LEG % s, 0.0) for s in SCHEMES}
            ctx.metric("pins", 1 if pinned else 0)
            for s, n in d.items():
                ctx.metric(f"legs_{s}", n)
            if sum(d.values()) < 1:
                raise Skip("the CP process that answered /metrics served none of the file calls")
            if d["refused"]:
                raise Fail(f"calls to metad were refused (an https:// address without usable pins): {d}")
            if pinned and (d["plain"] or d["tls"] < 1):
                raise Fail(f"PT_SHAREDFS_TLS_PINS is set but calls to metad went out in clear: {d}")
            if not pinned and d["tls"]:
                raise Fail(f"no pins, yet calls were counted as TLS: {d}")
            ctx.note(f"{'pinned TLS' if pinned else 'plaintext (no pins: the default)'}: {d}")
        finally:
            vols.cleanup()
