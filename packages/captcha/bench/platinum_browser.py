"""A real Platinum browser for the bench: create, hand back its CDP URL, always delete.
Reads the API key from PLATINUM_API_KEY; the key never goes on a command line."""
from __future__ import annotations

import json
import os
import urllib.request

API = os.environ.get("PLATINUM_API", "https://api.platinum.dev")


def _call(method: str, path: str, body: dict | None = None) -> dict:
    req = urllib.request.Request(
        API + path, method=method, data=json.dumps(body).encode() if body is not None else None,
        headers={"authorization": "Bearer " + os.environ["PLATINUM_API_KEY"], "content-type": "application/json",
                 "user-agent": "platinum-captcha-bench/0.1"})
    with urllib.request.urlopen(req, timeout=120) as r:
        raw = r.read()
        return json.loads(raw) if raw else {}


class PlatinumBrowser:
    def __init__(self, name: str):
        self.name, self.id = name, None
        self.mode = "platinum"

    def start(self) -> str:
        out = _call("POST", "/v1/browsers", {"name": self.name, "idle_timeout_minutes": 10})
        self.id = out["id"]
        return out.get("cdp_url") or _call("POST", f"/v1/browsers/{self.id}/cdp-url", {})["cdp_url"]

    def pid(self) -> int:
        return -1  # remote: no local process tree to sample

    def stop(self) -> None:
        if self.id:
            _call("DELETE", f"/v1/browsers/{self.id}")
            self.id = None
