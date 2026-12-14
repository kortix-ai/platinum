"""Full browser profiles: the whole Chromium profile directory, saved as sealed versions.

`browsers.full_profile_archive` makes no sandbox. A full profile takes two uploads of a small
user-data-dir archive as versions 1 and 2, lists both, downloads each byte for byte (before and
after a rollback to 1), refuses an archive with a path outside the directory and a gzip one as
archive_invalid without adding a version, refuses its storage state (profile_format_mismatch), and
a sealed full profile refuses its archive with profile_sealed, to the run's key and the target's
operator credential. Delete removes both profiles.

`browsers.full_profile` signs in on one browser the way a web app does (a cookie, localStorage and
an IndexedDB record on one origin), saves the browser into a full profile, starts a second browser
from that profile, and reads all three back there. The page is served inside the guest by CDP's
Fetch domain, so nothing leaves the guest and no site is needed. It then checks what a user sees
around it: the save restarted Chromium and says so, the version list, the archive download (a
zstd stream of the size and digest the profile reports), a rollback refused for a version that is
not kept, a gzip upload refused as archive_invalid, and the profile gone after delete.
"""
import base64
import hashlib
import json
import os

from checks_browsers import _create_running, _operator_key, browsers_on, failure_metric
from core import Fail, Skip, check

# Small user-data-dirs (Local State, Last Version 155.0.8059.84, Default/Cookies, an IndexedDB
# log) as `tar -C <dir> -cf - . | zstd` writes them, built by apps/api/src/test/profileArchiveFixture.ts;
# TRAVERSAL adds ../../etc/cron.d/giga.
_ARCHIVE_A = base64.b64decode(
    "KLUv/WAAG30JADIOLSNQa5sDiEzgtgR/Zs0I1XFfP8See7SZp0kLbSJpFP+NmdmhDMkl/LUN+Cj7aswppnm6oR9lGkevXFmsXq9u7YIhxgS3bFcNJJp+6MZR8ABew2kkS/EtQJCROjqLgWL5u6J2FCAkWIvd/9/F5/EYncimaABf0Svz/o0d0ImgPkgxeovSSAQigIA6coAQg4A8JUv2m2xrSXZ8UZGehwAXpfkn9GL0SE553uTPu7Z5dsvs/j+VBjAgQAORzFQHBVQ/tO9PddG5YUxV7HgAzsQGBoGVjQWdVHoEAvohMHjADbRd1QEjwTXhAF8gXW1jVILcO5CmDUAClA2oqmXM5lmACzoZ8aoao86RG2CdYFb1pJlVgTkpMJVHxgPeRhsLjEnNUwck36k3GCZjGZ/KEA==")
_ARCHIVE_B = base64.b64decode(
    "KLUv/WAAG30JADIOLSNQa5sDiEzgtgR/Zs0I1XFfP8See7SZp0kLbSJpFP+NmdmhDMkl/LUN+Cj7aswppnm6oR9lGkevXFmsXq9u7YIhxgS3bFcNJJp+6MZRwAC8htNIluJbgCAjdXQWA8Xyd0XtKEBIsBa7/7+Lz+MxOpFN0QC+olfm/Rs7oBNBfZBi9BalkQhEAAF15AAhBgF5SpbsN9nWkuz4oiI9DwEuSvNP6MXokZzyvMmfd23z7JbZ/X8qDTAgQAORzFQHBVQ/tO9PddG5YUxV7HgAzsQGBoGVjQWdVHoEAvohMHjADbRd1QEjwTXhAF8gXW1jVILcO5CmDUAClA2oqmXM5lmACzoZ8aoao86RG2CdYFb1pJlVgTkpMJVHxgPeRhsLjEnNUwck36k3GCZjGZ/KEA==")
_ARCHIVE_TRAVERSAL = base64.b64decode(
    "KLUv/WAAH1UKAIJPMCNAaawD78qL2kzjLcaIBS79ffTlokBaFcgLUZOkbsNxDGOMDA3G+D3Qs5xdRNmsZsK1u1ZSLOkzfmK0yFlD3GKcCCrAaBkH2itXErzfr2OcSJjzwDHCvAQODmxAZ0EgKaLmk2RUKDihpQDR2pnZBCGEGAcYa/f/dzNiPAU8aFMWoK/st5v/1osITRIaqDm9Ze3j4QgwSDgtRMkYHFeKJHxOuLVE4XwToaLXxGWt/irfnBjaSt+c/HrXWN+Ou93/69o2IEADkczUNv0rcD0V1l2jl2xAqogwTnrM1cWwo8vsmKrY8QCegQ0MDCsbCzqp9AgE9ENg8IAbaDtVB0SC64QDfEF3dY1RiQ7fgTRtABKgbEBUTcY2yQJc0MmIp6qx6gByA5ATzOqYNLMqMCcFpvLIeMDbaGOBMal56oDkO/UGw2Qs41MZAg==")
_ZSTD = {"Content-Type": "application/zstd"}


def _upload(ctx, pid, data):
    return ctx.req("PUT", f"/v1/browsers/profiles/{pid}/archive", data=data, headers=_ZSTD, retry_503=False)


def _download(ctx, pid, headers=None):
    return ctx.req("GET", f"/v1/browsers/profiles/{pid}/archive", raw=True, retry_503=False, headers=headers)


@check("browsers.full_profile_archive", "browsers", kind="correctness", cost="light", serial=True)
def browsers_full_profile_archive(ctx):
    """A full profile keeps uploaded archives as versions, returns each byte for byte, rolls back, refuses a bad archive, and stays sealed."""
    with browsers_on(ctx, template=False), failure_metric(ctx):
        _full_profile_archive(ctx)


def _full_profile_archive(ctx):
    tag = os.urandom(4).hex()
    made = []
    try:
        code, p, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": f"giga-{tag}-archive", "format": "full"})
        if code != 201 or not isinstance(p, dict) or p.get("format") != "full" or p.get("archive") is not None:
            raise Fail(f"create a full profile -> {code}: {str(p)[:200]}")
        pid = p["id"]
        made.append(pid)
        for n, data in ((1, _ARCHIVE_A), (2, _ARCHIVE_B)):
            code, up, _ = _upload(ctx, pid, data)
            if code == 503 and isinstance(up, dict) and up.get("code") == "profile_storage_unavailable":
                raise Skip("this target has no object storage for full profiles")
            a = (up or {}).get("archive") or {} if isinstance(up, dict) else {}
            if code != 200 or a.get("version") != n or a.get("bytes") != len(data) or a.get("sha256") != hashlib.sha256(data).hexdigest() \
                    or a.get("chromium_version") != "155.0.8059.84" or a.get("source") != "upload":
                raise Fail(f"upload {n} -> {code}: {str(up)[:200]}")
        code, v, _ = ctx.req("GET", f"/v1/browsers/profiles/{pid}/versions")
        if code != 200 or v.get("current") != 2 or [x.get("version") for x in v.get("versions", [])] != [2, 1]:
            raise Fail(f"versions -> {code}: {str(v)[:200]}")
        if any(k in json.dumps(v) for k in ('"dek"', '"kid"', ".ptpa")):
            raise Fail("a versions read shows a storage key or a sealed data key")
        code, raw, _ = _download(ctx, pid)
        if code != 200 or raw != _ARCHIVE_B:
            raise Fail(f"download of version 2 -> {code}: not the bytes uploaded")
        code, r, _ = ctx.req("POST", f"/v1/browsers/profiles/{pid}/rollback", {"version": 1})
        if code != 200 or ((r or {}).get("archive") or {}).get("version") != 1:
            raise Fail(f"rollback to 1 -> {code}: {str(r)[:200]}")
        code, raw, _ = _download(ctx, pid)
        if code != 200 or raw != _ARCHIVE_A:
            raise Fail(f"download after the rollback -> {code}: not version 1's bytes")
        for what, data in (("a path outside the directory", _ARCHIVE_TRAVERSAL), ("gzip", b"\x1f\x8b\x08\x00not a profile")):
            code, r, _ = _upload(ctx, pid, data)
            if code != 400 or not isinstance(r, dict) or r.get("code") != "archive_invalid":
                raise Fail(f"an archive with {what} -> {code}: {str(r)[:160]}")
        code, v, _ = ctx.req("GET", f"/v1/browsers/profiles/{pid}/versions")
        if [x.get("version") for x in v.get("versions", [])] != [2, 1] or v.get("current") != 1:
            raise Fail(f"a refused archive changed the versions: {str(v)[:200]}")
        code, r, _ = ctx.req("GET", f"/v1/browsers/profiles/{pid}/state", retry_503=False)
        if code != 409 or r.get("code") != "profile_format_mismatch":
            raise Fail(f"the storage state of a full profile -> {code}: {str(r)[:160]}")

        code, sp, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": f"giga-{tag}-sealed-full", "format": "full", "exportable": False})
        if code != 201:
            raise Fail(f"create a sealed full profile -> {code}: {str(sp)[:200]}")
        made.append(sp["id"])
        if _upload(ctx, sp["id"], _ARCHIVE_A)[0] != 200:
            raise Fail("upload into a sealed full profile refused")
        whom = [("the run's key", None)]
        op = _operator_key(ctx)
        if op:
            whom.append(("the operator credential", {"Authorization": f"Bearer {op}"}))
        for who, headers in whom:
            code, raw, _ = _download(ctx, sp["id"], headers)
            body = raw.decode("utf-8", "replace") if isinstance(raw, (bytes, bytearray)) else str(raw)
            if code != 403 or "profile_sealed" not in body or raw == _ARCHIVE_A:
                raise Fail(f"download of a sealed full profile with {who} -> {code}")
    finally:
        for pid in made:
            ctx.req("DELETE", f"/v1/browsers/profiles/{pid}")
    for pid in made:
        if ctx.req("GET", f"/v1/browsers/profiles/{pid}")[0] != 404:
            raise Fail("a deleted full profile still reads")


ORIGIN = "https://full-profile.giga.example"

# node -e <this> set|get <origin>: drives Chromium's own DevTools port (127.0.0.1:9222) in the guest. A
# create may answer before Chromium listens there (its CDP URL waits for it; this port does not), so the
# driver waits for the port, up to 30 s, before it fails.
_DRIVER = r"""
const [mode, origin] = process.argv.slice(1);
const SET = `(async () => {
  document.cookie = 'giga_sid=s-full; max-age=31536000; path=/; secure; samesite=lax';
  localStorage.setItem('giga_ls', 'l-full');
  const db = await new Promise((ok, no) => { const r = indexedDB.open('giga', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
  await new Promise((ok, no) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put('t-full', 'token'); tx.oncomplete = ok; tx.onerror = () => no(tx.error); });
  db.close();
  return 'stored';
})()`;
const GET = `(async () => {
  const idb = await new Promise((ok) => { const r = indexedDB.open('giga'); r.onupgradeneeded = () => r.transaction.abort(); r.onerror = () => ok(null);
    r.onsuccess = () => { const db = r.result; if (!db.objectStoreNames.contains('kv')) { db.close(); return ok(null); }
      const g = db.transaction('kv').objectStore('kv').get('token'); g.onsuccess = () => { db.close(); ok(g.result ?? null); }; g.onerror = () => ok(null); }; });
  return { cookie: document.cookie, localStorage: localStorage.getItem('giga_ls'), indexedDB: idb };
})()`;
(async () => {
  const end = Date.now() + 30000;
  let v;
  for (;;) {
    try { v = await (await fetch('http://127.0.0.1:9222/json/version')).json(); break; }
    catch (e) { if (Date.now() > end) throw e; await new Promise((r) => setTimeout(r, 250)); }
  }
  const ws = new WebSocket(v.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pend = new Map(); let onEvent = () => {};
  ws.onmessage = (m) => { const x = JSON.parse(m.data); if (x.id && pend.has(x.id)) { pend.get(x.id)(x); pend.delete(x.id); } else onEvent(x); };
  const send = (method, params = {}, sessionId) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  const { result: { targetId } } = await send('Target.createTarget', { url: 'about:blank' });
  const { result: { sessionId } } = await send('Target.attachToTarget', { targetId, flatten: true });
  let loaded; const page = Buffer.from('<!doctype html><p>giga</p>').toString('base64');
  onEvent = (m) => {
    if (m.sessionId !== sessionId) return;
    if (m.method === 'Fetch.requestPaused') send('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html' }], body: page }, sessionId);
    if (m.method === 'Page.loadEventFired' && loaded) loaded();
  };
  await send('Page.enable', {}, sessionId);
  await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId);
  const done = new Promise((r) => { loaded = r; setTimeout(r, 15000); });
  await send('Page.navigate', { url: origin + '/' }, sessionId);
  await done;
  const r = await send('Runtime.evaluate', { expression: mode === 'set' ? SET : GET, awaitPromise: true, returnByValue: true }, sessionId);
  console.log(JSON.stringify(r.result && r.result.result ? r.result.result.value : r));
  await send('Target.closeTarget', { targetId });
  process.exit(0);
})().catch((e) => { console.log(JSON.stringify({ error: String(e) + (e && e.cause ? ` (${e.cause})` : '') })); process.exit(1); });
"""


def _drive(ctx, sid, mode):
    # check_rc=False: a failed exec's message would be the whole script; the driver's own error says why.
    out, rc, _ = ctx.exec(sid, ["node", "-e", _DRIVER, mode, ORIGIN], timeout_ms=75000, check_rc=False)
    try:
        got = json.loads(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        got = None
    if rc != 0 or got is None:
        raise Fail(f"the page driver ({mode}) exit {rc}: {out[-200:]!r}")
    return got


@check("browsers.full_profile", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_full_profile(ctx):
    """A sign-in kept in a cookie, localStorage and IndexedDB survives a full profile from one browser into a new one."""
    with browsers_on(ctx), failure_metric(ctx):
        _full_profile(ctx)


def _full_profile(ctx):
    tag = os.urandom(4).hex()
    pid = None
    made = []
    try:
        code, p, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": f"giga-{tag}-full", "format": "full"})
        if code != 201 or not isinstance(p, dict) or p.get("format") != "full" or p.get("archive") is not None:
            raise Fail(f"create a full profile -> {code}: {str(p)[:200]}")
        pid = p["id"]

        bid, sid, _ = _create_running(ctx)
        made.append(bid)
        if _drive(ctx, sid, "set") != "stored":
            raise Fail("the page could not store its sign-in")

        code, saved, ms = ctx.req("POST", f"/v1/browsers/{bid}/save-profile", {"profile_id": pid, "format": "full"}, timeout=240)
        if code != 200 or not isinstance(saved, dict) or (saved.get("archive") or {}).get("version") != 1 or saved.get("chromium_restarted") is not True:
            raise Fail(f"save-profile format full -> {code}: {str(saved)[:200]}")
        ctx.time("browser_save_full_profile", ms)
        archive = saved["archive"]
        ctx.metric("full_profile_archive_bytes", archive.get("bytes"))
        if "s-full" in json.dumps(saved) or "t-full" in json.dumps(saved):
            raise Fail("a save answer carries a stored value")
        # The saved browser still runs after its Chromium restarted, and is still signed in.
        if _drive(ctx, sid, "get").get("indexedDB") != "t-full":
            raise Fail("the saved browser lost its IndexedDB record across the restart")

        code, b2, ms = ctx.req("POST", "/v1/browsers", {"name": f"giga-{tag}-loaded", "profile_id": pid}, timeout=240, retry_503=False)
        if code != 201 or not isinstance(b2, dict) or b2.get("status") != "running":
            raise Fail(f"create from the full profile -> {code}: {str(b2)[:200]}")
        made.append(b2["id"])
        if b2.get("sandbox_id"):
            ctx.adopt(b2["sandbox_id"])
        ctx.time("browser_create_from_full_profile", ms)
        got = _drive(ctx, b2["sandbox_id"], "get")
        want = {"cookie": "giga_sid=s-full", "localStorage": "l-full", "indexedDB": "t-full"}
        if got != want:
            raise Fail(f"the new browser read back {got}, want {want}")

        code, v, _ = ctx.req("GET", f"/v1/browsers/profiles/{pid}/versions")
        if code != 200 or v.get("current") != 1 or [x.get("version") for x in v.get("versions", [])] != [1]:
            raise Fail(f"versions -> {code}: {str(v)[:200]}")
        code, raw, _ = ctx.req("GET", f"/v1/browsers/profiles/{pid}/archive", raw=True, timeout=120)
        if code != 200 or not isinstance(raw, (bytes, bytearray)) or raw[:4] != b"\x28\xb5\x2f\xfd":
            raise Fail(f"archive download -> {code}: not a zstd stream")
        if len(raw) != archive["bytes"] or hashlib.sha256(raw).hexdigest() != archive["sha256"]:
            raise Fail(f"the archive download is {len(raw)} bytes, the profile says {archive['bytes']}")
        code, r, _ = ctx.req("POST", f"/v1/browsers/profiles/{pid}/rollback", {"version": 7})
        if code != 404:
            raise Fail(f"rollback to a version not kept -> {code}: {str(r)[:160]}")
        code, r, _ = ctx.req("PUT", f"/v1/browsers/profiles/{pid}/archive", data=b"\x1f\x8b\x08\x00not a profile",
                             headers={"Content-Type": "application/zstd"})
        if code != 400 or not isinstance(r, dict) or r.get("code") != "archive_invalid":
            raise Fail(f"a gzip upload -> {code}: {str(r)[:160]}")
    finally:
        for b in made:
            ctx.req("DELETE", f"/v1/browsers/{b}", timeout=120)
        if pid:
            ctx.req("DELETE", f"/v1/browsers/profiles/{pid}")
    code, _, _ = ctx.req("GET", f"/v1/browsers/profiles/{pid}")
    if code != 404:
        raise Fail(f"a deleted profile still reads ({code})")
