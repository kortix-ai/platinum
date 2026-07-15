"""Python SDK E2E against a LIVE control plane + data plane.

Opt-in: set PT_E2E=1 (plus PT_API_URL / PT_TOKEN) or the test skips — a bare
``pytest`` run must pass offline (unit coverage lives in tests/test_unit.py).

    PT_E2E=1 PT_API_URL=http://localhost:3002 PT_TOKEN=pt_live_… pytest test_e2e.py -s

PT_TEMPLATE must exist on the target (default pt-base; prod templates may
enforce higher cpu/ram minimums — set PT_TEMPLATE / PT_RAM_MB accordingly).
"""
import os
import sys
import time
import urllib.request

import pytest

sys.path.insert(0, os.path.dirname(__file__))
from platinum import Platinum  # noqa: E402

pytestmark = pytest.mark.skipif(not os.environ.get("PT_E2E"),
                                reason="live e2e — set PT_E2E=1 to run")


def test_lifecycle_e2e():
    dn = Platinum()
    assert dn.health.check()["status"] == "ok"

    sbx = dn.sandboxes.create(template=os.environ.get("PT_TEMPLATE", "pt-base"),
                              ram_mb=int(os.environ.get("PT_RAM_MB", "768")),
                              name=f"sdk-py-e2e-{os.getpid()}")
    print("created:", sbx.id)
    try:
        state = sbx.wait_running(timeout=30)
        print("running on host", state["hostId"], "ip", state["internalIp"])

        r = sbx.exec(["uname", "-a"]).check()
        assert "Linux" in r.stdout, r

        r = sbx.sh("echo aec-py-marker; cat /etc/os-release | head -1").check()
        assert "aec-py-marker" in r.stdout

        port = int(os.environ.get("PT_PORT", "8023"))
        # python3 when available; an nc loop on minimal templates without it.
        marker = "HTTP/1.1 200 OK\\r\\nContent-Length: 11\\r\\n\\r\\nvia-python\\n"
        sbx.sh(
            f"if command -v python3 >/dev/null; then mkdir -p /srv/sdkt && echo via-python > /srv/sdkt/index.html "
            f"&& cd /srv/sdkt && (setsid python3 -m http.server {port} >/tmp/srv.log 2>&1 &); "
            f"else (setsid sh -c 'while true; do printf \"{marker}\" | nc -l -p {port}; done' >/tmp/srv.log 2>&1 &); fi; sleep 1.5"
        ).check()
        exp = sbx.expose(port)
        print("URL:", exp["url"])

        # Edge + guest server can need a beat — retry the fetch a few times.
        body = ""
        for attempt in range(5):
            try:
                body = urllib.request.urlopen(exp["url"], timeout=10).read().decode()
                if "via-python" in body:
                    break
            except Exception:
                pass
            time.sleep(1.0)
        assert "via-python" in body, body
    finally:
        # Never leak the sandbox, whatever failed above.
        try:
            sbx.delete()
        except Exception:
            pass
    print("PASS")
