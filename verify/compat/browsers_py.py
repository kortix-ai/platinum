"""Real Python SDK conformance driver for the cloud-browser compat layers (browserbase, steel-sdk
on PyPI). Changes nothing but base_url and the key. Prints one PASS/FAIL row per assertion and
exits 1 on any FAIL.

    PT_TOKEN=pt_live_... PT_API_URL=https://api-dev.platinum.dev python3 browsers_py.py
    # optional: PT_PROXY_COUNTRY=US  (sessions use the managed residential proxy in that country)
"""
import os
import sys

from browserbase import Browserbase, BadRequestError as BBBadRequest, NotFoundError as BBNotFound
from steel import Steel, BadRequestError as SteelBadRequest

TOKEN = os.environ["PT_TOKEN"]
API = os.environ.get("PT_API_URL", "http://127.0.0.1:3000").rstrip("/")
COUNTRY = os.environ.get("PT_PROXY_COUNTRY")
failed = 0


def row(op, ok, detail=""):
    global failed
    failed += 0 if ok else 1
    print(f"{'PASS' if ok else 'FAIL'}  {op}{'  — ' + str(detail) if detail else ''}", flush=True)


bb = Browserbase(api_key=TOKEN, base_url=f"{API}/compat/browserbase", max_retries=0)
steel = Steel(steel_api_key=TOKEN, base_url=f"{API}/compat/steel", max_retries=0)
proxies = [{"type": "browserbase", "geolocation": {"country": COUNTRY}}] if COUNTRY else None

# ── Browserbase ────────────────────────────────────────────────────────────────
s = bb.sessions.create(keep_alive=True, api_timeout=300, user_metadata={"suite": "py", "run": {"id": "py-1"}},
                       **({"proxies": proxies} if proxies else {}))
row("bb.sessions.create", s.id.startswith("brw_") and s.status == "RUNNING", f"id={s.id} status={s.status}")
row("bb create: connect_url is a CDP WebSocket URL", s.connect_url.startswith(("ws://", "wss://")), s.connect_url[:60])
got = bb.sessions.retrieve(s.id)
row("bb.sessions.retrieve: user_metadata round-trips", got.user_metadata == {"suite": "py", "run": {"id": "py-1"}}, got.user_metadata)
listed = bb.sessions.list(q="user_metadata['run']['id']:'py-1'")
row("bb.sessions.list(q=user_metadata[...])", [x.id for x in listed] == [s.id], [x.id for x in listed])
live = bb.sessions.debug(s.id)
row("bb.sessions.debug: live view URL", bool(live.debugger_fullscreen_url), live.debugger_fullscreen_url[:60])
try:
    bb.sessions.create(browser_settings={"block_ads": True})
    row("bb unsupported field → BadRequestError", False, "no error")
except BBBadRequest as e:
    row("bb unsupported field → BadRequestError", "blockAds is not supported" in str(e), str(e)[:100])
ctx = bb.contexts.create(name=f"py-ctx-{os.getpid()}")
row("bb.contexts.create", ctx.id.startswith("bpf_"), ctx.id)
row("bb.contexts.retrieve", bb.contexts.retrieve(ctx.id).id == ctx.id)
done = bb.sessions.update(s.id, status="REQUEST_RELEASE")
row("bb.sessions.update(REQUEST_RELEASE)", done.status == "COMPLETED", done.status)
bb.contexts.delete(ctx.id)
try:
    bb.contexts.retrieve(ctx.id)
    row("bb.contexts.delete → retrieve 404", False, "still there")
except BBNotFound:
    row("bb.contexts.delete → retrieve 404", True)

# ── Steel ──────────────────────────────────────────────────────────────────────
use_proxy = {"geolocation": {"country": COUNTRY}} if COUNTRY else None
st = steel.sessions.create(api_timeout=300_000, metadata={"suite": "py"}, **({"use_proxy": use_proxy} if use_proxy else {}))
row("steel.sessions.create", st.id.startswith("brw_") and st.status == "live", f"id={st.id} status={st.status}")
row("steel create: websocket_url, debug_url, session_viewer_url",
    st.websocket_url.startswith(("ws://", "wss://")) and bool(st.debug_url) and bool(st.session_viewer_url))
row("steel.sessions.retrieve", steel.sessions.retrieve(st.id).status == "live")
page = steel.sessions.list(metadata={"suite": "py"})
row("steel.sessions.list(metadata=...)", [x.id for x in page.sessions] == [st.id], [x.id for x in page.sessions])
try:
    steel.sessions.create(user_agent="custom")
    row("steel unsupported field → BadRequestError", False, "no error")
except SteelBadRequest as e:
    row("steel unsupported field → BadRequestError", "userAgent is not supported" in str(e), str(e)[:100])
rel = steel.sessions.release(st.id)
row("steel.sessions.release", rel.success, rel.message)
row("steel released session reads released", steel.sessions.retrieve(st.id).status == "released")

print(f"done: {failed} failed", flush=True)
sys.exit(1 if failed else 0)
