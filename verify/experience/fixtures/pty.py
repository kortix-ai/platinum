#!/usr/bin/env python3
# A terminal for the E2E suite: runs a command on a fresh PTY (what a terminal
# window gives `ptxp attach`), relays stdin to it and its output to stdout,
# and takes control lines on fd 3 so the suite can act like a window:
#
#   resize <rows> <cols>   TIOCSWINSZ + SIGWINCH (a window resize)
#   hup                    close the PTY (the window closed: SIGHUP)
#   kill                   SIGKILL the command (a dropped client, no cleanup)
#
#   python3 -I pty.py <rows> <cols> -- <cmd> [args…]   → the command's exit code
# No node-pty: macOS `script` cannot resize, and python3 ships with the OS.
import fcntl, os, pty, select, signal, struct, sys, termios

def main() -> int:
    argv = sys.argv[1:]
    rows, cols = int(argv[0]), int(argv[1])
    cmd = argv[argv.index('--') + 1:]
    pid, master = pty.fork()
    if pid == 0:
        try:
            os.execvp(cmd[0], cmd)
        finally:
            os._exit(127)

    def winsize(r: int, c: int) -> None:
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', r, c, 0, 0))
        try:
            os.killpg(os.getpgid(pid), signal.SIGWINCH)
        except OSError:
            pass

    winsize(rows, cols)
    try:
        ctl = os.fdopen(3, 'rb', buffering=0)
    except OSError:
        ctl = None
    fds = [master, 0] + ([ctl.fileno()] if ctl else [])
    ctl_buf, closed = b'', False
    while True:
        try:
            r, _, _ = select.select(fds, [], [], 0.2)
        except InterruptedError:
            continue
        if master in r:
            try:
                data = os.read(master, 65536)
            except OSError:
                data = b''
            if not data:
                break
            os.write(1, data)
        if 0 in r:
            data = os.read(0, 65536)
            if data:
                os.write(master, data)
            else:
                fds.remove(0)
        if ctl and ctl.fileno() in r:
            data = os.read(ctl.fileno(), 4096)
            if not data:
                fds.remove(ctl.fileno())
            ctl_buf += data
            while b'\n' in ctl_buf:
                line, ctl_buf = ctl_buf.split(b'\n', 1)
                parts = line.decode().split()
                if parts[:1] == ['resize']:
                    winsize(int(parts[1]), int(parts[2]))
                elif parts[:1] == ['hup']:
                    os.close(master)
                    closed = True
                elif parts[:1] == ['kill']:
                    os.kill(pid, signal.SIGKILL)
            if closed:
                break
    _, status = os.waitpid(pid, 0)
    return os.waitstatus_to_exitcode(status) if hasattr(os, 'waitstatus_to_exitcode') else (status >> 8)

if __name__ == '__main__':
    sys.exit(main())
