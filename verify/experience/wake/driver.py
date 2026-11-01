#!/usr/bin/env python3
"""The wake e2e's computer: runs in a Linux container (root, NET_ADMIN) with
the ptxp under test on PATH and PLATINUM_API_KEY in its environment.

Opens N windows (`ptxp attach --box <box>`) in PTYs it reads like a terminal
(pyte renders the screen, a tracker follows the modes the output sets), runs
the box's TUI (tui.py) in each but the last (a plain shell), then for each
scenario cuts this computer off (iptables), optionally freezes every ptxp
process (SIGSTOP: a laptop asleep) and breaks DNS, moves the mouse and types
throughout, restores, and measures how long each window takes to answer
again. Prints one JSON line per scenario.

    driver.py <box> <windows> <scenario>[,<scenario>…]
    scenario: net:<s> | sleep:<s> | dns:<s> | stopbox (see run.py)
"""
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import subprocess
import sys
import termios
import threading
import time

import pyte

COLS, ROWS = 100, 30
MOVE = b"\x1b[<35;81;6M"
ANSI = re.compile(rb"\x1b\[[0-9;?<>=:]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[_P^X][^\x1b]*\x1b\\|\x1b[ -/]*[0-~]")
DEC = re.compile(rb"\x1b\[\?([0-9;]+)([hl])")


class Win:
    def __init__(self, box, i):
        self.i = i
        pid, fd = pty.fork()
        if pid == 0:
            os.environ["TERM"] = "xterm-256color"
            os.environ["PTXP_TRACE_ATTACH"] = "/root/wake/attach.trace"
            # Every other window on the platform's terminal only: both paths covered.
            if i % 2 == 1:
                os.environ["PT_LINK_TERM"] = "0"
            os.execvp("ptxp", ["ptxp", "attach", "--box", box])
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
        fl = fcntl.fcntl(fd, fcntl.F_GETFL)
        fcntl.fcntl(fd, fcntl.F_SETFL, fl | os.O_NONBLOCK)
        self.pid, self.fd = pid, fd
        self.chunks = []  # (t, bytes)
        self.screen = pyte.Screen(COLS, ROWS)
        self.stream = pyte.ByteStream(self.screen)
        self.modes = {}
        self.lock = threading.Lock()

    def feed(self, data):
        with self.lock:
            self.chunks.append((time.time(), data))
            self.stream.feed(data)
            for m in DEC.finditer(data):
                for n in m.group(1).split(b";"):
                    if n:
                        self.modes[int(n)] = m.group(2) == b"h"

    def out_since(self, t0, t1=None):
        with self.lock:
            return b"".join(d for t, d in self.chunks if t >= t0 and (t1 is None or t < t1))

    def text(self):
        with self.lock:
            return "\n".join(self.screen.display)

    def send(self, b):
        try:
            os.write(self.fd, b)
        except (BlockingIOError, OSError):
            pass

    def first_after(self, t0, pred):
        """The time of the first chunk after t0 after which pred(text so far) holds."""
        with self.lock:
            acc = b""
            for t, d in self.chunks:
                if t < t0:
                    continue
                acc += d
                if pred(acc):
                    return t
        return None


def reader(wins):
    by_fd = {w.fd: w for w in wins}
    while True:
        r, _, _ = select.select(list(by_fd), [], [], 0.2)
        for fd in r:
            try:
                d = os.read(fd, 65536)
            except OSError:
                d = b""
            if d:
                by_fd[fd].feed(d)


def wait(what, f, timeout=90):
    t0 = time.time()
    while time.time() - t0 < timeout:
        if f():
            return True
        time.sleep(0.05)
    raise SystemExit(json.dumps({"error": f"timed out waiting for {what}"}))


def sh(cmd):
    return subprocess.run(cmd, shell=True, capture_output=True, text=True)


def cut(dns_only=False):
    if dns_only:
        sh("cp /etc/resolv.conf /tmp/resolv.ok; echo 'nameserver 192.0.2.1' > /etc/resolv.conf")
        return
    # Both families: a computer with IPv6 kept its connections through a v4-only cut.
    sh("for t in iptables ip6tables; do $t -I OUTPUT ! -o lo -j DROP; $t -I INPUT ! -i lo -j DROP; done")


def mend(dns=False):
    if dns:
        sh("cp /tmp/resolv.ok /etc/resolv.conf")
        return
    sh("for t in iptables ip6tables; do $t -D OUTPUT ! -o lo -j DROP; $t -D INPUT ! -i lo -j DROP; done")


def ptxp_pids():
    out = sh("pgrep -x ptxp").stdout.split()
    return [int(p) for p in out]


def visible(b):
    """What a person would read: the bytes without escape sequences and line moves."""
    t = ANSI.sub(b"", b)
    return t.replace(b"\r", b"").replace(b"\n", b"").replace(b"\x07", b"").strip()


def scenario(wins, tuis, shell, kind, secs):
    t_out = time.time()
    frozen = []
    if kind in ("net", "sleep", "dnsafter"):
        cut()
        probe = sh("curl -sS -m 3 -o /dev/null -w '%{http_code}' https://api.platinum.dev/health").stdout
        assert probe in ("", "000"), f"the blackhole lets the API through: {probe}"
    if kind == "dns":
        cut(dns_only=True)
    if kind == "sleep":
        frozen = ptxp_pids()
        for p in frozen:
            os.kill(p, signal.SIGSTOP)
    # The user goes on moving the mouse and typing while it is cut off.
    end = t_out + secs
    while time.time() < end:
        for w in tuis:
            w.send(MOVE + b"\x1b[<35;82;6M\x1b[<64;10;5M\x1b[I")
            w.send(b"typed-blind")
            w.send(b"\x1b[<35;8")  # a report cut in two
            w.send(b"3;6M")
        shell.send(b"blind-shell")
        time.sleep(min(1.0, max(0.05, end - time.time())))
    if kind == "dnsafter":
        # The network comes back with DNS broken for 10 s (a Wi-Fi joining).
        cut(dns_only=True)
        mend()
        time.sleep(10)
        mend(dns=True)
    elif kind == "dns":
        mend(dns=True)
    else:
        mend()
    for p in frozen:
        try:
            os.kill(p, signal.SIGCONT)
        except ProcessLookupError:
            pass
    t_back = time.time()
    # Each window answers again: a key reaches its program and the program's
    # answer reaches the screen. Keys sent before it is back are dropped.
    back = {}
    while len(back) < len(wins) and time.time() - t_back < 180:
        for w in tuis:
            if w.i in back:
                continue
            w.send(b"p")
            t = w.first_after(t_back, lambda acc: b"p|" in acc)
            if t:
                back[w.i] = t
        if shell.i not in back:
            shell.send(b"\x15echo PRO$((40+2))BE\r")
            t = shell.first_after(t_back, lambda acc: b"PRO42BE" in acc)
            if t:
                back[shell.i] = t
        time.sleep(0.1)
    res = {"kind": kind, "secs": secs, "back_s": {}, "stray": {}, "modes_ok": {}, "screen_ok": {}}
    for w in wins:
        t = back.get(w.i)
        res["back_s"][w.i] = round(t - t_back, 2) if t else None
        # Nothing a person could read was printed while it was cut off.
        stray = visible(w.out_since(t_out, t_back))
        res["stray"][w.i] = stray[:200].decode("latin1")
    time.sleep(0.5)
    for w in tuis:
        want = {1049: True, 1003: True, 1006: True, 1004: True, 2004: True, 25: False}
        res["modes_ok"][w.i] = all(w.modes.get(k) == v for k, v in want.items())
        lines = [l.rstrip() for l in w.text().split("\n") if l.strip()]
        res["screen_ok"][w.i] = bool(lines) and lines[0].startswith(f"TUI{w.i} pid={w.pid_seen}") and lines[1].startswith("keys=") and len(lines) == 3
        if not res["screen_ok"][w.i]:
            res.setdefault("screens", {})[w.i] = lines[:6]
        # The mouse works again.
        w.send(MOVE)
    # After it was back: no bootstrap line drawn into any window, no tail of
    # a sequence printed as text (prod 2026-11-01).
    res["boot_shown"], res["fragment"] = {}, {}
    for w in wins:
        seen = ANSI.sub(b"", w.out_since(t_back)).decode("latin1")
        res["boot_shown"][w.i] = next((m.group(0)[:160] for m in re.finditer(r"[^\n]*(?:ptxp hold tab-|stty cols \d+ rows)[^\n]*", seen)), "")
        res["fragment"][w.i] = next((seen[max(0, m.start() - 20):m.end() + 10] for m in re.finditer(r"\d+;\d+;\d+m", seen)), "")
    st = shell.text()
    res["shell_clean"] = "blind" not in st and ";6M" not in st and ";5M" not in st
    if not res["shell_clean"]:
        res["shell_screen"] = st[-1500:]
    res["link_log"] = sh("tail -n 60 ~/.config/platinum/link-*.log 2>/dev/null").stdout[-6000:]
    trace = []
    lines = open("/root/wake/attach.trace", errors="replace").readlines() if os.path.exists("/root/wake/attach.trace") else []
    for l in lines:
        try:
            t = float(l.split(" ", 1)[0])
        except ValueError:
            continue
        if t_out - 2 <= t <= t_back + 60:
            trace.append(f"{t - t_back:+.2f} {l.split(' ', 1)[1].strip()}")
    res["trace"] = trace[-80:]
    res["t_out"], res["t_back"] = t_out, t_back
    return res


def main():
    box, n, scen = sys.argv[1], int(sys.argv[2]), sys.argv[3].split(",")
    wins = []
    for i in range(n):
        wins.append(Win(box, i))
        time.sleep(0.3)
    threading.Thread(target=reader, args=(wins,), daemon=True).start()
    for w in wins:
        wait(f"window {w.i}'s prompt", lambda w=w: len(visible(w.out_since(0))) > 0 and time.time() - w.chunks[-1][0] > 1.0, 120)
    tuis, shell = wins[:-1], wins[-1]
    for w in tuis:
        w.send(f"python3 /tmp/tui.py {w.i}\r".encode())
    for w in tuis:
        wait(f"TUI {w.i}", lambda w=w: f"TUI{w.i} pid=" in w.text())
        m = re.search(rf"TUI{w.i} pid=(\d+)", w.text())
        w.pid_seen = m.group(1)
        w.send(MOVE)
        w.send(b"a")
        wait(f"TUI {w.i} answers", lambda w=w: "keys=a|" in w.text())
    shell.send(b"echo REA$((1+1))DY\r")
    wait("the shell", lambda: "REA2DY" in shell.text())
    print(json.dumps({"ready": True, "pids": {w.i: w.pid_seen for w in tuis}, "t": time.time()}), flush=True)
    # A link that has run a while (its heartbeat cadence known), as on a laptop.
    time.sleep(20)
    for s in scen:
        kind, _, secs = s.partition(":")
        r = scenario(wins, tuis, shell, kind, float(secs or 0))
        print(json.dumps(r), flush=True)
        time.sleep(3)
    for w in tuis:
        w.send(b"Q")
    time.sleep(1)


if __name__ == "__main__":
    main()
