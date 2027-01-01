#!/usr/bin/env python3
"""PTXP windows through a sleep, a network drop and broken DNS, live.

Creates a throwaway machine `e2e-wake-<id>` (and a 4 h API key for it), puts
the ptxp under test on it, starts a Linux container as "this computer" with
the same ptxp, and runs driver.py there: N windows (N-1 with a Claude
Code-like TUI, one plain shell), then each scenario. Checks on the box that
nothing typed during an outage reached a program. Deletes the machine, the
key and the container at the end (also on failure).

    python3 -I verify/experience/wake/run.py --box-bin <linux ptxp for the box> \\
        --client-bin <linux ptxp for the computer> [--windows 7] \\
        [--scenarios net:30,sleep:30,dnsafter:30,net:300,sleep:3600] [--keep]
        [--computer docker | --computer <sandbox id>]

"This computer" is a Linux container (Docker, NET_ADMIN), or a throwaway
sandbox of its own (`--computer <id>`: root, iptables, python3-pyte; the
blackhole there does not cut the API's exec channel to it).

Scenarios: net:<s> cut the network for s seconds (Wi-Fi gone, awake);
sleep:<s> cut it and SIGSTOP every ptxp process (a laptop asleep: the
clocks jump); dns:<s> DNS fails only; dnsafter:<s> cut, then back with DNS
broken for 10 s more (measured from DNS back).

The operator's token is read in-process from ~/.config/platinum/credentials
and only sent in a header; the minted key reaches the container through the
environment, never an argument; nothing secret is printed.
"""
import argparse
import json
import os
import re
import secrets
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
API = os.environ.get("PT_API", "https://api.platinum.dev")
TEMPLATE = "pt-experience-4"


def token():
    for line in open(os.path.expanduser("~/.config/platinum/credentials")):
        k, _, v = line.partition("=")
        if k.strip() == os.environ.get("PROFILE", "default"):
            return v.strip()
    raise SystemExit("no default profile")


TOKEN = token()


def api(method, path, body=None, raw=None, timeout=200):
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    h = {"authorization": f"Bearer {TOKEN}", "user-agent": "ptxp-wake-e2e/1"}
    if raw is None:
        h["content-type"] = "application/json"
    # This computer's own network may blip (it is a laptop): retried.
    for attempt in range(30):
        req = urllib.request.Request(API + path, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                t = r.read()
                return r.status, (json.loads(t) if t[:1] in (b"{", b"[") else t.decode(errors="replace"))
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode(errors="replace")[:500]
        except (urllib.error.URLError, OSError):
            if attempt == 29:
                raise
            time.sleep(2)


def sh_box(sid, script, timeout_ms=120000):
    st, v = api("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": ["sh", "-c", script], "timeout_ms": timeout_ms})
    r = v.get("result", v) if isinstance(v, dict) else {}
    return r.get("exit_code", -1), r.get("stdout", ""), r.get("stderr", "")


def computer_docker(a, name, key, container):
    env = dict(os.environ, PLATINUM_API_KEY=key)
    subprocess.run(["docker", "rm", "-f", container], capture_output=True)
    r = subprocess.run(
        ["docker", "run", "-d", "--name", container, "--cap-add", "NET_ADMIN", "-e", "PLATINUM_API_KEY",
         "-v", f"{os.path.abspath(a.client_bin)}:/usr/local/bin/ptxp:ro", "-v", f"{HERE}:/w:ro",
         "debian:bookworm-slim", "sleep", "infinity"],
        env=env, capture_output=True, text=True,
    )
    assert r.returncode == 0, r.stderr
    r = subprocess.run(["docker", "exec", container, "sh", "-c",
                        "apt-get update -qq >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3 python3-pyte iptables procps ca-certificates >/dev/null 2>&1 && ptxp --version"],
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stderr[-500:]
    log(f"computer runs {r.stdout.strip()}")
    p = subprocess.Popen(["docker", "exec", container, "python3", "-u", "/w/driver.py", name, str(a.windows), a.scenarios],
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    yield from p.stdout
    p.wait()


def put(sid, path, data, mode):
    st, _ = api("PUT", f"/v1/sandboxes/{sid}/files?path={path}&mode={mode}", raw=data)
    assert st in (200, 201, 204), f"put {path}: {st}"


def computer_sandbox(a, name, key):
    """The driver on a sandbox of its own, in the background; its lines read as they come."""
    pc = a.computer
    put(pc, "/root/ptxp.new", open(a.client_bin, "rb").read(), "755")
    put(pc, "/root/.wake-key", key.encode(), "600")
    for f in ("driver.py", "tui.py"):
        put(pc, f"/root/wake/{f}", open(os.path.join(HERE, f), "rb").read(), "755")
    code, out, err = sh_box(pc, "set -e; install -m 755 /root/ptxp.new /usr/local/bin/ptxp; rm -rf /root/.config /root/.local/state/ptxp /root/wake/attach.trace; "
                                "iptables -F INPUT; iptables -F OUTPUT; ip6tables -F INPUT; ip6tables -F OUTPUT; /usr/bin/python3 -c 'import pyte'; ptxp --version")
    assert code == 0, f"computer setup: {err[-300:]}"
    log(f"computer runs {out.strip()}")
    # A managed process: an exec's children end when it answers.
    script = f"cd /root/wake && rm -f out.jsonl && PLATINUM_API_KEY=$(cat /root/.wake-key) WAKE_PLAIN={os.environ.get('WAKE_PLAIN', '')} exec /usr/bin/python3 -u driver.py {name} {a.windows} {a.scenarios} > out.jsonl 2>&1 < /dev/null"
    st, v = api("POST", f"/v1/sandboxes/{pc}/processes", {"cmd": ["sh", "-c", script], "timeout_ms": 4 * 3600 * 1000})
    assert st in (200, 201), f"driver: {st} {v}"
    seen = 0
    while True:
        time.sleep(5)
        code, out, _ = sh_box(pc, f"tail -n +{seen + 1} /root/wake/out.jsonl; pgrep -f '[d]river.py {name}' >/dev/null && echo __RUNNING__ || echo __DONE__", 60000)
        lines = out.splitlines()
        state = lines.pop() if lines else "__RUNNING__"
        for l in lines:
            seen += 1
            yield l
        if state == "__DONE__":
            return


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--box-bin", required=True)
    ap.add_argument("--client-bin", required=True)
    ap.add_argument("--windows", type=int, default=7)
    ap.add_argument("--scenarios", default="net:30,sleep:30,dnsafter:30")
    ap.add_argument("--keep", action="store_true")
    ap.add_argument("--label", default="")
    ap.add_argument("--computer", default="docker")
    ap.add_argument("--slow-shell", type=float, default=0, help="once the windows are up, a busy box: every login shell (the platform's terminal) and every holder client (both paths) takes this long to start")
    a = ap.parse_args()
    rid = secrets.token_hex(3)
    name = f"e2e-wake-{rid}"
    sid = key_id = None
    container = f"ptxp-{name}"
    results = []
    try:
        exp = (datetime.now(timezone.utc) + timedelta(hours=4)).isoformat().replace("+00:00", "Z")
        st, k = api("POST", "/v1/auth/api-keys", {"name": name, "scopes": ["*"], "expires_at": exp})
        assert st in (200, 201), f"key: {st}"
        key_id, key = k.get("id"), k.get("token")
        assert key, "the key's secret is not in the answer"
        t0 = time.time()
        for _ in range(40):
            st, sb = api(
                "POST",
                "/v1/sandboxes?wait_for_state=running&wait_timeout_ms=180000",
                {
                    "template": TEMPLATE,
                    "name": f"box-{name}",
                    "cpu": 2,
                    "ram_mb": 4096,
                    "root_volume": True,
                    "metadata": {"pt.experience": "box", "pt.box": name},
                    "auto_stop_minutes": 240,
                    "auto_archive_days": 0,
                    "auto_delete_days": 1,
                },
            )
            if st != 503:
                break
            log("no capacity right now: waiting")
            time.sleep(15)
        assert st in (200, 201), f"create: {st} {sb}"
        sid = sb["id"]
        log(f"created {name} ({sid}) in {time.time() - t0:.1f} s")
        for path, src, mode in [("/tmp/ptxp.new", a.box_bin, "755"), ("/tmp/tui.py", os.path.join(HERE, "tui.py"), "644")]:
            st, _ = api("PUT", f"/v1/sandboxes/{sid}/files?path={path}&mode={mode}", raw=open(src, "rb").read())
            assert st in (200, 201, 204), f"put {path}: {st}"
        code, out, err = sh_box(
            sid,
            "set -e; install -m 755 /tmp/ptxp.new /usr/local/bin/ptxp; chmod 644 /tmp/tui.py; "
            "id dev >/dev/null 2>&1 || useradd -m -s /usr/bin/zsh -u 1000 dev; "
            "[ -f /home/dev/.zshrc ] || { touch /home/dev/.zshrc; chown dev /home/dev/.zshrc; }; "
            "rm -f /tmp/tui-in-*.log; command -v python3 >/dev/null; /usr/local/bin/ptxp --version",
        )
        assert code == 0, f"box setup: {code} {err[-300:]}"
        log(f"box runs {out.strip()}")
        lines = computer_docker(a, name, key, container) if a.computer == "docker" else computer_sandbox(a, name, key)
        for line in lines:
            line = line.strip()
            if not line.startswith("{"):
                log("driver:", line[:300])
                continue
            v = json.loads(line)
            if v.get("ready") and a.slow_shell:
                code, _, err = sh_box(sid, f"set -e; printf 'sleep {a.slow_shell}\\n' > /etc/profile.d/zz-slow.sh; "
                                           f"[ -f /usr/local/bin/ptxp.real ] || cp /usr/local/bin/ptxp /usr/local/bin/ptxp.real; "
                                           f"printf '#!/bin/sh\\ncase \"$1 $2\" in \"hold --\"*) ;; hold\\ *) sleep {a.slow_shell};; esac\\nexec /usr/local/bin/ptxp.real \"$@\"\\n' > /usr/local/bin/ptxp.slow; "
                                           f"chmod 755 /usr/local/bin/ptxp.slow; mv -f /usr/local/bin/ptxp.slow /usr/local/bin/ptxp; cat /usr/local/bin/ptxp")
                log(f"busy box: {err.strip()[-200:]}")
                log(f"login shells on the box now take {a.slow_shell} s more ({code})")
            if "error" in v or v.get("ready"):
                log("driver:", line[:300])
                if "error" in v:
                    break
                continue
            results.append(v)
            back = [x for x in v["back_s"].values() if x is not None]
            log(f"{v['kind']}:{int(v['secs'])}s  back max {max(back) if back else None} s  all {v['back_s']}  "
                f"stray {[k for k, s in v['stray'].items() if s]}  modes {all(v['modes_ok'].values())}  "
                f"screens {all(v['screen_ok'].values())}  shell clean {v.get('shell_clean')}  "
                f"bootstrap shown {[k for k, s in v.get('boot_shown', {}).items() if s]}  fragment {[k for k, s in v.get('fragment', {}).items() if s]}")
            if "prompt_clean" in v:
                log(f"  {v['kind']}: prompt clean {v['prompt_clean']}  terminal mouse off {v['term_mouse_off']}")
                for k, sc in (v.get("screens") or {}).items():
                    log(f"  window {k} prompt: {sc[0][-3:]!r}")
                for k, ev in (v.get("mode_on") or {}).items():
                    for e in ev[:3]:
                        log(f"  window {k} got mode {e[1]} on at +{e[0]} s: {e[2]!r}")
            for k, s in list(v.get("boot_shown", {}).items())[:2]:
                if s:
                    log(f"  window {k} showed: {s!r}")
            for k, s in list(v.get("fragment", {}).items())[:2]:
                if s:
                    log(f"  window {k} printed: {s!r}")
        # On the box: what each program read. Allowed: the keys and moves sent
        # while connected (a, p…, the move, Q); nothing of an outage.
        code, out, _ = sh_box(sid, "for f in /tmp/tui-in-*.log; do echo \"== $f\"; cat \"$f\"; done")
        # Attributed to the scenario whose outage it arrived in (its start to
        # 10 s after it ended); a scenario that kept its windows connected
        # (DNS alone failing) delivers what was typed, as it should.
        stray = []
        ok = {b"a", b"p", b"Q", b"K", b"X", b"T", b"\x1b[<35;81;6M"}
        tok = re.compile(rb"\x1b\[<\d+;\d+;\d+[Mm]|\x1b\[[IO]|\x1b|.", re.S)
        open(os.path.join(os.environ.get("WAKE_OUT", "/tmp"), f"{name}-box-input.log"), "w").write(out)
        for l in out.splitlines():
            if l.startswith("==") or not l.strip():
                continue
            ts, hx = l.split(" ", 1)
            d = bytes.fromhex(hx.strip())
            bad = [t for t in tok.findall(d) if t not in ok]
            if not bad:
                continue
            during = [v for v in results if v["t_out"] - 1 <= float(ts) <= v["t_back"] + 10]
            kind = f"{during[0]['kind']}:{int(during[0]['secs'])}" if during else "outside"
            if during and all(x == 0 for x in during[0]["back_s"].values() if x is not None) and during[0]["kind"] == "dns":
                continue
            stray.append((kind, round(float(ts) - during[0]["t_back"], 2) if during else None, d[:80]))
        for v in results:
            v["box_stray"] = [f"{t}s {d.decode('latin1')}" for k, t, d in stray if k == f"{v['kind']}:{int(v['secs'])}"][:10]
        summary = {"label": a.label, "box": name, "results": [{k: v.get(k) for k in ("kind", "secs", "back_s", "stray", "modes_ok", "screen_ok", "shell_clean", "box_stray", "prompt_clean", "term_mouse_off")} for v in results], "box_stray_n": len(stray)}
        for v in results:
            log(f"box-side stray input in {v['kind']}:{int(v['secs'])}: {len(v['box_stray'])} {v['box_stray'][:4]}")
        log(f"box-side stray input outside any outage: {[d.decode('latin1') for k, t, d in stray if k == 'outside'][:4]}")
        # The bootstrap line typed into a program (it must only ever reach a fresh shell).
        typed = [l for l in out.splitlines() if not l.startswith("==") and " " in l and any(x in bytes.fromhex(l.split(" ", 1)[1].strip()) for x in (b"ptxp hold", b"stty cols", b"PTXP_HOLD"))]
        log(f"bootstrap typed into a program: {len(typed)}")
        print("SUMMARY " + json.dumps(summary), flush=True)
        for v in results:
            if not all(v["screen_ok"].values()):
                log("screens:", json.dumps(v.get("screens"))[:1500])
            if v.get("shell_clean") is False:
                log("shell:", v.get("shell_screen", "")[-600:])
            log(f"link log tail ({v['kind']}):\n{v['link_log'][-2500:]}")
            log("attach trace (s from back):\n" + "\n".join(v.get("trace", [])))
    finally:
        if a.keep:
            log(f"kept {name} ({sid}) and {container}")
        else:
            if a.computer == "docker":
                subprocess.run(["docker", "rm", "-f", container], capture_output=True)
            else:
                sh_box(a.computer, "pkill -f driver.py; pkill -x ptxp; iptables -F INPUT; iptables -F OUTPUT; ip6tables -F INPUT; ip6tables -F OUTPUT; rm -f /root/.wake-key; rm -rf /root/.config/platinum")
            if sid:
                st, _ = api("DELETE", f"/v1/sandboxes/{sid}")
                log(f"deleted {name}: {st}")
            if key_id:
                st, _ = api("DELETE", f"/v1/auth/api-keys/{key_id}")
                log(f"revoked the key: {st}")


if __name__ == "__main__":
    main()
