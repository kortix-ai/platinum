"""Drive native Ctrl+V through the candidate /live UI using a disposable local Chrome profile.

The caller provides a control link to a synthetic remote page with the first input focused.
No fixture content or link is printed, and no clipboard permission is granted to the remote page.
"""
import json
import os
import pathlib
import select
import subprocess
import tempfile
import time
import urllib.request

from checks_browsers import _Cdp
from checks_web_cm import _bun
from core import Fail
from gutil import find_tool


def _chrome():
    found = os.environ.get("GIGA_CHROMIUM") or find_tool("chromium") or find_tool("google-chrome")
    if found:
        return found
    roots = [pathlib.Path(os.environ.get("PLAYWRIGHT_BROWSERS_PATH", "")), pathlib.Path.home() / ".cache/ms-playwright"]
    for root in filter(lambda p: p.is_absolute(), roots):
        for path in sorted(root.glob("chromium-*/chrome-linux*/chrome"), reverse=True):
            if os.access(path, os.X_OK):
                return str(path)
    raise Fail("native clipboard verification requires Chromium on the runner (GIGA_CHROMIUM or Playwright cache)")


class ViewerNotReady(Fail):
    """The /live viewer never enabled Take control: nothing was clicked or typed yet."""


def drive_clipboard(origin, upstream, granted, override, note=None):
    """One drive through the /live UI. A viewer that never became ready (release gates 449daf4ae and 8b98a0f98,
    12-17/18, 2 of 20 gates; the same drive passed on the other 18) is started once more from a fresh relay and
    Chromium, and noted: it fails before any input reaches the remote page, so the second drive starts as clean
    as the first. A second ViewerNotReady, or any other failure, is the answer."""
    try:
        _drive_once(origin, upstream, granted, override)
    except ViewerNotReady as e:
        if note:
            note(f"clipboard drive (granted={granted}): {e}; started once more from a fresh relay and Chromium")
        _drive_once(origin, upstream, granted, override)


def _drive_once(origin, upstream, granted, override):
    relay = subprocess.Popen([_bun(), str(pathlib.Path(__file__).with_name('browser_clipboard_relay.ts'))],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    try:
        relay.stdin.write(json.dumps({"upstream": upstream, "viewerOrigin": origin, "grant": override}))
        relay.stdin.close()
        if not select.select([relay.stdout], [], [], 10)[0]:
            raise Fail("the loopback clipboard fixture relay did not start")
        port = relay.stdout.readline().strip()
        if not port.isdecimal():
            raise Fail("the loopback clipboard fixture relay gave no port")
        _drive_clipboard(origin, f"{origin}/live#ws://127.0.0.1:{port}/?t=lv1.test.fixture", granted)
    finally:
        relay.terminate()
        try:
            relay.wait(timeout=10)
        except subprocess.TimeoutExpired:  # a relay that ignores the terminate must not outlive the drive
            relay.kill()
            relay.wait()
        relay.stdout.close()


def _drive_clipboard(origin, live_url, granted):
    with tempfile.TemporaryDirectory(prefix="giga-clipboard-chrome-", ignore_cleanup_errors=True) as profile:
        proc = subprocess.Popen([_chrome(), "--headless=new", "--no-sandbox", "--disable-background-networking",
                                 "--no-first-run", "--remote-debugging-port=0", f"--user-data-dir={profile}",
                                 "about:blank"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        chrome = None
        try:
            port_file = pathlib.Path(profile, "DevToolsActivePort")
            deadline = time.monotonic() + 15
            while not port_file.exists():
                if proc.poll() is not None or time.monotonic() >= deadline:
                    raise Fail("isolated Chromium did not start")
                time.sleep(0.1)
            port = int(port_file.read_text().splitlines()[0])
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version", timeout=5) as r:
                chrome = _Cdp(json.load(r)["webSocketDebuggerUrl"])
            target = next(x["targetId"] for x in chrome.call("Target.getTargets")["targetInfos"] if x["type"] == "page")
            sid = (chrome.call("Target.attachToTarget", {"targetId": target, "flatten": True}) or {}).get("sessionId")
            if not sid:
                raise Fail("could not attach to isolated Chromium")

            def js(expression, wait=True):
                r = chrome.call("Runtime.evaluate", {"expression": expression, "returnByValue": True, "awaitPromise": wait}, session=sid) or {}
                return (r.get("result") or {}).get("value")

            def until(expression, message, error=Fail):
                end = time.monotonic() + 25
                while time.monotonic() < end:
                    if js(expression) is True:
                        return
                    time.sleep(0.1)
                raise error(message)

            def key(key, code, number, modifiers=0):
                for kind in ("rawKeyDown", "keyUp"):
                    chrome.call("Input.dispatchKeyEvent", {"type": kind, "key": key, "code": code,
                                                           "windowsVirtualKeyCode": number, "modifiers": modifiers}, session=sid)

            # Seed in the local viewer origin and then revoke API clipboard permission. The fixture's only
            # later access must be from a native paste gesture on the focused canvas, not from readText().
            chrome.call("Page.navigate", {"url": f"{origin}/live"}, session=sid)
            until(f"location.origin === {json.dumps(origin)} && document.readyState === 'complete'", "local viewer did not load")
            permission = {"origin": origin, "permission": {"name": "clipboard-write", "allowWithoutSanitization": True}}
            if chrome.call("Browser.setPermission", {**permission, "setting": "granted"}, error=True) != {}:
                raise Fail("could not grant clipboard write in isolated Chromium")
            chrome.call("Page.bringToFront", session=sid)
            if js("navigator.clipboard.writeText('fixture').then(() => true, () => false)") is not True:
                raise Fail("could not seed the isolated local clipboard")
            chrome.call("Browser.setPermission", {**permission, "setting": "denied"})
            chrome.call("Page.navigate", {"url": live_url}, session=sid)
            until("document.querySelector('.lv-take')?.disabled === false", "live viewer never became ready", ViewerNotReady)
            js("window.pasteCount = 0; document.addEventListener('paste', e => { if(e.isTrusted) window.pasteCount++; }); true")
            js("document.querySelector('.lv-take').click(); true")
            until("Boolean(document.querySelector('.lv-canvas:focus, [aria-label=\"drive the page\"]:focus'))" if granted else
                  "Boolean(document.querySelector('.lv-take[aria-pressed=true]'))", "Take control did not activate live input")
            # The old viewer needs a press on its surface to gain keyboard focus. The enabled viewer focuses it.
            if not granted:
                js("document.querySelector('.lv-canvas').focus(); true")
            key("v", "KeyV", 86, 2)
            key("Tab", "Tab", 9)
            key("v", "KeyV", 86, 2)
            if granted:
                until("window.pasteCount === 2", "the viewer did not deliver two trusted paste events")
            elif js("window.pasteCount") != 0:
                raise Fail("unguarded viewer did not retain its previous keyboard behavior")
            key("Escape", "Escape", 27)
            until("document.querySelector('.lv-take')?.getAttribute('aria-pressed') === 'false'", "Escape did not release control")
            key("v", "KeyV", 86, 2)  # Remote readback must still show one insert per field.
        finally:
            if chrome:
                chrome.call("Browser.close", timeout=2)
                chrome.close()
            if proc.poll() is None:
                proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
