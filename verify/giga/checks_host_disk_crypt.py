"""Encryption at rest on the target's sandbox hosts (docs/internal/host-disk-encryption.md).

A host installed with PT_DATA_CRYPT=1 claims encryption at rest. Every such host of the
target is held to the whole contract, infra/scripts/setup-data-crypt.sh check:
  - the data dir is on the LUKS2 mapper, with TPM2-only keyslots and no_read_workqueue;
  - disk swap is re-keyed at every boot;
  - /tmp, /var/tmp and the journal are on the volume;
  - kdump is off, and the agent is guarded.
A host installed without the switch must carry none of the encrypted layout's pieces: the
switch off changes nothing. Read-only. Needs host access (the lane, the bench); skips
without it.
"""
from __future__ import annotations

import gutil
from core import Fail, Skip, check

# Runs on each host as the ssh user; sudo -n for the root-only reads (host.env is 0600).
PROBE = r"""
if sudo -n grep -qx 'PT_DATA_CRYPT=1' /etc/platinum/host.env 2>/dev/null || [ -e /dev/disk/by-label/pt-data-luks ]; then
  echo MODE=crypt
  if [ -f /opt/platinum/infra/scripts/setup-data-crypt.sh ]; then
    sudo -n bash /opt/platinum/infra/scripts/setup-data-crypt.sh check 2>&1; echo "RC=$?"
  else
    echo "RC=no-script"
  fi
else
  echo MODE=plain
  for f in /etc/systemd/system/platinum-host-agent.service.d/10-data-crypt.conf /dev/mapper/ptdata; do
    [ -e "$f" ] && echo "STRAY=$f"
  done
  grep -qs 'setup-data-crypt.sh' /etc/systemd/system/tmp.mount /etc/systemd/system/var-tmp.mount && echo "STRAY=tmp.mount/var-tmp.mount"
  echo RC=0
fi
"""


def judge(outputs: dict[str, str]) -> tuple[list[str], list[str]]:
    """(problems, notes) from each host's probe output. A host that printed no MODE line did
    not answer."""
    problems, notes = [], []
    for host, out in outputs.items():
        lines = [ln.strip() for ln in (out or "").splitlines() if ln.strip()]
        mode = next((ln.split("=", 1)[1] for ln in lines if ln.startswith("MODE=")), None)
        rc = next((ln.split("=", 1)[1] for ln in lines if ln.startswith("RC=")), None)
        if mode is None:
            problems.append(f"{host}: no answer to the probe")
        elif mode == "crypt":
            if rc != "0":
                fails = [ln[len("FAIL "):] for ln in lines if ln.startswith("FAIL ")]
                problems.append(f"{host}: claims encryption at rest but its contract fails (rc={rc}): "
                                + ("; ".join(fails) if fails else "no check output"))
            else:
                notes.append(f"{host}: encrypted, contract holds")
        else:
            strays = [ln.split("=", 1)[1] for ln in lines if ln.startswith("STRAY=")]
            if strays:
                problems.append(f"{host}: installed without PT_DATA_CRYPT yet carries {', '.join(strays)}")
            else:
                notes.append(f"{host}: not encrypted, untouched")
    return problems, notes


@check("hosts.data_crypt_contract", "hosts", kind="correctness", cost="light")
def data_crypt_contract(ctx):
    """Every host that claims encryption at rest meets setup-data-crypt.sh check; every host
    without it carries none of its pieces."""
    hosts = gutil.target_hosts(ctx)
    if not hosts:
        raise Skip("no host access (meta.hosts_ssh / meta.host_ssh / TWIN_HOST): host-side check")
    outputs = {}
    for host, key in hosts:
        try:
            outputs[host] = gutil._ssh(host, key, PROBE, 90).stdout
        except Exception as e:  # noqa: BLE001 — a timeout is "no answer", judged below
            outputs[host] = ""
            ctx.note(f"{host}: probe failed: {e}")
    if not any("MODE=" in (o or "") for o in outputs.values()):
        raise Skip("no host answered the probe (ssh)")
    problems, notes = judge(outputs)
    for n in notes:
        ctx.note(n)
    ctx.metric("hosts_encrypted", sum(1 for n in notes if n.endswith("contract holds")))
    if problems:
        raise Fail(" | ".join(problems))
