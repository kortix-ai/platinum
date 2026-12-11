"""A guest runs without the SRSO Safe RET thunk only when its command line asked for it.

On AMD Zen 3/4 hosts the guest kernel's default SRSO mitigation (Safe RET) makes every syscall in a
guest about 3x dearer: a 512 B read+write pair 882 ns on an EU guest (EPYC 8534P) against 298 ns with
spec_rstack_overflow=microcode (the same kernel booted nested on an EPYC 8434P, 2026-12-11). The host
agent adds that token to a cold boot's command line when the host has PT_GUEST_SRSO_MICROCODE=1
(hosts/host-agent/cmd/host-agent/guest_srso.go), off by default. The check creates a sandbox and
reads, in the guest, its command line's spec_rstack_overflow= (if any), what the kernel reports in
/sys/devices/system/cpu/vulnerabilities/spec_rstack_overflow, and the CPU, and it times 200,000
read+write pairs of 512 B. It asserts the contract both ways: a guest whose command line asks for the
microcode mitigation runs it, or is not affected, or still runs another mitigation, never Safe RET's
thunk and never no defence at all ("Vulnerable: No microcode"); a guest that did not ask is never on the
microcode-only mitigation. The syscall cost is reported, not judged: it is the number the flag moves.
It reads the guest kernel's own state, usually a template restore's: it proves what a guest booted with
the token runs, not that this target's hosts add it (the host agent's unit tests do; with the flag off
everywhere the check exercises the no-token side).
"""
import re

from core import Fail, check

PAIRS = 200000
GUEST_SRSO = (
    "tr ' ' '\\n' < /proc/cmdline | grep '^spec_rstack_overflow=' | tail -1 | sed 's/^/token=/'; "
    "echo \"state=$(cat /sys/devices/system/cpu/vulnerabilities/spec_rstack_overflow 2>/dev/null)\"; "
    "echo \"cpu=$(grep -m1 '^vendor_id' /proc/cpuinfo | cut -d: -f2 | tr -d ' ')/"
    "$(grep -m1 '^cpu family' /proc/cpuinfo | cut -d: -f2 | tr -d ' ')/"
    "$(grep -m1 '^model name' /proc/cpuinfo | cut -d: -f2 | sed 's/^ *//')\"; "
    f"s=$(date +%s%N); dd if=/dev/zero of=/dev/null bs=512 count={PAIRS} 2>/dev/null; e=$(date +%s%N); "
    f"echo pair_ns=$(( (e - s) / {PAIRS} ))"
)


def parse(out):
    """{'token': 'microcode'|'', 'state': str, 'cpu': str, 'pair_ns': int|None} from GUEST_SRSO's output."""
    got = {"token": "", "state": "", "cpu": "", "pair_ns": None}
    for line in str(out).splitlines():
        m = re.fullmatch(r"(token|state|cpu|pair_ns)=(.*)", line.strip())
        if not m:
            continue
        k, v = m.group(1), m.group(2).strip()
        if k == "token":
            got[k] = v.split("=", 1)[1] if "=" in v else v
        elif k == "pair_ns":
            got[k] = int(v) if v.isdigit() else None
        else:
            got[k] = v
    return got


def verdict(d):
    """None when the guest's SRSO state follows its command line, else why not."""
    state = d["state"]
    if not state:
        return "the guest reports no spec_rstack_overflow state"
    if d["token"] == "microcode":
        ok = state in ("Vulnerable: Microcode, no safe RET", "Not affected") or (
            state.startswith("Mitigation:") and "safe ret" not in state.lower())
        if not ok:
            return f"the command line asks for spec_rstack_overflow=microcode but the guest reports {state!r}"
        return None
    if d["token"] in ("", "safe-ret") and state.startswith("Vulnerable: Microcode"):
        return f"the guest runs without Safe RET ({state!r}) although its command line did not ask for it"
    return None


@check("guest.srso_follows_cmdline", "guest", kind="correctness", cost="light")
def guest_srso_follows_cmdline(ctx):
    """On a default 1 vCPU / 512 MB sandbox: the guest's spec_rstack_overflow= token, its SRSO state and
    CPU are read; a microcode token never leaves the guest on Safe RET, and no token never leaves it on
    the microcode-only mitigation. Metrics: the token, the state, the CPU, and one 512 B read+write
    pair's cost in ns (200,000 pairs)."""
    sid, _ = ctx.create(shape=(1, 512, 2))
    out, _, _ = ctx.exec(sid, GUEST_SRSO, timeout_ms=60000)
    d = parse(out)
    ctx.metric("srso_token", d["token"] or "none")
    ctx.metric("srso_state", d["state"])
    ctx.metric("cpu", d["cpu"])
    if d["pair_ns"] is not None:
        ctx.metric("syscall_pair_ns", d["pair_ns"])
    why = verdict(d)
    if why:
        raise Fail(why)
