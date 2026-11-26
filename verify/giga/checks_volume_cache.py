"""Volume caches (/v1/caches, apps/api/src/volcache/service.ts): a saved volume commit a later sandbox
starts from. Granted per organization (limits.org_overrides[org].cacheMaxGiB); without a grant every
route answers 404.

One check walks what a client does (a builder saves, sessions restore), on the real fleet:
  - without the grant the routes do not exist (404);
  - with it, a save of a volume's head answers the entry, and the org's volume list and count do not
    change (the entry's own volume is hidden and uncounted);
  - a restore of the exact key is a new volume of the caller holding the saved files byte for byte;
    mounted at create, the sandbox reads the same bytes;
  - a write to that restored volume never reaches the entry: the next restore has the saved bytes;
  - a prefix (restore_keys) finds the entry; a second save of a key is 409; a delete removes the
    entry and a restore after it is a miss (an empty volume).
The grant is the target's operator credential (meta.admin_key_file); the check puts back what it
replaced. Without the credential it Skips.
"""
from __future__ import annotations

import os
import time
import uuid

import gutil as g
from checks_deep_volumes import Vols, get, must_put, sha
from core import Fail, Skip, check, clock

SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
MIB = 1024 * 1024


def _operator_key(ctx):
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    return open(os.path.expanduser(p)).read().strip() or None


def _grant(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{org}", body, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def _caches_answer(ctx):
    return ctx.req("GET", "/v1/caches", retry_503=False)[0]


def _volume_ids(ctx):
    """Every volume the org's list shows, all pages."""
    ids, cursor = set(), None
    for _ in range(50):
        code, b, _ = ctx.req("GET", "/v1/volumes?limit=200" + (f"&before={cursor}" if cursor else ""))
        if code != 200 or not isinstance(b, dict):
            raise Fail(f"GET /v1/volumes -> {code}: {str(b)[:160]}")
        ids |= {v.get("id") for v in b.get("volumes") or []}
        cursor = b.get("next_cursor")
        if not cursor:
            return ids
    raise Fail("GET /v1/volumes paged past 10,000 volumes")


def _restore(ctx, vols, body):
    name = f"giga-cr-{uuid.uuid4().hex[:8]}"
    t0 = clock()
    code, b, _ = ctx.req("POST", "/v1/caches/restore", {"name": name, **body}, timeout=90)
    ms = (clock() - t0) * 1000
    if code != 201 or not isinstance(b, dict) or not (b.get("volume") or {}).get("id"):
        raise Fail(f"POST /v1/caches/restore {body} -> {code}: {str(b)[:200]}")
    vols.names.append(b["volume"]["id"])
    if b["volume"].get("name") != name:
        raise Fail(f"restore made volume {b['volume'].get('name')!r}, asked {name!r}")
    return b, ms


@check("volume.cache.save_restore", "volume", needs=("fleet",))
def save_restore(ctx):
    """Save a volume as a cache entry, restore it exact and by prefix, mount a restore, prove a restore's
    writes never reach the entry, refuse a second save of a key, delete; the routes are 404 without the grant."""
    admin = _operator_key(ctx)
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: {str(me)[:160]}")
    granted_before = _caches_answer(ctx) == 200
    if not granted_before and not admin:
        raise Skip("this org has no volume cache grant and the target gives no operator credential "
                   "(meta.admin_key_file) to grant one for the check")
    res = None
    with g.VOLUME_LOCK:
        vols = Vols(ctx)
        try:
            if not granted_before:
                # The off contract first: no route, whatever the method.
                for m, p, body in (("GET", "/v1/caches", None), ("POST", "/v1/caches/restore", {"namespace": "n", "key": "k", "name": "giga-x"})):
                    c, b, _ = ctx.req(m, p, body, retry_503=False)
                    if c != 404:
                        raise Fail(f"{m} {p} without the grant -> {c}: {str(b)[:160]} (wanted 404)")
                res = _grant(ctx, admin, org, {"set": {"cacheMaxGiB": 1}})
                g.until(lambda: _caches_answer(ctx) == 200, SETTLE_S, 2, "/v1/caches answering 200 after the grant")
            ns = f"giga-{ctx.run_id[:8]}-{uuid.uuid4().hex[:6]}"
            src_name, src = vols.make("cachesrc")
            files = {"/pkg/a.txt": b"alpha\n" * 1000, "/pkg/sub/b.bin": os.urandom(3 * MIB), "/README": b"cache me\n"}
            for p, data in files.items():
                must_put(ctx, src["id"], p, data)
            before = _volume_ids(ctx)

            t0 = clock()
            code, e, _ = ctx.req("POST", "/v1/caches", {"namespace": ns, "key": "deps-1", "volume": src["id"], "ttl_seconds": 3600}, timeout=90)
            ctx.time("cache_save", (clock() - t0) * 1000)
            if code != 201 or not isinstance(e, dict) or e.get("key") != "deps-1":
                raise Fail(f"POST /v1/caches -> {code}: {str(e)[:200]}")
            want_bytes = sum(len(d) for d in files.values())
            if not (want_bytes <= int(e.get("size_bytes") or 0) < want_bytes + MIB):
                raise Fail(f"entry size_bytes {e.get('size_bytes')}, wanted the {want_bytes} bytes of files saved")
            after = _volume_ids(ctx)
            if after != before:
                raise Fail(f"a save changed the volume list: +{sorted(after - before)} -{sorted(before - after)} "
                           "(an entry's own volume must be hidden)")

            dup, db_, _ = ctx.req("POST", "/v1/caches", {"namespace": ns, "key": "deps-1", "volume": src["id"]}, timeout=90)
            if dup != 409 or (db_ or {}).get("code") != "cache_key_exists":
                raise Fail(f"second save of deps-1 -> {dup}: {str(db_)[:160]} (wanted 409 cache_key_exists)")

            r1, ms = _restore(ctx, vols, {"namespace": ns, "key": "deps-1", "sync_mode": "git"})
            ctx.time("cache_restore", ms)
            if r1.get("hit") != "exact" or (r1.get("entry") or {}).get("id") != e["id"]:
                raise Fail(f"exact restore -> hit {r1.get('hit')!r}, entry {(r1.get('entry') or {}).get('id')!r}")
            v1 = r1["volume"]["id"]
            for p, data in files.items():
                c, body, _ = get(ctx, v1, p)
                if c != 200 or sha(body) != sha(data):
                    raise Fail(f"restored volume {p}: HTTP {c}, sha {sha(body or b'')[:12]} != saved {sha(data)[:12]}")

            # Mounted at create like any volume: the guest reads the saved bytes.
            t0 = clock()
            sid, _ = ctx.create(volumes={"/mnt/cache": {"volume": v1}})
            ctx.time("create_with_restored_mount", (clock() - t0) * 1000)
            out, _, _ = ctx.exec(sid, "sha256sum /mnt/cache/pkg/sub/b.bin | cut -d' ' -f1")
            if out.strip() != sha(files["/pkg/sub/b.bin"]):
                raise Fail(f"guest read {out.strip()[:12]} at /mnt/cache/pkg/sub/b.bin, saved {sha(files['/pkg/sub/b.bin'])[:12]}")
            # A write in the restored copy, saved, never reaches the entry.
            ctx.exec(sid, "echo changed > /mnt/cache/README && sync")
            mid = next((m.get("id") for m in (ctx.req("GET", f"/v1/sandboxes/{sid}/volumes")[1] or {}).get("mounts") or []
                        if m.get("mount_path") == "/mnt/cache"), None)
            if mid:
                ctx.req("POST", f"/v1/sandboxes/{sid}/volumes/{mid}/commit", {}, timeout=90)
            r2, _ = _restore(ctx, vols, {"namespace": ns, "key": "deps-1"})
            c, body, _ = get(ctx, r2["volume"]["id"], "/README")
            if c != 200 or body != files["/README"]:
                raise Fail(f"a restore after a write to another restore read /README = {body!r} (HTTP {c}), saved {files['/README']!r}")
            ctx.delete(sid)

            r3, _ = _restore(ctx, vols, {"namespace": ns, "key": "deps-9", "restore_keys": ["deps-"]})
            if r3.get("hit") != "prefix" or (r3.get("entry") or {}).get("key") != "deps-1":
                raise Fail(f"prefix restore -> hit {r3.get('hit')!r}, key {(r3.get('entry') or {}).get('key')!r}")

            code, lst, _ = ctx.req("GET", f"/v1/caches?namespace={g.q(ns)}")
            if code != 200 or [x.get("key") for x in (lst or {}).get("entries") or []] != ["deps-1"]:
                raise Fail(f"GET /v1/caches?namespace -> {code}: {str(lst)[:200]}")
            if (lst["entries"][0].get("hits") or 0) < 3:
                raise Fail(f"entry hits {lst['entries'][0].get('hits')} after 3 restores")

            code, _, _ = ctx.req("DELETE", f"/v1/caches/{e['id']}")
            if code != 204:
                raise Fail(f"DELETE /v1/caches/{e['id']} -> {code}")
            r4, _ = _restore(ctx, vols, {"namespace": ns, "key": "deps-1"})
            if r4.get("hit") != "miss" or r4.get("entry") is not None or int(r4["volume"].get("logical_bytes") or 0) != 0:
                raise Fail(f"restore after delete -> {str(r4)[:200]} (wanted a miss and an empty volume)")
            ctx.metric("cache_entry_bytes", int(e.get("size_bytes") or 0))
        finally:
            if res is not None:
                old = res.get("old") if isinstance(res.get("old"), dict) else None
                prev = (old or {}).get("cacheMaxGiB")
                _grant(ctx, admin, org, {"unset": ["cacheMaxGiB"]} if prev is None else {"set": {"cacheMaxGiB": prev}})
            vols.cleanup()


@check("volume.cache.namespace_bytes", "volume", kind="correctness", cost="light", needs=("fleet",))
def namespace_bytes(ctx):
    """A save's namespace byte cap evicts locally, accepts equality and rejects oversize atomically."""
    with g.VOLUME_LOCK:
        grant = None
        org = None
        admin = _operator_key(ctx)
        status = _caches_answer(ctx)
        if status not in (200, 404):
            raise Fail(f"GET /v1/caches -> {status}; refusing to change grant")
        if status == 404:
            if not admin:
                raise Skip("volume caches are not granted and target has no operator credential")
            code, me, _ = ctx.req("GET", "/v1/me")
            org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
            if not org:
                raise Fail(f"GET /v1/me -> {code}: {str(me)[:160]}")
            grant = _grant(ctx, admin, org, {"set": {"cacheMaxGiB": 1}})
        vols = None
        ns = f"giga-cap-{uuid.uuid4().hex[:12]}"
        entries = []
        try:
            if grant is not None:
                g.until(lambda: _caches_answer(ctx) == 200, SETTLE_S, 2, "cache grant ready")
            vols = Vols(ctx)
            _, src = vols.make("cachecap")
            must_put(ctx, src["id"], "/payload", b"c" * MIB)

            def save(namespace, key, **limits):
                code, body, _ = ctx.req("POST", "/v1/caches", {
                    "namespace": namespace, "key": key, "volume": src["id"], **limits,
                }, timeout=90)
                if code == 201 and isinstance(body, dict) and body.get("id"):
                    entries.append(body["id"])
                return code, body

            code, other = save(ns + "-other", "only")
            if code != 201:
                raise Fail(f"save other namespace -> {code}: {str(other)[:200]}")
            code, first = save(ns, "first")
            if code != 201 or int(first.get("size_bytes") or 0) < MIB:
                raise Fail(f"save first -> {code}: {str(first)[:200]}")
            size = int(first["size_bytes"])
            code, second = save(ns, "second", max_bytes=size)
            if code != 201 or second.get("evicted") != [first["id"]]:
                raise Fail(f"save at byte equality -> {code}: {str(second)[:200]}")
            code, before, _ = ctx.req("GET", "/v1/caches")
            if code != 200:
                raise Fail(f"list before oversized save -> {code}")
            ids = {e["id"] for e in before.get("entries", [])}
            if other["id"] not in ids or second["id"] not in ids:
                raise Fail("local eviction lost another namespace or the new entry")
            code, refused = save(ns, "oversized", max_bytes=size - 1, max_entries=1)
            if code != 413 or refused.get("code") != "cache_too_large":
                raise Fail(f"oversized save -> {code}: {str(refused)[:200]}")
            code, after, _ = ctx.req("GET", "/v1/caches")
            if code != 200 or {e["id"] for e in after.get("entries", [])} != ids:
                raise Fail("oversized save changed the cache entries")
            ctx.metric("namespace_cap_bytes", size)
        finally:
            try:
                try:
                    for entry in entries:
                        with ctx.cleanup_phase():
                            ctx.req("DELETE", f"/v1/caches/{entry}")
                finally:
                    if vols is not None:
                        vols.cleanup()
            finally:
                if grant is not None:
                    old = grant.get("old") if isinstance(grant.get("old"), dict) else {}
                    previous = old.get("cacheMaxGiB")
                    with ctx.cleanup_phase(timeout=90):
                        _grant(ctx, admin, org, {"unset": ["cacheMaxGiB"]} if previous is None
                               else {"set": {"cacheMaxGiB": previous}})
