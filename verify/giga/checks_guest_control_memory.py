"""Guest control pages remain locked before first exec and after a real stop/start.

This guards the residency/readiness contract when startup page population is
parallelized. It is not a latency benchmark and does not distinguish the serial
implementation: the unit worker test and paired twin runs cover that change.
"""
import gutil as g
from core import Fail, check


STATUS = r"""for p in /proc/[0-9]*; do
  [ "$(cat "$p/comm" 2>/dev/null)" = invm-agent ] || continue
  echo "AgentPid: ${p##*/}"
  grep -E '^(VmLck|VmRSS):' "$p/status"
  exit 0
done
exit 3"""


def control_status(ctx, sid):
    out, rc, _ = ctx.exec(sid, STATUS, check_rc=False)
    fields = {}
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[1].isdigit():
            fields[parts[0].rstrip(":")] = int(parts[1])
    if rc or not all(k in fields for k in ("AgentPid", "VmLck", "VmRSS")):
        raise Fail(f"{sid}: cannot read live control agent residency: {out!r}, rc={rc}")
    if fields["VmLck"] <= 0 or fields["VmRSS"] <= 0:
        raise Fail(f"{sid}: agent served exec without locked resident control pages: {fields}")
    return fields


@check("guest.control_memory_locked_across_resume", "guest", kind="correctness", cost="heavy")
def control_memory_locked_across_resume(ctx):
    """A four-vCPU guest serves with locked control memory and keeps it across resume."""
    sid, _ = ctx.create(shape=(4, 8192, 20))
    before = control_status(ctx, sid)
    ctx.metric("control_locked_before_kib", before["VmLck"])
    ctx.metric("control_rss_before_kib", before["VmRSS"])
    ctx.exec(sid, "head -c 16M /dev/urandom > /dev/shm/control-memory-witness")
    want = ctx.exec(sid, "sha256sum /dev/shm/control-memory-witness")[0].split()[0]
    g.arm_freeze_witness(ctx, sid)
    g.stop(ctx, sid)
    g.hold_stopped()
    g.start(ctx, sid)
    after = control_status(ctx, sid)
    ctx.metric("control_locked_after_kib", after["VmLck"])
    ctx.metric("control_rss_after_kib", after["VmRSS"])
    if after["AgentPid"] != before["AgentPid"] or after["VmLck"] < before["VmLck"]:
        raise Fail(f"control agent identity or residency changed: {before} -> {after}")
    got = ctx.exec(sid, "sha256sum /dev/shm/control-memory-witness")[0].split()[0]
    if got != want:
        raise Fail("control-memory startup change lost guest RAM across stop/start")
    g.verify_froze(ctx, sid, "control-memory stop/start")
