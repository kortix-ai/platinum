"""A host offers GPUs only where a GPU VM's hypervisor gets a uid of its own (hosts/host-agent/cmd/host-agent/gpu.go,
checkGPULaunch).

A host reports its GPUs one by one when it registers, each with a state. The check reads that from the operator's host
list and holds every GPU host to it: what it offers (gpu_total) is no more than the GPUs that are not quarantined, a
quarantined one says why, and a host that has no uid per VM offers none and names the setting to change. The host list
does not say how a host is set up, so a target that has such a host names it (meta.gpu_hosts_without_own_uid).

On a target without GPU hosts nothing is proven, and the check says so in a note and in the metric gpu_hosts. It needs
the operator key (meta.admin_key_file) to see hosts.
"""
from __future__ import annotations

import os

from core import Fail, Skip, check

NEEDS_OWN_UID = "GPUs need PT_CH_UID_PER_VM=1 in host.env"


def offer_problems(hosts, without_own_uid):
    """What is wrong with the GPU offer of these hosts, one line each."""
    out = []
    for h in hosts:
        gpus = (h.get("metadata") or {}).get("gpus") or []
        offered, name = int(h.get("gpu_total") or 0), h.get("id")
        usable = [g for g in gpus if g.get("state") != "quarantined"]
        if gpus and offered > len(usable):
            out.append(f"{name} offers {offered} GPUs and has {len(usable)} usable")
        silent = [g.get("bdf") for g in gpus if g.get("state") == "quarantined" and not g.get("why")]
        if silent:
            out.append(f"{name} does not say why {silent} are quarantined")
        if name in without_own_uid:
            if offered:
                out.append(f"{name} offers {offered} GPUs without a uid per VM")
            if not gpus or not all(NEEDS_OWN_UID in str(g.get("why")) for g in gpus):
                out.append(f"{name} does not name PT_CH_UID_PER_VM as what its GPUs need")
    return out


@check("hosts.gpu_offer_needs_own_uid", "hosts", kind="correctness", cost="light")
def gpu_offer_needs_own_uid(ctx):
    """No host offers a GPU it has quarantined, and one without a uid per VM offers none and says what to set."""
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        raise Skip("needs the operator key (meta.admin_key_file) to see hosts")
    with open(os.path.expanduser(p)) as f:
        admin = f.read().strip()
    code, b, _ = ctx.req("GET", "/v1/admin/hosts", timeout=30, headers={"Authorization": f"Bearer {admin}"})
    rows = b.get("rows") if isinstance(b, dict) else b
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"GET /v1/admin/hosts -> {code}: {str(b)[:160]}")
    gpu = [h for h in rows if int(h.get("gpu_total") or 0) > 0 or (h.get("metadata") or {}).get("gpus")]
    named = set(ctx.t.meta.get("gpu_hosts_without_own_uid") or ())
    missing = named - {h.get("id") for h in gpu}
    ctx.metric("gpu_hosts", len(gpu))
    ctx.metric("gpus_offered", sum(int(h.get("gpu_total") or 0) for h in gpu))
    if missing:
        raise Fail(f"meta.gpu_hosts_without_own_uid names hosts that report no GPU: {sorted(missing)}")
    problems = offer_problems(gpu, named)
    if problems:
        raise Fail("; ".join(problems))
    if not gpu:
        ctx.note("no GPU host on this target: nothing about the offer is proven")
    elif not named:
        ctx.note("every GPU host here is taken to have a uid per VM: only that offers match the reports")
