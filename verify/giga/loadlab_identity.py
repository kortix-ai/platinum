"""Observed endpoint/runtime identity; never a continuous or fleet-wide attestation."""
from __future__ import annotations

import concurrent.futures as futures
import hashlib
import json
import math
import re
import subprocess
import time

import loadkit


_HEX = re.compile(r"^[0-9a-f]{64}$")
_BUILD = re.compile(r"^(?:git:[0-9a-f]{12,40}|sha256:[0-9a-f]{64})$")
_FIELDS = ("boot_id", "kernel_release", "agent_invocation_id", "agent_main_pid",
           "agent_executable_stat", "agent_executable_sha256")
_SCOPE = ("Configured hosts and one control-plane manifest endpoint, observed before and after "
          "measurement; equality is not continuous, fleet-wide or cryptographic attestation.")

# Only the host-agent's executable/metadata are read, never CH cmdline or wedged proc payloads.
# A generation+stat match can reuse the previous digest, avoiding a binary hash on every tick.
_HOST = r'''
set -eu
boot=$(timeout 2 cat /proc/sys/kernel/random/boot_id)
kernel=$(uname -r)
props=$(timeout 3 systemctl show platinum-host-agent.service -p MainPID -p InvocationID)
pid=$(printf '%s\n' "$props" | awk -F= '$1=="MainPID"{print $2}')
inv=$(printf '%s\n' "$props" | awk -F= '$1=="InvocationID"{print $2}')
case "$pid" in ''|*[!0-9]*|0) exit 2;; esac
[ -n "$inv" ] || exit 2
st=$(sudo -n timeout 3 stat -Lc '%d:%i:%s:%y:%z' "/proc/$pid/exe")
generation=$(printf '%s\n' "$boot" "$kernel" "$inv" "$pid" "$st" | sha256sum)
generation=${generation%% *}
if [ "$generation" = "$previous_generation" ] && [ -n "$previous_sha" ]; then
  digest=$previous_sha
else
  digest=$(sudo -n timeout 5 sha256sum "/proc/$pid/exe")
  digest=${digest%% *}
fi
props_after=$(timeout 3 systemctl show platinum-host-agent.service -p MainPID -p InvocationID)
st_after=$(sudo -n timeout 3 stat -Lc '%d:%i:%s:%y:%z' "/proc/$pid/exe")
[ "$props" = "$props_after" ] && [ "$st" = "$st_after" ] || exit 3
printf 'boot_id=%s\nkernel_release=%s\nagent_invocation_id=%s\nagent_main_pid=%s\nagent_executable_stat=%s\nagent_executable_sha256=%s\ngeneration_key=%s\n' "$boot" "$kernel" "$inv" "$pid" "$st" "$digest" "$generation"
'''


def _host_record(values):
    if not isinstance(values, dict) or values.get("error"):
        return None
    result = {}
    for name in _FIELDS:
        value = values.get(name)
        if name == "agent_main_pid":
            if isinstance(value, str) and value.isdecimal():
                value = int(value)
            if type(value) is not int or value <= 0:
                return None
        elif not isinstance(value, str) or not value.strip():
            return None
        result[name] = value
    if not _HEX.fullmatch(result["agent_executable_sha256"]):
        return None
    if not re.fullmatch(r"[0-9a-f]{32}", result["agent_invocation_id"]):
        return None
    if not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", result["boot_id"]):
        return None
    return result


def canonical(snapshot):
    """Only complete recorded identities qualify; timestamps/errors never become identity."""
    if not isinstance(snapshot, dict) or type(snapshot.get("schema_version")) is not int or snapshot["schema_version"] != 1:
        return None
    build = snapshot.get("control_plane_version")
    hosts = snapshot.get("hosts")
    if not isinstance(build, str) or not _BUILD.fullmatch(build) or not isinstance(hosts, dict) or not hosts:
        return None
    if any(not isinstance(host, str) or not host for host in hosts):
        return None
    result = {}
    for host, values in sorted(hosts.items()):
        record = _host_record(values)
        if not isinstance(host, str) or not host or record is None:
            return None
        result[host] = record
    if snapshot.get("errors"):
        return None
    return {"control_plane_version": build, "hosts": result}


def names_source(version, sha):
    """Whether a control plane's served version names exactly this commit (40 hex).

    Deployed CPs serve git:<first 12 hex>: deploy stamps PT_SOURCE_VERSION that way, and the CP-served
    host installer accepts a bundle only when its host-agent stamp (git:<12 hex>) equals it, so a lane
    that serves all 40 cannot install a host. A lane set by hand may still serve all 40. Any other
    value, a shorter or longer prefix, or none names nothing.
    """
    return (isinstance(version, str) and isinstance(sha, str) and re.fullmatch(r"[0-9a-f]{40}", sha) is not None
            and version in ("git:" + sha, "git:" + sha[:12]))


def signature(snapshot):
    observed = canonical(snapshot)
    if observed is None:
        return None
    return "sha256:" + hashlib.sha256(json.dumps(observed, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def stability(before, after):
    """Known changes survive incomplete collection; missing identity is never called stable."""
    changes = []
    left, right = before if isinstance(before, dict) else {}, after if isinstance(after, dict) else {}
    a, b = left.get("control_plane_version"), right.get("control_plane_version")
    if a and b and a != b:
        changes.append("control_plane_version")
    ah, bh = left.get("hosts"), right.get("hosts")
    if isinstance(ah, dict) and isinstance(bh, dict):
        if set(ah) != set(bh):
            changes.append("host_set")
        for host in sorted(host for host in set(ah) & set(bh) if isinstance(host, str)):
            av, bv = ah[host], bh[host]
            if not isinstance(av, dict) or not isinstance(bv, dict):
                continue
            for field in _FIELDS:
                if av.get(field) is not None and bv.get(field) is not None and av[field] != bv[field]:
                    changes.append(f"{host}:{field}")
    a_sig, b_sig = signature(left), signature(right)
    complete = a_sig is not None and b_sig is not None
    stable = False if changes else True if complete and a_sig == b_sig else None
    return {"schema_version": 1, "availability": "observed" if complete else "unavailable",
            "stable": stable, "signature": a_sig if stable is True else None,
            "changes": changes, "scope": _SCOPE, "before": before, "after": after}


def observe(ctx, previous=None):
    """Read existing target-authorized metadata only, outside the measurement window."""
    result = {"schema_version": 1, "observed_at": time.time(), "completed_at": None,
              "control_plane_version": None, "hosts": {}, "errors": [], "scope": _SCOPE}
    try:
        code, body, _ = ctx.req("GET", "/", timeout=10, retry_429=False, retry_503=False)
        if code == 200 and isinstance(body, dict):
            result["control_plane_version"] = body.get("sourceVersion")
        if not result["control_plane_version"]:
            result["errors"].append("control-plane manifest identity unavailable")
    except Exception:
        result["errors"].append("control-plane manifest identity unavailable")
    targets = loadkit.host_targets(ctx)
    if not targets:
        result["errors"].append("no configured host identity access")
        result["completed_at"] = time.time()
        return result
    names = [host.split("@")[-1] for host, _key in targets]
    if len(set(names)) != len(names):
        result["errors"].append("duplicate configured host identity")
        result["completed_at"] = time.time()
        return result
    prior_hosts = (previous or {}).get("hosts") or {}

    def one(target):
        host, key = target
        name = host.split("@")[-1]
        prior = prior_hosts.get(name) or {}
        generation, digest = prior.get("generation_key", ""), prior.get("agent_executable_sha256", "")
        if not isinstance(generation, str) or not _HEX.fullmatch(generation):
            generation = ""
        if not isinstance(digest, str) or not _HEX.fullmatch(digest):
            digest = ""
        script = f"previous_generation='{generation}'\nprevious_sha='{digest}'\n" + _HOST
        try:
            response = subprocess.run(["ssh", "-i", key, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, "sh -s"],
                                      input=script, capture_output=True, text=True, timeout=35)
            values = dict(line.split("=", 1) for line in response.stdout.splitlines() if "=" in line)
            record = _host_record(values) if response.returncode == 0 else None
            if record is None:
                return name, {"error": "host runtime identity unavailable"}
            record["generation_key"] = values.get("generation_key")
            return name, record
        except Exception:
            return name, {"error": "host runtime identity unavailable"}

    with futures.ThreadPoolExecutor(max_workers=len(targets)) as executor:
        for name, record in executor.map(one, targets):
            result["hosts"][name] = record
            if record.get("error"):
                result["errors"].append(f"{name}: host runtime identity unavailable")
    result["completed_at"] = time.time()
    return result


def bound_signature(source, start, end):
    """Require complete snapshots whose capture intervals enclose the measured window."""
    observation = source.get("product_observation") if isinstance(source, dict) else None
    if not isinstance(observation, dict):
        return None, "missing_runtime_identity"
    before, after = observation.get("before"), observation.get("after")
    observed = stability(before, after)
    if observed["changes"]:
        return None, "runtime_identity_changed"
    if observed["stable"] is not True:
        return None, "runtime_identity_unproven"
    identity, served = source.get("product_identity"), before.get("control_plane_version")
    if identity != served and not (isinstance(identity, str) and identity.startswith("git:")
                                   and names_source(served, identity[4:])):
        return None, "runtime_identity_unbound"
    times = (start, end, before.get("observed_at"), before.get("completed_at"),
             after.get("observed_at"), after.get("completed_at"))
    if any(isinstance(t, bool) or not isinstance(t, (int, float)) or not math.isfinite(t) or t < 0 for t in times):
        return None, "identity_interval_unproven"
    if not (times[2] <= times[3] <= start < end <= times[4] <= times[5]):
        return None, "identity_interval_unproven"
    return observed["signature"], None
