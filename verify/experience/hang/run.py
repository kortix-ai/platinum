#!/usr/bin/env python3
"""A box that does not answer, live (2026-11-04, main2): never trapped, restart, heal.

Creates a throwaway machine `e2e-hang-<id>`, hangs its guest on purpose
(SIGSTOP of the in-VM agent: every exec, terminal and freeze stops being
answered while Cloud Hypervisor and the host stay healthy), and proves:

  mid      an attached window over the box: keys get no answer, the window
           says "not answering", Ctrl-C twice leaves within 2 s
  hook     a new window the shell hook opens falls back to the local shell
           within 10 s with "not answering · ptxp restart"
  exec     `ptxp exec` fails fast with the same
  status   `ptxp status` says it is not answering, with the next step
  restart  `ptxp restart` brings it back; a file synced before the hang is kept
  heal     hung again, the platform restarts it by itself (reason heal) and
           `ptxp status` says "healed at"

The ptxp under test (--bin) runs with a temporary HOME and config: it never
reads or writes this computer's real ptxp config. The operator's key is read
in-process from ~/.config/platinum/credentials (--profile) and reaches the
child only through its environment; nothing secret is printed or put in argv.
The machine is deleted at the end, also on failure (--keep keeps it).

    python3 -I verify/experience/hang/run.py --bin ptxp/target/debug/ptxp \\
        --api https://api-dev.platinum.dev --profile dev [--skip-heal] [--keep]
"""
import argparse
import json
import os
import pty
import secrets
import select
import signal
import subprocess
import sys
import tempfile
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


class Lane:
    def __init__(self, api, key, binary, home_volume):
        self.api, self.key, self.bin, self.home_volume = api.rstrip("/"), key, os.path.abspath(binary), home_volume
        self.home = tempfile.mkdtemp(prefix="ptxp-hang-e2e-")
        os.makedirs(os.path.join(self.home, ".config"), exist_ok=True)

    def env(self):
        e = {k: v for k, v in os.environ.items() if k in ("PATH", "LANG", "TMPDIR", "USER", "SHELL")}
        e.update({"HOME": self.home, "XDG_CONFIG_HOME": os.path.join(self.home, ".config"), "PLATINUM_API_KEY": self.key,
                  "PT_LINK": "0", "TERM": "xterm-256color", "NO_COLOR": "1",
                  # Its own home volume and its own /work: never the user's (a kill of
                  # this VM must not touch them).
                  "PT_HOME_VOLUME": self.home_volume, "PTXP_WORK_SHARE": "0"})
        # The box's own ptxp (its terminal holder): the installed release's linux build.
        d = os.environ.get("PTXP_LINUX_BIN_DIR") or os.path.expanduser("~/.local/share/ptxp")
        if os.path.isdir(d):
            e["PTXP_LINUX_BIN_DIR"] = d
        return e

    def http(self, method, path, body=None, timeout=60):
        data = json.dumps(body).encode() if body is not None else None
        h = {"authorization": f"Bearer {self.key}", "content-type": "application/json", "user-agent": "ptxp-hang-e2e/1"}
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
        return p.returncode, p.stdout + p.stderr, round(time.time() - t0, 1)

    def pty(self, *args):
        pid, fd = pty.fork()
        if pid == 0:
            os.execve(self.bin, [self.bin, "--api-url", self.api, *args], self.env())
        return Pty(pid, fd)


class Pty:
    def __init__(self, pid, fd):
        self.pid, self.fd, self.out, self.code = pid, fd, b"", None

    def pump(self, secs):
        end = time.time() + secs
        while time.time() < end and self.code is None:
            r, _, _ = select.select([self.fd], [], [], 0.1)
            if r:
                try:
                    b = os.read(self.fd, 65536)
                except OSError:
                    b = b""
                if b:
                    self.out += b
            w, st = os.waitpid(self.pid, os.WNOHANG)
            if w:
                self.code = os.waitstatus_to_exitcode(st)

    def until(self, needle, secs):
        end = time.time() + secs
        while time.time() < end:
            if needle.encode() in self.out:
                return True
            if self.code is not None:
                return needle.encode() in self.out
            self.pump(0.2)
        return False

    def send(self, b):
        try:
            os.write(self.fd, b)
        except OSError:
            # The window already ended: its exit and output say why.
            self.pump(0.2)

    def wait_exit(self, secs):
        end = time.time() + secs
        while self.code is None and time.time() < end:
            self.pump(0.1)
        return self.code

    def kill(self):
        if self.code is None:
            try:
                os.kill(self.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            self.wait_exit(2)

    def text(self):
        return self.out.decode(errors="replace")


def check(name, ok, **facts):
    EVIDENCE[name] = {"ok": bool(ok), **facts}
    print(f"{'PASS' if ok else 'FAIL'} {name} {json.dumps(facts)[:400]}", flush=True)
    return ok


def root_exec(lane, sid, script, timeout_ms=30000):
    st, v = lane.http("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": ["sh", "-c", script], "timeout_ms": timeout_ms}, timeout=timeout_ms / 1000 + 10)
    r = v.get("result", v) if isinstance(v, dict) else {}
    return st, r.get("exit_code", -1), r.get("stdout", "")


def hang(lane, sid):
    # The agent stops under this very exec (a delayed child was cleaned up with
    # the exec and never ran), so its answer never comes: a short wait, then
    # proof that the next exec is not answered either.
    root_exec(lane, sid, "pkill -STOP -x invm-agent", timeout_ms=3000)
    st, code, _ = root_exec(lane, sid, "true", timeout_ms=3000)
    hung = not (st == 200 and code == 0)
    check("hung", hung, probe_status=st)
    return hung


def get(lane, sid):
    st, v = lane.http("GET", f"/v1/sandboxes/{sid}")
    return v if st == 200 and isinstance(v, dict) else {}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", required=True)
    ap.add_argument("--api", default="https://api-dev.platinum.dev")
    ap.add_argument("--profile", default="dev")
    ap.add_argument("--skip-heal", action="store_true")
    ap.add_argument("--keep", action="store_true")
    ap.add_argument("--out", default="")
    ap.add_argument("--allow-prod", action="store_true", help="the founder approved it: only the throwaway e2e-hang box, its own home volume")
    a = ap.parse_args()
    if "api.platinum.dev" == a.api.split("//")[-1].rstrip("/") and not a.allow_prod:
        raise SystemExit("production needs --allow-prod: this test hangs a machine on purpose")
    tag = secrets.token_hex(3)
    name = f"e2e-hang-{tag}"
    lane = Lane(a.api, token(a.profile), a.bin, f"home-e2e-hang-{tag}")
    sid = None
    ok = True
    tried = False
    try:
        tried = True
        code, out, took = lane.ptxp("up", name, "--fresh", "--cpu", "2", "--ram", "4g", timeout=1200)
        if not check("create", code == 0, machine=name, took_s=took, tail=out[-300:]):
            return 1
        code, out, _ = lane.ptxp("-o", "json", "status", "-v", timeout=60)
        try:
            j = json.loads(out[out.index("{"):] if "{" in out else out)
            rows = j.get("boxes", j.get("machines", [])) if isinstance(j, dict) else j
        except ValueError:
            rows = []
        sid = next((r.get("id") for r in rows if r.get("name") == name), None)
        if not check("found", bool(sid), sid=sid):
            return 1
        st, c, o = root_exec(lane, sid, "echo kept-$(date +%s) > /work/e2e-synced && sync && cat /work/e2e-synced")
        marker = o.strip()
        check("marker", c == 0 and marker.startswith("kept-"), marker=marker)

        # mid: an attached window, then the box hangs under it.
        w = lane.pty("attach", "--box", name)
        w.send(b"echo READY_e2e\r")
        attached = w.until("READY_e2e", 60)
        check("attach", attached)
        hang(lane, sid)
        w.send(b"ls\r")
        t0 = time.time()
        said = w.until("not answering", 30)
        noted = round(time.time() - t0, 1)
        w.send(b"\x03")
        w.pump(0.3)
        t1 = time.time()
        w.send(b"\x03")
        code_mid = w.wait_exit(3)
        out_s = round(time.time() - t1, 2)
        import re as _re
        plain = _re.sub(r"\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07", "", w.text())
        ok &= check("mid_session", said and code_mid is not None and out_s < 2, noted_after_s=noted, left_after_s=out_s, exit=code_mid,
                    title_popped="\x1b[23;0t" in w.text(), said_lines=[l.strip() for l in plain.splitlines() if "answer" in l or "ptxp" in l][-4:])
        w.kill()

        # hook: a new window over the hung box, in a folder the hook covers.
        folder = os.path.join(lane.home, "proj")
        os.makedirs(folder, exist_ok=True)
        lane.ptxp("hook", "add", folder, timeout=30)
        h = lane.pty("attach", "--from-hook", "--box", name, "--cwd", folder)
        t0 = time.time()
        code_h = h.wait_exit(15)
        took = round(time.time() - t0, 1)
        ok &= check("hook_fallback", code_h == 1 and took <= 10 and "not answering" in h.text() and "ptxp restart" in h.text(), took_s=took, exit=code_h, said=h.text().strip()[-200:])
        h.kill()

        code, out, took = lane.ptxp("exec", "--box", name, "--", "true", timeout=120)
        ok &= check("exec_fails_fast", code != 0 and took < 20 and "not answering" in out, took_s=took, said=out.strip()[-200:])

        # status, once the host's probe saw it (~1 min).
        t0 = time.time()
        while time.time() - t0 < 240 and get(lane, sid).get("agent_ready") is not False:
            time.sleep(10)
        code, out, took = lane.ptxp("status", timeout=60)
        line = next((l for l in out.splitlines() if "not answering" in l), "")
        ok &= check("status_says", bool(line) and "restart" in line and "do not stop" not in out, line=line.strip(), seen_after_s=round(time.time() - t0))

        code, out, took = lane.ptxp("restart", "--box", name, timeout=1200)
        ok &= check("restart", code == 0 and "running again" in out, took_s=took, said=out.strip()[-300:])
        st, c, o = root_exec(lane, sid, "cat /work/e2e-synced")
        ok &= check("data_kept", c == 0 and o.strip() == marker, marker=o.strip())
        rec = get(lane, sid).get("restart") or {}
        check("restart_record", rec.get("phase") == "done", record={k: rec.get(k) for k in ("reason", "phase", "data", "note", "requested_at", "finished_at")})

        if not a.skip_heal:
            hang(lane, sid)
            t0 = time.time()
            healed = {}
            while time.time() - t0 < 25 * 60:
                r = get(lane, sid).get("restart") or {}
                if r.get("reason") == "heal" and r.get("phase") in ("done", "failed"):
                    healed = r
                    break
                time.sleep(15)
            ok &= check("heal", healed.get("phase") == "done", after_s=round(time.time() - t0), record={k: healed.get(k) for k in ("phase", "data", "hung_since", "requested_at", "finished_at", "note", "error")})
            t0 = time.time()
            answered = False
            while time.time() - t0 < 180 and not answered:
                code, out, _ = lane.ptxp("exec", "--box", name, "--", "true", timeout=60)
                answered = code == 0
                time.sleep(0 if answered else 5)
            ok &= check("heal_answers", answered)
            code, out, _ = lane.ptxp("status", timeout=60)
            line = next((l for l in out.splitlines() if "healed at" in l), "")
            ok &= check("status_healed", bool(line), line=line.strip())
        return 0 if ok else 1
    finally:
        if tried and not a.keep:
            # Whether or not the create finished: never leave the machine behind.
            code, out, _ = lane.ptxp("rm", name, "--yes", timeout=300)
            check("cleanup", code == 0, said=out.strip()[-160:])
        if not a.keep:
            # Its home volume (made for this run only), once its mount is gone.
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
    # Cleanup (the finally) must run however the run is stopped: SIGINT is
    # ignored in a job a script put in the background, and SIGTERM is not an
    # exception by default.
    signal.signal(signal.SIGINT, signal.default_int_handler)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    sys.exit(main())
