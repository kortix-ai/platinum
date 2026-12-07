"""Real Python SDK conformance driver for the Kernel, Browser Use, Hyperbrowser and Anchor compat layers
(kernel, browser-use-sdk, hyperbrowser and anchorbrowser on PyPI). Changes nothing but base_url and the key.
Prints one PASS/FAIL row per assertion, CREATED <id> / PROFILE <id> for what it made, and exits 1 on any FAIL.

    pip install kernel==0.159.0 browser-use-sdk==3.12.1 hyperbrowser==1.16.0 anchorbrowser==1.0.1
    PT_TOKEN=pt_live_... PT_API_URL=https://api-dev.platinum.dev python3 browsers_more_py.py

The Python SDKs validate answers with pydantic (Browser Use requires UUID ids, Hyperbrowser and Anchor typed
fields), so this proves the answers' types as well as their paths, headers and bodies.
"""
import os
import sys
import time
import uuid

from kernel import Kernel, BadRequestError as KernelBadRequest, NotFoundError as KernelNotFound
from browser_use_sdk.v4 import BrowserUse, BrowserUseError
from hyperbrowser import Hyperbrowser
from hyperbrowser.exceptions import HyperbrowserError
from anchorbrowser import Anchorbrowser, BadRequestError as AnchorBadRequest

TOKEN = os.environ["PT_TOKEN"]
API = os.environ.get("PT_API_URL", "http://127.0.0.1:3000").rstrip("/")
RUN = f"py{os.getpid()}{int(time.time()) % 100000}"
failed = 0


def row(op, ok, detail=""):
    global failed
    failed += 0 if ok else 1
    print(f"{'PASS' if ok else 'FAIL'}  {op}{'  — ' + str(detail)[:160] if detail else ''}", flush=True)


def suite(name, fn):
    try:
        fn()
    except Exception as e:  # a crash is one FAIL row naming it, and the other suites still run
        row(f"{name} suite", False, f"{type(e).__name__}: {e}")


def is_ws(u):
    return isinstance(u, str) and u.startswith(("ws://", "wss://"))


# ── Kernel ─────────────────────────────────────────────────────────────────────
def kernel_suite():
    k = Kernel(api_key=TOKEN, base_url=f"{API}/compat/kernel", max_retries=0)
    b = k.browsers.create(tags={"suite": RUN}, timeout_seconds=120)
    print(f"CREATED {b.session_id}", flush=True)
    row("kernel.browsers.create", b.session_id.startswith("brw_") and is_ws(b.cdp_ws_url), b.session_id)
    got = k.browsers.retrieve(b.session_id)
    row("kernel.browsers.retrieve: a fresh cdp_ws_url and live view", is_ws(got.cdp_ws_url) and bool(got.browser_live_view_url))
    view = k.browsers.live_view.create(b.session_id, scope="read")
    row("kernel.browsers.live_view.create(read)", view.scope == "read" and bool(view.url))
    listed = [x.session_id for x in k.browsers.list(tags={"suite": RUN})]
    row("kernel.browsers.list(tags)", listed == [b.session_id], listed)
    p = k.profiles.create(name=f"kernel-{RUN}")
    print(f"PROFILE {p.id}", flush=True)
    row("kernel.profiles.create / retrieve by name", k.profiles.retrieve(f"kernel-{RUN}").id == p.id)
    try:
        k.browsers.create(gpu=True)
        row("kernel unsupported field → BadRequestError", False, "no error")
    except KernelBadRequest as e:
        row("kernel unsupported field → BadRequestError naming it", (e.body or {}).get("unsupported_fields") == ["gpu"], e.body)
    k.browsers.delete_by_id(b.session_id)
    try:
        k.browsers.retrieve(b.session_id)
        row("kernel.browsers.delete_by_id", False, "still readable")
    except KernelNotFound:
        row("kernel.browsers.delete_by_id", True)
    k.profiles.delete(p.id)


# ── Browser Use ────────────────────────────────────────────────────────────────
def browser_use_suite():
    bu = BrowserUse(api_key=TOKEN, base_url=f"{API}/compat/browser-use/api/v4", max_retries=0)
    s = bu.browsers.create(proxy_country_code=None, metadata={"suite": RUN}, timeout=10)
    row("browser_use.browsers.create: a UUID id the SDK validates", isinstance(s.id, uuid.UUID) and is_ws(s.cdp_url), s.id)
    print(f"CREATED {s.id}", flush=True)
    got = bu.browsers.get(s.id)
    row("browser_use.browsers.get", str(got.status.value if hasattr(got.status, "value") else got.status) == "active" and is_ws(got.cdp_url))
    page = bu.browsers.list(metadata=[f"suite={RUN}"])
    row("browser_use.browsers.list(metadata)", [x.id for x in page.items] == [s.id] and page.total_items == 1)
    p = bu.profiles.create(name="py profile", user_id=RUN)
    print(f"PROFILE {p.id}", flush=True)
    row("browser_use.profiles.create", isinstance(p.id, uuid.UUID) and p.user_id == RUN)
    try:
        bu.browsers.create(proxy_country_code=None, allow_resizing=True)
        row("browser_use unsupported field → 422", False, "no error")
    except BrowserUseError as e:
        row("browser_use unsupported field → 422 naming it", e.status_code == 422 and "allowResizing" in str(e), str(e))
    stopped = bu.browsers.stop(s.id)
    row("browser_use.browsers.stop", str(stopped.status.value if hasattr(stopped.status, "value") else stopped.status) == "stopped")
    bu.profiles.delete(p.id)


# ── Hyperbrowser ───────────────────────────────────────────────────────────────
def hyperbrowser_suite():
    hb = Hyperbrowser(api_key=TOKEN, base_url=f"{API}/compat/hyperbrowser")
    s = hb.sessions.create(params={"timeout_minutes": 5, "view_only_live_view": True})
    print(f"CREATED {s.id}", flush=True)
    row("hyperbrowser.sessions.create", s.id.startswith("brw_") and is_ws(s.ws_endpoint) and bool(s.live_url), s.id)
    got = hb.sessions.get(s.id)
    row("hyperbrowser.sessions.get", got.status == "active" and is_ws(got.ws_endpoint))
    listed = hb.sessions.list()
    row("hyperbrowser.sessions.list", any(x.id == s.id for x in listed.sessions), listed.total_count)
    p = hb.profiles.create(params={"name": f"hb {RUN}"})
    print(f"PROFILE {p.id}", flush=True)
    row("hyperbrowser.profiles.create / get", hb.profiles.get(p.id).name == f"hb {RUN}")
    try:
        hb.sessions.create(params={"adblock": True})
        row("hyperbrowser unsupported field → 400", False, "no error")
    except HyperbrowserError as e:
        row("hyperbrowser unsupported field → 400 naming it", e.status_code == 400 and "adblock" in str(e), str(e))
    row("hyperbrowser.sessions.stop", hb.sessions.stop(s.id).success is True)
    row("hyperbrowser stopped session reads closed", hb.sessions.get(s.id).status == "closed")
    hb.profiles.delete(p.id)


# ── Anchor ─────────────────────────────────────────────────────────────────────
def anchor_suite():
    an = Anchorbrowser(api_key=TOKEN, base_url=f"{API}/compat/anchor", max_retries=0)
    created = an.sessions.create_session(session={"tags": [RUN], "timeout": {"max_duration": 5}, "recording": {"active": False}})
    sid = created.data.id
    print(f"CREATED {sid}", flush=True)
    row("anchor.sessions.create_session", sid.startswith("brw_") and is_ws(created.data.cdp_url) and bool(created.data.live_view_url), sid)
    got = an.sessions.get_session(sid)
    row("anchor.sessions.get_session", got.data.status == "running", got.data.status)
    listed = an.sessions.list_sessions(tags=RUN)
    row("anchor.sessions.list_sessions(tags)", [x.id for x in listed.data.sessions] == [sid])
    an.profiles.create_profile(name=f"anchor-{RUN}", source="session", session_id=sid)
    row("anchor.profiles.create_profile from the session", an.profiles.get_profile(f"anchor-{RUN}").data.name == f"anchor-{RUN}")
    try:
        an.sessions.create_session(browser={"adblock": {"active": True}})
        row("anchor unsupported field → BadRequestError", False, "no error")
    except AnchorBadRequest as e:
        row("anchor unsupported field → BadRequestError naming it", "browser.adblock.active" in str(e), str(e))
    an.sessions.delete_session(sid)
    row("anchor.sessions.delete_session", an.sessions.get_session(sid).data.status == "completed")
    an.profiles.delete_profile(f"anchor-{RUN}")


for name, fn in [("kernel", kernel_suite), ("browser_use", browser_use_suite), ("hyperbrowser", hyperbrowser_suite), ("anchor", anchor_suite)]:
    suite(name, fn)
print(f"done: {failed} failed", flush=True)
sys.exit(1 if failed else 0)
