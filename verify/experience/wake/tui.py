#!/usr/bin/env python3
"""A Claude Code-like full-screen program for the wake e2e (runs on the box).

Takes the alternate screen, any-motion mouse in SGR, focus events and
bracketed paste, hides the cursor, and logs every byte it reads to
/tmp/tui-in-<n>.log as `<unix time> <hex>` lines. Redraws on a printable key
(the keys line) and on SIGWINCH; mouse and focus reports are only logged.

    python3 tui.py <n>
"""
import os
import re
import select
import signal
import sys
import termios
import time
import tty

n = sys.argv[1] if len(sys.argv) > 1 else "0"
log = open(f"/tmp/tui-in-{n}.log", "ab", buffering=0)
fd = 0
old = termios.tcgetattr(fd)
tty.setraw(fd)
pid = os.getpid()
keys = []
redraws = 0


def w(s):
    os.write(1, s.encode() if isinstance(s, str) else s)


def draw(*_):
    global redraws
    redraws += 1
    w("\x1b[H\x1b[2J")
    w(f"TUI{n} pid={pid}\r\n")
    w(f"keys={''.join(keys)[-60:]}|\r\n")
    w(f"redraws={redraws}\r\n")


w("\x1b[?1049h\x1b[?1003h\x1b[?1006h\x1b[?1004h\x1b[?2004h\x1b[?25l")
# Claude Code's output: dim truecolor text, more than the holder's 1 MiB
# ring, so the ring is trimmed somewhere inside a sequence or a character.
for i in range(16000):
    w(f"\x1b[38;2;153;153;153m{'·' * 31} {i}\x1b[0m\r\n")
signal.signal(signal.SIGWINCH, draw)
draw()
try:
    while True:
        try:
            r, _, _ = select.select([0], [], [], 1)
        except InterruptedError:
            continue
        if not r:
            continue
        d = os.read(0, 65536)
        if not d:
            break
        log.write(b"%.3f %s\n" % (time.time(), d.hex().encode()))
        if d == b"Q":
            break
        # Exits normally (its modes turned off, below).
        if d == b"X":
            break
        # Killed with the mouse on: nothing turns anything off.
        if d == b"K":
            os.kill(pid, signal.SIGKILL)
        # Killed like that in 10 s (while the network is down).
        if d == b"T":
            signal.signal(signal.SIGALRM, lambda *_: os.kill(pid, signal.SIGKILL))
            signal.alarm(10)
            continue
        # Mouse and focus reports are logged only; keys show on the keys line.
        typed = re.sub(rb"\x1b\[<\d+;\d+;\d+[Mm]|\x1b\[[IO]", b"", d)
        if typed:
            keys.extend(c for c in typed.decode("latin1") if c.isprintable())
            draw()
finally:
    w("\x1b[?2004l\x1b[?1004l\x1b[?1006l\x1b[?1003l\x1b[?25h\x1b[?1049l")
    termios.tcsetattr(fd, termios.TCSANOW, old)
