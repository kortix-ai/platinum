"""Readiness reads: GET /v1/sandboxes/:id of a young sandbox while its runtime is slow to say "ready".

The in-VM agent answers every readiness ping by asking 127.0.0.1:8000/kortix/health with a 1.2 s client
(invm-agent probeRuntimeReady), and the control plane asks the guest on each read of a young sandbox whose
verdict is pending (sandboxes.ts freshenReadinessIfPending). Right after a resume Kortix's daemon accepts that
connection and answers nothing, so every such GET took ~1.22 s (prod 2026-11-10: 286 of 25,486 Kortix GETs
in 3 h, on 24 of 352 starts), exactly while the client polls to learn the box is ready.
"""
from __future__ import annotations

import statistics

import gutil as g
from core import Fail, Skip, check, clock

# Accepts /kortix/health and answers nothing for 5 s (longer than the agent's 1.2 s client) until
# /tmp/giga-ready exists; then answers ready at once. Threaded, so a stalled probe never queues the next.
_SERVER = r'''
import http.server, os, time
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/kortix/health":
            self.send_response(404); self.end_headers(); return
        if os.path.exists("/tmp/giga-ready"):
            body = b'{"status":"ok","runtimeReady":true}'
        else:
            time.sleep(5)
            body = b'{"status":"starting","runtimeReady":false}'
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a):
        pass
http.server.ThreadingHTTPServer(("127.0.0.1", 8000), H).serve_forever()
'''


@check("lifecycle.get_answers_while_runtime_slow", "lifecycle")
def get_answers_while_runtime_slow(ctx):
    """A young sandbox whose runtime health endpoint accepts and answers nothing: GET /v1/sandboxes/:id
    still answers well inside the agent's 1.2 s probe (median of 6 reads under 700 ms), and once the runtime
    answers ready a read reports runtime_ready true within 15 s. Before the bounded read every such GET took
    ~1.22 s (Kortix, prod 2026-11-10)."""
    sid, _ = ctx.create()
    if "NOPY" in ctx.exec(sid, "command -v python3 >/dev/null 2>&1 || echo NOPY", check_rc=False)[0]:
        raise Skip("the target template has no python3 to serve the stand-in runtime")
    # exec kills its process group on return: the stand-in runs under setsid (gutil.serve_http).
    ctx.exec(sid, "cat > /tmp/giga-health.py <<'PTEOF'\n" + _SERVER + "\nPTEOF\n"
                  "setsid python3 /tmp/giga-health.py </dev/null >/tmp/giga-health.log 2>&1 &\n" + g.sh_wait_port(8000))
    alive = ("python3 -c 'import socket,sys; s=socket.socket(); s.settimeout(0.5); "
             "sys.exit(s.connect_ex((\"127.0.0.1\",8000)))' && echo UP")
    if "UP" not in ctx.exec(sid, alive, check_rc=False)[0]:
        raise Fail("the stand-in runtime on 127.0.0.1:8000 did not outlive the exec that started it")
    lat = []
    for _ in range(6):
        t0 = clock()
        code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
        lat.append((clock() - t0) * 1000)
        if code != 200 or not isinstance(b, dict):
            raise Fail(f"GET /v1/sandboxes/{sid} -> {code}: {str(b)[:160]}")
        if b.get("runtime_ready") is True:
            raise Fail("runtime_ready read true while the stand-in runtime had not answered ready")
    med = statistics.median(lat)
    ctx.metric("get_ms_runtime_slow_p50", round(med))
    ctx.metric("get_ms_runtime_slow_max", round(max(lat)))
    if med > 700:
        raise Fail(f"GET of a young sandbox took {med:.0f} ms (median of 6, max {max(lat):.0f}) while its runtime "
                   "was slow to answer: the read waits on the guest's readiness probe")
    ctx.exec(sid, "touch /tmp/giga-ready")
    t0 = clock()

    def ready():
        code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
        return code == 200 and isinstance(b, dict) and b.get("runtime_ready") is True

    g.until(ready, 15, 0.5, "runtime_ready true after the runtime answered ready")
    ctx.metric("runtime_ready_seen_ms", round((clock() - t0) * 1000))
