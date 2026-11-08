"""How many Python SDK file calls surface an error while a sandbox's volume is
being pulled or its host agent restarts: the twin of sdk-retry-bench.ts. The
transport answers the file routes as the control plane does in those windows
(409 volume_busy or 503 unavailable, retryable, Retry-After: 2); calls start
at random times across a 10 s cycle that holds one window.

    python3 verify/sdk-retry-bench.py <dir holding the platinum package> [n=200] [window_s=3] [busy|restart]
"""
import json
import random
import sys
import time
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, sys.argv[1])
import httpx  # noqa: E402
import platinum  # noqa: E402

n = int(sys.argv[2]) if len(sys.argv) > 2 else 200
window = float(sys.argv[3]) if len(sys.argv) > 3 else 3.0
kind = sys.argv[4] if len(sys.argv) > 4 else "busy"
cycle = 10.0
t0 = time.monotonic() + 0.2


def handler(req: httpx.Request) -> httpx.Response:
    req.read()
    if 0 <= time.monotonic() - t0 < window:
        busy = kind == "busy"
        return httpx.Response(409 if busy else 503, headers={"retry-after": "2", "should-retry": "true"}, json={
            "error": "refused", "code": "volume_busy" if busy else "unavailable", "retryable": True, "retry_after": 2})
    return httpx.Response(200, json={"ok": True} if req.method == "PUT" else {"size": 5, "mode": 420})


pt = platinum.Platinum(token="t", api_url="http://bench", transport=httpx.MockTransport(handler))


def one(i: int) -> tuple:
    time.sleep(max(0.0, t0 - time.monotonic() + random.random() * cycle))
    start = time.monotonic()
    try:
        if i % 2:
            pt.request("PUT", "/v1/sandboxes/sbx_1/files", query={"path": "/data/f"}, content=b"hello")
        else:
            pt.request("GET", "/v1/sandboxes/sbx_1/files/stat", query={"path": "/data/f"})
        return True, time.monotonic() - start
    except platinum.PlatinumError:
        return False, time.monotonic() - start


with ThreadPoolExecutor(max_workers=n) as ex:
    res = list(ex.map(one, range(n)))
failed = sum(1 for ok, _ in res if not ok)
ms = sorted(int(s * 1000) for _, s in res)
print(json.dumps({"kind": kind, "n": n, "window_s": window, "cycle_s": cycle,
                  "error_share_pct": round(100 * failed / n, 1), "failed": failed,
                  "p50_ms": ms[n // 2], "max_ms": ms[-1]}))
