#!/usr/bin/env python3
"""The POST /v1/templates/from-spec body of a node:22 + Docker stateful template, with the
docker daemon started at boot (today's node22-us recipe) or on its first client (--on-demand).

    python3 infra/templates/docker-on-demand/spec.py --name node22-us-lean --region us-east --on-demand

Both recipes install the same packages as node22-us (prod us-east, the platform default template
of the benchmark orgs). They differ only in what runs when the capture is taken:

  boot (default)  entrypoint `dockerd`, captured once `docker info` answers: dockerd and
                  containerd are in the memory image, and every restore copies them.
  --on-demand     entrypoint pt-on-demand (this directory), captured once the socket exists:
                  the image holds a waiting perl instead, and each sandbox's first docker
                  command starts dockerd (and its containerd) from there.

WARM is the page-cache warm command for templates.page_cache_warm (apps/api/src/config.ts) to pair
with the on-demand recipe: node22-us's own (sync, drop the cache, node -v), with the zero-touch
of free RAM widened from 64 MiB to all of it (capped at 2 GiB for burst-RAM captures), so the
free pages the build left dirty become holes too (flags.template_zero_holes).
"""
import argparse
import base64
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
PACKAGES = ["iptables", "docker.io", "fuse-overlayfs", "fuse3", "openssl", "git", "curl", "xz-utils",
            "iproute2", "util-linux", "ca-certificates"]
SOCKET = "/var/run/docker.sock"
BOOT_ENTRYPOINT = "dockerd >/var/log/dockerd.log 2>&1"
# br_netfilter is loaded at boot, as dockerd at boot loads it: a Docker preflight that reads the modules before its
# first docker command (the os-capabilities bench) warned "br_netfilter not loaded" without it (99.23 instead of 100,
# prod 2026-12-27). It costs ~0.5 MiB (bridge, stp, llc).
# The pid files of a dockerd from an earlier boot go first (as docker:dind does): /run is on the disk, and dockerd
# 20.10 refuses a pid file whose PID is alive, which after a cold restart can be the activator's own PID.
ON_DEMAND_ENTRYPOINT = ("modprobe br_netfilter 2>/dev/null; "
                        "rm -f /var/run/docker.pid /var/run/docker/containerd/containerd.pid; "
                        f"exec /usr/local/bin/pt-on-demand --socket {SOCKET} --group docker -- "
                        "dockerd -H fd:// >/var/log/dockerd.log 2>&1")
BOOT_CONDITION = {"cmd": "docker info >/dev/null 2>&1", "timeoutSec": 300}
# The socket, never `docker info`: a client would start the daemon before the capture.
ON_DEMAND_CONDITION = {"cmd": f"test -S {SOCKET}", "timeoutSec": 300}
# The zero-touch is one dd whose buffer is the free RAM: read from /dev/zero, it touches every page, and the
# pages go back to the free lists zeroed when dd exits. Nothing outlives dd: a tmpfs file would stay if the
# filler were killed, and a builder captured with its RAM held by a file hangs every restore of it (prod
# 2026-12-27, the first node22-us-lean capture). dd is the OOM killer's first choice (oom_score_adj 1000),
# never invm-agent, and leaves 128 MiB free, watermarks included (~50 MiB above the high one in a 1 GiB guest).
# It needs flags.template_zero_holes (on in prod since 2026-12-15) or the org's templateZeroHoles: without the
# punch, every page it touched is written into the image, ~700 MiB more in a 1 GiB guest instead of ~20 less.
WARM = ("sync; echo 3 > /proc/sys/vm/drop_caches; "
        "z=$(awk '/^MemFree:/{m=int($2/1024)-128; if (m>2048) m=2048; if (m<0) m=0; print m}' /proc/meminfo); "
        "[ \"$z\" -gt 0 ] && sh -c 'echo 1000 > /proc/self/oom_score_adj; "
        "exec dd if=/dev/zero of=/dev/null bs=\"$1\"M count=1 iflag=fullblock 2>/dev/null' _ \"$z\"; "
        "node -v >/dev/null")


def spec(name: str, region: str | None, on_demand: bool) -> dict:
    steps = [{"op": "apt", "packages": PACKAGES}, {"op": "kernel_modules", "profile": "container"}]
    if on_demand:
        with open(os.path.join(HERE, "pt-on-demand"), "rb") as f:
            steps.append({"op": "copy", "content_b64": base64.b64encode(f.read()).decode(),
                          "dst": "/usr/local/bin/pt-on-demand", "mode": "0755"})
    body = {
        "name": name, "base_image": "docker.io/library/node:22", "steps": steps, "size_mb": 20480,
        "default_cpu": 1, "default_ram_mb": 1024, "default_disk_gb": 20, "capture": "stateful",
        "entrypoint": ON_DEMAND_ENTRYPOINT if on_demand else BOOT_ENTRYPOINT,
        "capture_condition": ON_DEMAND_CONDITION if on_demand else BOOT_CONDITION,
    }
    if region:
        body["region"] = region
    return body


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("--name", required=True)
    p.add_argument("--region")
    p.add_argument("--on-demand", action="store_true", help="dockerd starts on its first client, not at boot")
    p.add_argument("--warm", action="store_true", help="print the page-cache warm command instead")
    a = p.parse_args()
    print(WARM if a.warm else json.dumps(spec(a.name, a.region, a.on_demand)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
