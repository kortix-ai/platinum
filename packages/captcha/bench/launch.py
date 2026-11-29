"""Start Chromium the way a Platinum browser does (flags parsed from apps/api/src/browsers/image.ts)
or with a hardened profile, and hand back its CDP URL. For local benchmarking only."""
from __future__ import annotations

import json
import os
import re
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
IMAGE_TS = REPO / "apps/api/src/browsers/image.ts"


def image_flags() -> list[str]:
    src = IMAGE_TS.read_text()
    start = src.index("'--headless=new'")
    block = src[start: src.index("]", start)]
    flags = []
    for m in re.finditer(r"'([^']*)'|`([^`]*)`", block):
        flags.append(m.group(1) if m.group(1) is not None else m.group(2))
    # Join the string concatenations of --disable-features (a flag followed by fragments).
    out = []
    for f in flags:
        if out and not f.startswith("--"):
            out[-1] += f
        else:
            out.append(f)
    return [f for f in out if not f.startswith(("--remote-debugging-port", "--user-data-dir"))]


def _free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


class Browser:
    """mode: 'ours' = image.ts flags, headless; 'hardened' = headful under Xvfb, no swiftshader
    pinning, no HeadlessChrome UA, screen == window."""

    def __init__(self, mode: str = "ours", chrome: str | None = None):
        self.mode = mode
        self.chrome = chrome or os.environ.get("PT_CHROME") or str(
            Path.home() / ".cache/ms-playwright/chromium-1255/chrome-linux64/chrome")
        self.profile = tempfile.mkdtemp(prefix="ptcap-")
        self.port = _free_port()
        self.procs: list[subprocess.Popen] = []

    def start(self) -> str:
        env = dict(os.environ)
        if self.mode == "ours":
            flags = image_flags()
        elif self.mode == "hardened":
            disp = f":{90 + self.port % 50}"
            self.procs.append(subprocess.Popen(
                ["Xvfb", disp, "-screen", "0", "1920x1080x24", "-dpi", "96", "-nolisten", "tcp"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
            time.sleep(0.8)
            env["DISPLAY"] = disp
            drop = ("--headless", "--ozone-platform", "--use-angle", "--use-gl", "--disable-gpu",
                    "--disable-software-rasterizer", "--hide-scrollbars", "--blink-settings")
            flags = [f for f in image_flags() if not f.startswith(drop)]
            flags += ["--ozone-platform=x11", "--window-position=0,0", "--start-maximized", "--lang=en-US"]
        else:
            raise ValueError(self.mode)
        cmd = [self.chrome, f"--remote-debugging-port={self.port}", f"--user-data-dir={self.profile}",
               *flags, "about:blank"]
        self.procs.append(subprocess.Popen(cmd, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
        end = time.time() + 20
        while time.time() < end:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/json/version", timeout=1) as r:
                    return json.load(r)["webSocketDebuggerUrl"]
            except Exception:
                time.sleep(0.2)
        raise RuntimeError("chromium did not open its CDP port")

    def pid(self) -> int:
        return self.procs[-1].pid

    def stop(self) -> None:
        for p in reversed(self.procs):
            p.terminate()
            try:
                p.wait(5)
            except Exception:
                p.kill()
        shutil.rmtree(self.profile, ignore_errors=True)
