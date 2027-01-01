#!/usr/bin/env python3
"""A box's link agent catches up with the box's ptxp, live (2026-11-04).

Before: a link daemon that restarted as a new build prepared the box (its
agent kept: the box's ptxp was still the old build), then brought the box's
ptxp current, and the agent kept the old build until the next prepare: every
link feature reached a box with windows one release late.

Here: a throwaway `e2e-catchup-<id>` set up with an older ptxp (--old-bin,
its linux build from that install), then linked by the new ptxp (--bin with
--linux-bin-dir). Proves the box's ptxp and its running link agent are both
the new build within minutes, and that a new-agent feature (`ptxp local
port`) answers. Temporary HOME; the key reaches the child only through its
environment; the machine and its home volume are removed at the end.

    python3 -I verify/experience/local/catch_up.py --old-bin ~/.local/bin/ptxp \\
        --bin ptxp/target/debug/ptxp --linux-bin-dir ptxp/dist \\
        --api https://api.platinum.dev --profile default --allow-prod
"""
import argparse
import os
import secrets
import signal
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from run import EVIDENCE, Lane, check, on_box, token  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--old-bin", required=True)
    ap.add_argument("--old-linux-bin-dir", default=os.path.expanduser("~/.local/share/ptxp"))
    ap.add_argument("--bin", required=True)
    ap.add_argument("--linux-bin-dir", required=True)
    ap.add_argument("--api", default="https://api-dev.platinum.dev")
    ap.add_argument("--profile", default="dev")
    ap.add_argument("--allow-prod", action="store_true")
    a = ap.parse_args()
    if "api.platinum.dev" == a.api.split("//")[-1].rstrip("/") and not a.allow_prod:
        raise SystemExit("production needs --allow-prod")
    tag = secrets.token_hex(3)
    name = f"e2e-catchup-{tag}"
    key = token(a.profile)
    old = Lane(a.api, key, a.old_bin, f"home-e2e-catchup-{tag}", a.old_linux_bin_dir)
    new = Lane(a.api, key, a.bin, old.home_volume, a.linux_bin_dir)
    new.home = old.home  # one computer: the same temporary HOME and config
    ok, tried = True, False
    try:
        tried = True
        old.extra = {"PT_LINK": "0"}  # the old ptxp sets the box up without linking it
        code, out, err, took = old.ptxp("up", name, "--fresh", "--cpu", "2", "--ram", "4g", timeout=1200)
        if not check("create_old", code == 0, took_s=took, tail=(out + err)[-200:]):
            return 1
        agent = "p=$(cat /tmp/pt-link-1000.pid 2>/dev/null); e=$(readlink /proc/$p/exe 2>/dev/null); echo \"bin=$(ptxp --version | head -1)\"; echo \"agent=$($e --version 2>/dev/null | head -1)\""
        code, out, err, _ = on_box(old, name, agent)
        check("before", True, said=out.strip())
        code, out, err, _ = new.ptxp("link", name, timeout=120)
        check("link_new", code == 0, said=(out + err).strip()[-200:])
        want = new.ptxp("--version")[1].split()[1]
        t0, got = time.time(), ""
        while time.time() - t0 < 300:
            code, got, err, _ = on_box(new, name, agent, timeout=60)
            if got.count(want) == 2:
                break
            time.sleep(5)
        ok &= check("agent_caught_up", got.count(want) == 2, want=want, took_s=round(time.time() - t0), said=got.strip())
        code, out, err, _ = on_box(new, name, "ptxp local status; ptxp local port 65000 >/dev/null 2>&1 && ptxp local port")
        ok &= check("new_agent_feature", "65000" in out, said=out.strip()[-200:])
        return 0 if ok else 1
    finally:
        if tried:
            new.ptxp("link", name, "--stop", timeout=60)
            code, out, err, _ = new.ptxp("rm", name, "--yes", timeout=300)
            check("cleanup", code == 0, said=(out + err).strip()[-160:])
            st = 0
            for _ in range(30):
                st, _v = new.http("DELETE", f"/v1/volumes/{new.home_volume}")
                if st in (200, 202, 204, 404):
                    break
                time.sleep(10)
            check("cleanup_home_volume", st in (200, 202, 204, 404), status=st)


if __name__ == "__main__":
    signal.signal(signal.SIGINT, signal.default_int_handler)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    sys.exit(main())
