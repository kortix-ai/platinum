"""A template clone restored with its memory mapped from the image (host env PT_CH_RESTORE_MMAP, off by default;
hosts/host-agent restore_mmap.go, CH patch 0017) runs and keeps what it writes, and the host's decision and CH's
restore agree.

lifecycle.restore_mmap (light): a 1 vCPU sandbox writes 64 MiB of random bytes to /dev/shm (guest RAM) and reads
their digest back twice, then writes and reads back a file on its disk. With host access (the lane's hosts_ssh) it
reads the agent's `[perf] <sid> restore-mmap <decision>` line and the sandbox's ch.log:
  - decision `on` or `on(populate)`: CH must have restored by mapping (its "privately (restore-mmap)" line) or said
    why it restored by copy instead ("restoring by copy instead");
  - and when it mapped, the image must be the org's own (memory-ranges.org-<org id>): two orgs never share one;
  - `off(ch cannot)` while the VM's own CH carries 0017's literal: the agent's probe is broken (fail);
  - any other `off(...)` or no line (every host by default, or a create that was not a template restore): ch.log
    must not say it mapped the image.
Without host access only the guest's data is judged (metric host_view=none); it never skips.
"""
import re

import gutil as g
from core import Fail, Skip, check

SHAPE = (1, 512, 4)
PRIVATE = "privately (restore-mmap)"
PROBE = "privately (restore-mmap), nothing copied"  # the agent's probe (restore_mmap.go restoreMmapProbe)
FELL_BACK = "restoring by copy instead"


def guest_probe():
    return ("set -e; head -c 67108864 /dev/urandom > /dev/shm/.giga-rmmap; "
            "a=$(sha256sum < /dev/shm/.giga-rmmap | cut -c1-64); b=$(sha256sum < /dev/shm/.giga-rmmap | cut -c1-64); "
            "head -c 4194304 /dev/urandom > /root/.giga-rmmap; sync; c=$(sha256sum < /root/.giga-rmmap | cut -c1-64); "
            "echo 3 > /proc/sys/vm/drop_caches 2>/dev/null || true; d=$(sha256sum < /root/.giga-rmmap | cut -c1-64); "
            "rm -f /dev/shm/.giga-rmmap /root/.giga-rmmap; echo \"ram=$([ \"$a\" = \"$b\" ] && echo same || echo differ) "
            "disk=$([ \"$c\" = \"$d\" ] && echo same || echo differ)\"")


def host_probe(sid):
    return (f"journalctl -u platinum-host-agent --since -30min -o cat 2>/dev/null | "
            f"grep -oE '\\[perf\\] {sid} restore-mmap [a-z()_ -]+' | tail -1; "
            f"echo private=$(sudo -n grep -c '{PRIVATE}' /var/platinum/data/vms/{sid}/ch.log 2>/dev/null || echo 0); "
            f"echo fellback=$(sudo -n grep -c '{FELL_BACK}' /var/platinum/data/vms/{sid}/ch.log 2>/dev/null || echo 0); "
            f"echo image=$(sudo -n grep -oE 'guest RAM maps [^ ]+ privately' /var/platinum/data/vms/{sid}/ch.log 2>/dev/null | head -1 | cut -d' ' -f4); "
            f"pid=$(ps -eo pid=,args= | awk -v s='/{sid}/' '$2 ~ /cloud-hypervisor/ && index($0, s) {{print $1; exit}}'); "
            f"if [ -n \"$pid\" ] && sudo -n grep -aqF '{PROBE}' /proc/$pid/exe 2>/dev/null; then echo has0017=1; else echo has0017=0; fi")


def parse_host(out, sid):
    got = {"decision": None, "private": 0, "fellback": 0, "image": "", "has0017": 0}
    for line in str(out).splitlines():
        m = re.search(rf"\[perf\] {re.escape(sid)} restore-mmap (.+)$", line.strip())
        if m:
            got["decision"] = m.group(1).strip()
        m = re.fullmatch(r"(private|fellback|has0017)=(\d+)", line.strip())
        if m:
            got[m.group(1)] = int(m.group(2))
        m = re.fullmatch(r"image=(.*)", line.strip())
        if m:
            got["image"] = m.group(1)
    return got


def verdict(host, org=None):
    """None when the agent's decision and CH's restore agree, else what is wrong."""
    d = host.get("decision")
    on = d is not None and d.startswith("on")
    if d == "off(ch cannot)" and host.get("has0017"):
        return "the agent says CH cannot map, but the VM's CH carries 0017: the agent's probe is broken"
    if on and not host["private"] and not host["fellback"]:
        return f"the agent asked for restore-mmap ({d}) but CH neither mapped the image nor said why not"
    if not on and host["private"]:
        return f"CH mapped the image although the agent did not ask ({d or 'no decision line'})"
    if host["private"] and not org:
        return "CH mapped an image, but /v1/me named no org to check it is the org's own"
    if host["private"] and not host.get("image", "").endswith(f"memory-ranges.org-{org}"):
        return f"CH mapped {host.get('image')!r}, not the org's own image (memory-ranges.org-{org})"
    return None


@check("lifecycle.restore_mmap", "lifecycle", kind="correctness", cost="light")
def restore_mmap(ctx):
    """A sandbox keeps the memory and the file it writes, and where the host is visible, CH maps a template image
    exactly when the agent asked for it (PT_CH_RESTORE_MMAP)."""
    sid, _ = ctx.create(shape=SHAPE)
    try:
        out, _, _ = ctx.exec(sid, guest_probe(), timeout_ms=120000)
        if "ram=same disk=same" not in str(out):
            raise Fail(f"the guest's data did not read back: {str(out).strip()[-160:]!r}")
        try:
            host = parse_host(g.host_ssh(host_probe(sid), ctx=ctx, sid=sid), sid)
        except Skip:
            ctx.metric("host_view", "none")
            return
        ctx.metric("restore_mmap_decision", host["decision"] or "none")
        ctx.metric("restore_mmap_mapped", host["private"])
        code, me, _ = ctx.req("GET", "/v1/me", timeout=30)
        org = (me.get("orgId") or me.get("activeOrgId")) if code == 200 and isinstance(me, dict) else None
        why = verdict(host, org)
        if why:
            raise Fail(why)
    finally:
        with ctx.cleanup_phase():
            ctx.delete(sid)
