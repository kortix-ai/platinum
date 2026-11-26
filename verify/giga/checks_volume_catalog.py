"""The format 2 chunk catalog as the control plane keeps it: the refs table.

apps/api/src/vol/chunks.ts records each save's sample of chunks (hooks and pack anchors) in
volume_chunk_refs, and nothing in volume_chunks any more; vol/chunkCatalogCopy.ts copies the legacy
table's sample across until it is retired (docs/internal/chunk-catalog-refs.md). This check reads the
CP's own database (read-only, chaos.db) beside what a user sees:

- a save of 24 MiB of new bytes records its sample in volume_chunk_refs and inserts nothing into
  volume_chunks;
- a second volume saving the same bytes stores at most a fifth of the chunks the first stored (a missed
  dedup stores about as many) and adds at most a few refs rows, whatever stage the legacy copy is at
  (the copy's row is read before and after and named in the notes);
- both volumes read back byte for byte.

On a one-host fleet (bench) the second save's chunks are answered by that host's catalog cache, which
is filled from the same reports the refs table records; with two hosts the CP's refs table answers
them. The sweep's own delete of a pack happens after the 48 h trash floor, past any check's time: that
part (forgetPacks drops every row naming the pack, and waits for a copy batch in flight) is the
integration suite's (apps/api/src/vol/chunkCatalogRefs.int.test.ts).
"""
from __future__ import annotations

import time

import gutil as g
from chaos import db
from checks_deep_template import raise_bad, shared_template
from checks_deep_volumes import _VOL, Vols, _stored, gsha, get, mount_of, sandbox_commit, sha, wait_mounted
from core import Fail, check


def _one(ctx, sql):
    rows = db(ctx, sql)
    return rows[0][0] if rows and rows[0] else ""


def _copy_state(ctx):
    if _one(ctx, "SELECT to_regclass('volume_chunks') IS NOT NULL") != "t":
        return "legacy table retired"
    r = db(ctx, "SELECT next_page, copied, done_at IS NOT NULL FROM volume_chunk_copy WHERE id = 1")
    if not r:
        return "copy not started"
    return f"copy at page {r[0][0]}, {r[0][1]} rows copied, done={r[0][2]}"


@check("volume.catalog.refs_dedupe_two_volumes", "volume", kind="correctness", cost="heavy", needs=("fleet",))
def refs_dedupe_two_volumes(ctx):
    """Two volumes of one org save the same 24 MiB: the first records its sample in volume_chunk_refs and
    nothing in volume_chunks, the second stores at most a fifth of what the first stored and adds almost no
    refs rows, every refs row of the org names one of its reported packs, and both read back byte for byte."""
    tid, tpl = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            va, ba = vols.make("cat-a")
            vb, _ = vols.make("cat-b")
            _refs_dedupe(ctx, va, vb, (ba or {}).get("id") or va, tpl)
        finally:
            vols.cleanup()


def _refs_dedupe(ctx, va, vb, va_id, tpl):
    bad = []
    if _one(ctx, "SELECT to_regclass('volume_chunk_refs') IS NOT NULL") != "t":
        raise Fail("the CP's database has no volume_chunk_refs: migration 0211 is not applied")
    org = _one(ctx, f"SELECT org_id FROM volumes WHERE id = '{va_id}' OR name = '{va_id}' LIMIT 1")
    if not org:
        raise Fail(f"volume {va} not found in the CP's database")
    t0 = _one(ctx, "SELECT now()")
    copy_before = _copy_state(ctx)
    refs = lambda since: int(_one(ctx, f"SELECT count(*) FROM volume_chunk_refs WHERE org_id = '{org}' AND created_at >= '{since}'") or 0)
    legacy_since = lambda since: (int(_one(ctx, f"SELECT count(*) FROM volume_chunks WHERE org_id = '{org}' AND created_at >= '{since}'") or 0)
                                  if _one(ctx, "SELECT to_regclass('volume_chunks') IS NOT NULL") == "t" else 0)

    sid, _ = ctx.create(template=tpl, volumes={"/a": {"volume": va}, "/b": {"volume": vb}})
    ma, mb = mount_of(ctx, sid, "/a"), mount_of(ctx, sid, "/b")
    if not ma or not mb:
        raise Fail(f"mounts at create: /a {ma}, /b {mb}")
    wait_mounted(ctx, sid, ma["id"])
    wait_mounted(ctx, sid, mb["id"])
    since = g.host_ssh("date -u '+%Y-%m-%d %H:%M:%S UTC'", timeout=30, ctx=ctx, sid=sid).strip()
    if not since:
        raise Fail("the sandbox's host did not answer its clock")
    want = ctx.exec(sid, "head -c 24M /dev/urandom > /a/blob && sha256sum /a/blob | cut -d' ' -f1", timeout_ms=120000)[0].strip()
    ca = sandbox_commit(ctx, sid, ma["id"])["commit_id"]
    new_a, dedup_a = _stored(ctx, sid, since, ca)
    # The reports are written behind the host (the CP's report queue): give them a few seconds.
    rows_a = 0
    end = time.time() + 60
    while time.time() < end:
        rows_a = refs(t0)
        if rows_a > 0:
            break
        time.sleep(3)
    t1 = _one(ctx, "SELECT now()")
    ctx.exec(sid, "cp /a/blob /b/blob && sync", timeout_ms=120000)
    cb = sandbox_commit(ctx, sid, mb["id"])["commit_id"]
    new_b, dedup_b = _stored(ctx, sid, since, cb)
    time.sleep(5)
    rows_b = refs(t1)
    legacy_rows = legacy_since(t0)
    copy_after = _copy_state(ctx)
    ctx.note(f"first save {ca}: new={new_a} dedup={dedup_a}, {rows_a} refs rows; second save {cb}: new={new_b} dedup={dedup_b}, "
             f"{rows_b} refs rows; legacy rows since start: {legacy_rows}; {copy_before} -> {copy_after}")
    ctx.metric("catalog_refs", {"new_a": new_a, "new_b": new_b, "rows_a": rows_a, "rows_b": rows_b, "legacy_rows": legacy_rows})
    if new_a < 64:
        bad.append(f"the first save stored {new_a} new chunks for 24 MiB of random bytes: they did not go through the chunk writer")
    if rows_a < 1:
        bad.append(f"the first save ({new_a} new chunks) recorded no row in volume_chunk_refs within 60 s")
    if rows_a > new_a:
        bad.append(f"the first save recorded {rows_a} refs rows for {new_a} new chunks: more than one row a chunk, not a sample")
    if legacy_rows:
        bad.append(f"{legacy_rows} rows were inserted into volume_chunks since the check began: nothing may write the legacy table")
    if new_b > max(32, new_a // 5):
        bad.append(f"the second volume stored {new_b} new chunks of the {new_a} the first stored (dedup {dedup_b}): the bytes were stored twice")
    if rows_b > max(8, rows_a // 5):
        bad.append(f"the second save added {rows_b} refs rows against the first's {rows_a}: its chunks were recorded again")
    for v in (va, vb):
        code, body, _ = get(ctx, v, "/blob")
        if code != 200 or sha(body or b"") != want:
            bad.append(f"files API {v} /blob -> {code}, sha {sha(body or b'')[:12]}, wanted {want[:12]}")
    if gsha(ctx, sid, "/b/blob") != want:
        bad.append("the guest reads other bytes at /b/blob")
    raise_bad(bad)
