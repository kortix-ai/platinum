"""Python SDK E2E against a LIVE control plane + data plane.

Opt-in: set PT_E2E=1 (plus PT_API_URL / PT_TOKEN) or the test skips — a bare
``pytest`` run must pass offline (unit coverage lives in tests/test_unit.py).

    PT_E2E=1 PT_API_URL=http://localhost:3002 PT_TOKEN=pt_live_… pytest test_e2e.py -s

Template: PT_TEMPLATE pins one. Unset, the test resolves a usable template
from templates.list() (a ready pt-base if present, else the first ready one),
since template names differ per environment. cpu/ram are floored at the
resolved template's minimums; PT_CPU / PT_RAM_MB override.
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


def _resolve_template(dn):
    """The template to boot and the specs to ask for. A pinned PT_TEMPLATE is
    used as-is; otherwise pick a ready template that exists on the target."""
    name = os.environ.get("PT_TEMPLATE")
    min_cpu, min_ram_mb = 1, 768
    if not name:
        ready = [t for t in dn.templates.list() if t.get("state") == "ready"]
        pick = next((t for t in ready if t.get("name") == "pt-base"), ready[0] if ready else None)
        assert pick, "no ready template on the target; set PT_TEMPLATE"
        name = pick["name"]
        min_cpu = max(min_cpu, pick.get("defaultCpu") or 0)
        min_ram_mb = max(min_ram_mb, pick.get("defaultRamMb") or 0)
    return (name,
            int(os.environ.get("PT_CPU", min_cpu)),
            int(os.environ.get("PT_RAM_MB", min_ram_mb)))


def test_lifecycle_e2e():
    dn = Platinum()
    assert dn.health.check()["status"] == "ok"

    template, cpu, ram_mb = _resolve_template(dn)
    sbx = dn.sandboxes.create(template=template, cpu=cpu, ram_mb=ram_mb,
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
        # python3 on real distros; an nc loop on busybox pt-base (its busybox
        # has NO httpd applet).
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
