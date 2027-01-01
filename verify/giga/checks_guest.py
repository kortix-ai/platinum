"""Guest rollout: does a guest fix that has shipped actually reach the guests users boot?

A template's rootfs carries the in-VM agent it was built with. A guest fix reaches
users only through a rebuild or the host booting guests on its own agent
(PT_PLATFORM_AGENT). The default template is the case that slipped: it is an
`inline-<spec hash>` build cached by the image spec alone, so it never rebuilds.
Measured 2026-10-16 on Dev: the ^C, HOME and snapshot-scrub fixes were merged and
deployed to every host hours earlier, and the default template still ran the old
agent. The behaviour checks (exec.deep.home_is_users_home, ...) failed with no
hint that the fix itself was fine; this check names the cause.
"""
from __future__ import annotations

from core import Fail, check
from checks_deep_template import shared_template

# sha256 of the RUNNING agent image (/proc/<pid>/exe), not the file on disk: a
# platform boot replaces the disk copy, a live agent_upgrade the process.
AGENT_SHA = ("for p in /proc/[0-9]*; do "
             "[ \"$(cat $p/comm 2>/dev/null)\" = invm-agent ] && { sha256sum $p/exe | cut -c1-64; exit 0; }; "
             "done; exit 3")


def _agent_sha(ctx, sid):
    out, rc, _ = ctx.exec(sid, AGENT_SHA, check_rc=False)
    sha = out.strip()
    if rc != 0 or len(sha) != 64:
        raise Fail(f"{sid}: could not read the running invm-agent's image (rc {rc}, {sha[:80]!r})")
    return sha


@check("guest.target_template_runs_current_agent", "template", cost="heavy")
def target_template_runs_current_agent(ctx):
    """A sandbox from the target's template (the default, pt-base, on dev/prod) runs the same
    in-VM agent as one from a template built this run, i.e. the agent the hosts ship now."""
    tid, _ = shared_template(ctx)
    fresh, _ = ctx.create(template=tid)
    ctx.wait_state(fresh, {"running"}, 180)
    default, _ = ctx.create()
    ctx.wait_state(default, {"running"}, 180)
    want, got = _agent_sha(ctx, fresh), _agent_sha(ctx, default)
    ctx.metric("agent_fresh_build", want[:12])
    ctx.metric("agent_target_template", got[:12])
    if got != want:
        raise Fail(f"template {ctx.t.template!r} boots in-VM agent {got[:12]}, a template built now boots {want[:12]}: "
                   "guest fixes that shipped have not reached it (the host does not boot guests on its own agent, "
                   "PT_PLATFORM_AGENT, and the template was built before them)")
