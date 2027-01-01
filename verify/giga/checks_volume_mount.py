"""The files-API surface a mount outside our hosts (clients/ptfs, `pt vol mount`) relies on, on a
shared volume: every listed file carries its version (the ETag a read answers and the If-Match a
write names), a write from a replaced version is refused, a symbolic link is made, and chmod /
touch -m change a file's attributes without its bytes or its version. A block volume refuses the
shared-only routes with 422 block_unsupported.

SKIPS where no host serves shared volumes (a create answers 503 sharedfs_unavailable)."""
from __future__ import annotations

import uuid

from checks_deep_volumes import _VOL, Vols
from core import Fail, Skip, check


@check("volume.mount_ops", "volume", kind="correctness", cost="light")
def volume_mount_ops(ctx):
    with _VOL:
        vols = Vols(ctx)
        try:
            name = f"giga-mountops-{uuid.uuid4().hex[:8]}"
            code, b, _ = ctx.req("POST", "/v1/volumes", {"name": name, "type": "sharedfs"}, retry_503=False)
            if code == 404:
                raise Skip(f"volumes are not enabled for this org on {ctx.t.name}")
            if code == 503 and isinstance(b, dict) and b.get("code") == "sharedfs_unavailable":
                raise Skip("no host serves shared volumes here")
            if code != 201:
                raise Fail(f"create {name} -> {code}: {str(b)[:160]}")
            vols.names.append(b.get("id") or name)
            base = f"/v1/volumes/{name}"

            body = b"#!/bin/sh\necho ran\n"
            code, w, _ = ctx.req("PUT", f"{base}/files/content?path=/bin/run.sh", data=body,
                                 headers={"Content-Type": "application/octet-stream", "Content-Length": str(len(body))})
            if code != 201 or not isinstance(w, dict) or not w.get("version"):
                raise Fail(f"PUT /bin/run.sh -> {code}: {str(w)[:160]}")
            ver = w["version"]

            code, ls, _ = ctx.req("GET", f"{base}/files?path=/&recursive=true")
            ent = next((e for e in (ls or {}).get("entries", []) if e.get("path") == "/bin/run.sh"), None)
            if code != 200 or not ent or ent.get("version") != ver:
                raise Fail(f"the listing names /bin/run.sh's version {ent and ent.get('version')!r}, the write installed {ver!r}")

            code, r, _ = ctx.req("POST", f"{base}/files/symlink", {"path": "/bin/latest", "target": "run.sh"})
            if code != 201:
                raise Fail(f"POST files/symlink -> {code}: {str(r)[:160]}")
            code, st, _ = ctx.req("GET", f"{base}/files/stat?path=/bin/latest")
            if code != 200 or st.get("type") != "symlink" or st.get("symlink_target") != "run.sh":
                raise Fail(f"stat /bin/latest -> {code}: {str(st)[:160]}")

            code, r, _ = ctx.req("PATCH", f"{base}/files", {"path": "/bin/run.sh", "mode": "755", "mtime_ms": 1_700_000_000_000})
            if code != 200:
                raise Fail(f"PATCH files -> {code}: {str(r)[:160]}")
            code, st, _ = ctx.req("GET", f"{base}/files/stat?path=/bin/run.sh")
            if st.get("mode", 0) & 0o7777 != 0o755 or st.get("mtime") != 1_700_000_000_000 or st.get("version") != ver or st.get("size") != len(body):
                raise Fail(f"after chmod and touch: {str(st)[:200]} (version before {ver})")

            code, _, _ = ctx.req("PUT", f"{base}/files/content?path=/bin/run.sh", data=b"x",
                                 headers={"Content-Type": "application/octet-stream", "Content-Length": "1", "If-Match": f'"{ver}"'})
            if code != 201:
                raise Fail(f"a write from the current version -> {code}")
            code, _, _ = ctx.req("PUT", f"{base}/files/content?path=/bin/run.sh", data=b"y",
                                 headers={"Content-Type": "application/octet-stream", "Content-Length": "1", "If-Match": f'"{ver}"'}, retry_503=False)
            if code != 412:
                raise Fail(f"a write from a replaced version -> {code}, want 412")

            block = f"giga-mountops-block-{uuid.uuid4().hex[:8]}"
            code, b, _ = ctx.req("POST", "/v1/volumes", {"name": block, "type": "block"}, retry_503=False)
            if code == 503:
                ctx.note(f"no block volume here ({str(b)[:120]}): the block refusal is not checked")
                return
            if code != 201:
                raise Fail(f"create {block} -> {code}: {str(b)[:160]}")
            vols.names.append(b.get("id") or block)
            code, r, _ = ctx.req("POST", f"/v1/volumes/{block}/files/symlink", {"path": "/l", "target": "t"}, retry_503=False)
            if code != 422 or (r or {}).get("code") != "block_unsupported":
                raise Fail(f"symlink on a block volume -> {code}: {str(r)[:160]}")
        finally:
            vols.cleanup()
