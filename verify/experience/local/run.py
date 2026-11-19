#!/usr/bin/env python3
"""`ptxp local` behaves like running locally, live (2026-11-04).

Creates a throwaway machine `e2e-local-<id>` on its own home volume, links it
to this computer through a ptxp with a temporary HOME (the link daemon runs
from that HOME; it never reads or writes this computer's real ptxp config),
and from the machine proves, against this computer:

  stdin      `printf … | ptxp local exec -- cat` is byte exact, binary too, both ways
  stream     output arrives as it is written (a line a second, not all at the end)
  apart      stdout and stderr stay apart; the exit code is the command's
  signals    SIGINT and SIGTERM to the caller reach the command (its trap runs)
  killed     a caller killed with SIGKILL hangs up the command here
  tty        `-t` gives the command a terminal here
  path       a tool set up only in `.zshrc` is found, the rc file's noise is not printed
  port       `ptxp local port N` puts this computer's localhost:N on the machine
  long       a command over 14 minutes runs to the end (with --long)
  offline    the link stopped mid-command: the caller fails in one line with the fix, never hangs

The operator's key is read in-process from ~/.config/platinum/credentials
(--profile) and reaches the child only through its environment; nothing
secret is printed or put in argv. The machine, its home volume and the link
are removed at the end, also on failure (--keep keeps them).

    python3 -I verify/experience/local/run.py --bin ptxp/target/debug/ptxp \\
        --linux-bin-dir ptxp/dist --api https://api.platinum.dev --profile default --allow-prod [--long]
"""
import argparse
import http.server
import json
import os
import secrets
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

EVIDENCE = {}


def token(profile):
    path = os.path.expanduser("~/.config/platinum/credentials")
    for line in open(path):
        k, _, v = line.partition("=")
        if k.strip() == profile:
            return v.strip()
    raise SystemExit(f"no credentials profile {profile!r}")


def check(name, ok, **facts):
    EVIDENCE[name] = {"ok": bool(ok), **facts}
    print(("PASS " if ok else "FAIL ") + name + " " + json.dumps(facts)[:600], flush=True)
    return bool(ok)


class Lane:
    def __init__(self, api, key, binary, home_volume, linux_dir):
        self.api, self.key, self.bin, self.home_volume, self.linux_dir = api.rstrip("/"), key, os.path.abspath(binary), home_volume, linux_dir
        self.home = os.path.realpath(tempfile.mkdtemp(prefix="ptxp-local-e2e-"))
        os.makedirs(os.path.join(self.home, ".config"), exist_ok=True)
        self.extra = {}

    def env(self):
        e = {k: v for k, v in os.environ.items() if k in ("PATH", "LANG", "TMPDIR", "USER", "SHELL", "LOGNAME")}
        e.update({"HOME": self.home, "XDG_CONFIG_HOME": os.path.join(self.home, ".config"), "PLATINUM_API_KEY": self.key,
                  "TERM": "xterm-256color", "NO_COLOR": "1",
                  "PT_HOME_VOLUME": self.home_volume, "PTXP_WORK_SHARE": "0"})
        if self.linux_dir:
            e["PTXP_LINUX_BIN_DIR"] = os.path.abspath(self.linux_dir)
        e.update(self.extra)
        return e

    def http(self, method, path, body=None, timeout=60):
        data = json.dumps(body).encode() if body is not None else None
        h = {"authorization": f"Bearer {self.key}", "content-type": "application/json", "user-agent": "ptxp-local-e2e/1"}
        req = urllib.request.Request(self.api + path, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                t = r.read()
                return r.status, (json.loads(t) if t[:1] in (b"{", b"[") else t.decode(errors="replace"))
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode(errors="replace")[:400]
        except (urllib.error.URLError, OSError, TimeoutError) as e:
            return 0, str(e)

    def ptxp(self, *args, timeout=900):
        t0 = time.time()
        p = subprocess.run([self.bin, "--api-url", self.api, "--plain", *args], env=self.env(), capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL)
        return p.returncode, p.stdout, p.stderr, round(time.time() - t0, 1)


def on_box(lane, name, script, timeout=300):
    """`script` on the machine (as dev, sh): (code, stdout, stderr, seconds)."""
    return lane.ptxp("exec", "--box", name, "--", script, timeout=timeout)


def serve_here(body):
    """An HTTP server on this computer's localhost only: (port, server)."""
    d = tempfile.mkdtemp(prefix="ptxp-local-e2e-www-")
    with open(os.path.join(d, "probe.txt"), "w") as f:
        f.write(body)

    class H(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **k):
            super().__init__(*a, directory=d, **k)

        def log_message(self, *a):
            pass

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv.server_address[1], srv


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", required=True)
    ap.add_argument("--linux-bin-dir", default="")
    ap.add_argument("--api", default="https://api-dev.platinum.dev")
    ap.add_argument("--profile", default="dev")
    ap.add_argument("--long", action="store_true", help="also run a 15-minute command (past the old 14-minute cap)")
    ap.add_argument("--keep", action="store_true")
    ap.add_argument("--out", default="")
    ap.add_argument("--allow-prod", action="store_true", help="the founder approved it: only the throwaway e2e-local box, its own home volume")
    a = ap.parse_args()
    if "api.platinum.dev" == a.api.split("//")[-1].rstrip("/") and not a.allow_prod:
        raise SystemExit("production needs --allow-prod")
    tag = secrets.token_hex(3)
    name = f"e2e-local-{tag}"
    lane = Lane(a.api, token(a.profile), a.bin, f"home-e2e-local-{tag}", a.linux_bin_dir)
    # The computer's interactive shell: a tool only .zshrc/.bashrc puts on PATH, and noise.
    tools = os.path.join(lane.home, "e2e-tools")
    os.makedirs(tools)
    with open(os.path.join(tools, "e2etool"), "w") as f:
        f.write("#!/bin/sh\necho e2e-tool-ok\n")
    os.chmod(os.path.join(tools, "e2etool"), 0o755)
    for rc in (".zshrc", ".bashrc"):
        with open(os.path.join(lane.home, rc), "w") as f:
            f.write('echo rc-noise-should-not-print\nexport PATH="$HOME/e2e-tools:$PATH"\n')
    ok = True
    tried = False
    srv = None
    try:
        tried = True
        code, out, err, took = lane.ptxp("up", name, "--fresh", "--cpu", "2", "--ram", "4g", timeout=1200)
        if not check("create", code == 0, machine=name, took_s=took, tail=(out + err)[-300:]):
            return 1
        code, out, err, _ = lane.ptxp("link", name, timeout=120)
        check("link_started", code == 0, said=(out + err).strip()[-200:])
        up = False
        for _ in range(60):
            code, out, err, _ = on_box(lane, name, "ptxp local status", timeout=60)
            if out.startswith("connected"):
                up = True
                break
            time.sleep(3)
        if not check("linked", up, status=(out + err).strip()[-200:]):
            return 1
        code, out, err, _ = on_box(lane, name, "ptxp --version")
        check("box_build", code == 0, version=out.strip())

        if a.long:
            # Started first, read last: past the old 14-minute cap.
            on_box(lane, name, "nohup sh -c 'ptxp local exec -- \"sleep 900; echo survived-15-min\"; echo code=$?' > /tmp/e2e-long 2>&1 < /dev/null &")
            long_t0 = time.time()

        code, out, err, took = on_box(lane, name, "printf 'x\\nsecond line\\n' | ptxp local exec -- cat")
        ok &= check("stdin", code == 0 and out == "x\nsecond line\n", out=out, err=err[-200:], took_s=took)

        script = (
            "set -e; head -c 3000000 /dev/urandom > /tmp/e2e.bin; a=$(sha256sum < /tmp/e2e.bin | cut -d' ' -f1); "
            "ptxp local exec -- 'cat > ~/e2e.bin' < /tmp/e2e.bin; "
            "m=$(ptxp local exec -- 'shasum -a 256 < ~/e2e.bin' | cut -d' ' -f1); "
            "b=$(ptxp local exec -- 'cat ~/e2e.bin' | sha256sum | cut -d' ' -f1); echo \"$a $m $b\""
        )
        code, out, err, took = on_box(lane, name, script)
        shas = out.split()
        ok &= check("binary_both_ways", code == 0 and len(shas) == 3 and len(set(shas)) == 1, shas=shas, took_s=took, err=err[-200:])

        code, out, err, _ = on_box(lane, name, "ptxp local exec -- 'for i in 1 2 3 4; do echo $i; sleep 1; done' | while IFS= read -r l; do echo \"$(date +%s.%N) $l\"; done")
        ts = [float(l.split()[0]) for l in out.splitlines() if l.strip()]
        gaps = [round(b - x, 2) for x, b in zip(ts, ts[1:])]
        ok &= check("stream_live", code == 0 and len(ts) == 4 and all(0.6 < g < 1.6 for g in gaps), gaps_s=gaps)

        code, out, err, _ = on_box(lane, name, "ptxp local exec -- 'echo to-out; echo to-err >&2; exit 7' >/tmp/o 2>/tmp/e; echo code=$?; cat /tmp/o; echo ---; cat /tmp/e")
        ok &= check("apart_and_code", out.split() == ["code=7", "to-out", "---", "to-err"], out=out)

        for sig, want in (("INT", "got-INT code=3"), ("TERM", "got-TERM code=3")):
            script = (
                f"ptxp local exec -- 'trap \"echo got-{sig}; exit 3\" {sig}; echo ready; while :; do sleep 0.2; done' > /tmp/s 2>&1 & p=$!; "
                "for i in $(seq 50); do grep -q ready /tmp/s && break; sleep 0.2; done; "
                f"kill -{sig} $p; wait $p; c=$?; echo \"$(grep got /tmp/s) code=$c\""
            )
            code, out, err, took = on_box(lane, name, script)
            ok &= check(f"signal_{sig.lower()}", out.strip() == want, out=out.strip(), took_s=took)

        pidf = os.path.join(lane.home, "e2e.pid")
        script = (
            "ptxp local exec -- 'echo $$ > ~/e2e.pid; echo ready; exec sleep 300' > /tmp/k 2>&1 & p=$!; "
            "for i in $(seq 50); do grep -q ready /tmp/k && break; sleep 0.2; done; kill -KILL $p; echo killed"
        )
        on_box(lane, name, script)
        dead = False
        pid = int(open(pidf).read().strip()) if os.path.exists(pidf) else 0
        for _ in range(100):
            try:
                os.kill(pid, 0)
            except OSError:
                dead = True
                break
            time.sleep(0.1)
        ok &= check("killed_caller_stops_it", pid > 0 and dead, pid=pid)

        code, out, err, _ = on_box(lane, name, "script -qec \"ptxp local exec -t -- 'tty; test -t 0 && echo is-a-tty'\" /dev/null")
        ok &= check("tty", "is-a-tty" in out and "/dev/" in out, out=out.strip()[-200:])

        code, out, err, _ = on_box(lane, name, "ptxp local exec -- 'command -v e2etool; e2etool'")
        ok &= check("rc_path", code == 0 and "e2e-tool-ok" in out and "rc-noise" not in out + err, out=out.strip(), err=err.strip()[-200:])

        probe = "probe-" + secrets.token_hex(6)
        port, srv = serve_here(probe)
        code, out, err, _ = on_box(lane, name, f"ptxp local port {port}")
        box_at = out.strip().splitlines()[0] if out.strip() else ""  # `ptxp exec` carries the note on stderr too
        code2, out2, err2, _ = on_box(lane, name, f"curl -s --max-time 10 http://{box_at}/probe.txt")
        ok &= check("mac_localhost_port", code == 0 and out2.strip() == probe, at=box_at, said=err.strip()[-200:], got=out2.strip()[:80])
        code, out, err, _ = on_box(lane, name, "ptxp local port")
        check("port_listed", str(port) in out, out=out.strip())
        on_box(lane, name, f"ptxp local port {port} --stop")
        dead_port = free_port()
        code, out, err, _ = on_box(lane, name, f"ptxp local port {dead_port} && curl -s --max-time 10 http://$(ptxp local port {dead_port} 2>/dev/null)/; echo curl=$?")
        ok &= check("nothing_listening_fails_fast", "curl=" in out and "curl=0" not in out, out=out.strip()[-200:])

        if a.long:
            left = 900 + 60 - (time.time() - long_t0)
            if left > 0:
                print(f"waiting {int(left)} s for the 15-minute command", flush=True)
                time.sleep(left)
            got = ""
            for _ in range(40):
                code, got, err, _ = on_box(lane, name, "cat /tmp/e2e-long")
                if "code=" in got:
                    break
                time.sleep(15)
            ok &= check("long_15_min", "survived-15-min" in got and "code=0" in got, out=got.strip())

        # Offline without a word (asleep, its network gone): the link's process
        # killed outright (no goodbye). The caller waits for it, then one line.
        on_box(lane, name, "nohup sh -c 't0=$(date +%s); ptxp local exec -- \"sleep 100\"; c=$?; echo code=$c took=$(( $(date +%s) - t0 ))' > /tmp/e2e-quiet 2>&1 < /dev/null &")
        time.sleep(4)
        pidfile = os.path.join(lane.home, ".config", "platinum", f"link-{name}.pid")
        try:
            os.kill(int(open(pidfile).read().split()[0]), signal.SIGKILL)
            killed = True
        except (OSError, ValueError):
            killed = False
        got = ""
        for _ in range(30):
            code, got, err, _ = on_box(lane, name, "cat /tmp/e2e-quiet")
            if "code=" in got:
                break
            time.sleep(5)
        took = next((int(w.split("=")[1]) for w in got.split() if w.startswith("took=")), 999)
        ok &= check("silent_computer_fails_in_one_line", killed and "code=255" in got and took <= 80 and "stopped answering" in got and "ptxp local status" in got, took_s=took, out=got.strip()[-400:])
        # Linked again for the next case.
        lane.ptxp("link", name, timeout=120)
        for _ in range(40):
            code, out, err, _ = on_box(lane, name, "ptxp local status", timeout=60)
            if out.startswith("connected"):
                break
            time.sleep(3)

        # Offline: the link stops under a running command. The caller says so and ends.
        on_box(lane, name, "nohup sh -c 't0=$(date +%s); ptxp local exec -- \"sleep 600\"; c=$?; echo code=$c took=$(( $(date +%s) - t0 ))' > /tmp/e2e-off 2>&1 < /dev/null &")
        time.sleep(4)
        code, out, err, _ = lane.ptxp("link", name, "--stop", timeout=60)
        got = ""
        for _ in range(30):
            code, got, err, _ = on_box(lane, name, "cat /tmp/e2e-off")
            if "code=" in got:
                break
            time.sleep(5)
        took = next((int(w.split("=")[1]) for w in got.split() if w.startswith("took=")), 999)
        ok &= check("offline_fails_fast", "code=255" in got and took <= 10 and "link on your computer stopped" in got, out=got.strip()[-400:])

        return 0 if ok else 1
    finally:
        if srv:
            srv.shutdown()
        if tried and not a.keep:
            lane.ptxp("link", name, "--stop", timeout=60)
            code, out, err, _ = lane.ptxp("rm", name, "--yes", timeout=300)
            check("cleanup", code == 0, said=(out + err).strip()[-160:])
            st = 0
            for _ in range(30):
                st, v = lane.http("DELETE", f"/v1/volumes/{lane.home_volume}")
                if st in (200, 202, 204, 404):
                    break
                time.sleep(10)
            check("cleanup_home_volume", st in (200, 202, 204, 404), status=st)
        if a.out:
            with open(a.out, "w") as f:
                json.dump(EVIDENCE, f, indent=2)


if __name__ == "__main__":
    signal.signal(signal.SIGINT, signal.default_int_handler)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    sys.exit(main())
