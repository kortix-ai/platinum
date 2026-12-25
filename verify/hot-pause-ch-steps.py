"""The hypervisor steps of a pause and a resume, timed on a real KVM guest (stock cloud-hypervisor).

What a hot pause (apps/api/src/hotPause.ts, hosts/host-agent hot_pause.go) replaces on the host, and with
what. Runs as root inside a container that has /dev/kvm. One 1 vCPU / 1 GiB guest (busybox initramfs, 256 MiB
of its RAM written with random bytes so a memory image has something to save), then n cycles of each:

  hot:    ch-remote pause; ch-remote resume                       (a hot pause and a resume in its window)
  today:  ch-remote pause; ch-remote snapshot; kill               (the core of today's stop)
          cloud-hypervisor --restore; ch-remote resume            (the core of today's resume)

Prints one JSON line per cycle and p50/p90 per step. Not the fleet's patched hypervisor, its disks or
its restore mode: the hypervisor steps only, on whatever machine runs it.

  W=$HOME/.cache/hp-ch/work; mkdir -p $W/bin
  # cloud-hypervisor-static and ch-remote-static (cloud-hypervisor v55.0 release),
  # vmlinux-x86_64 (cloud-hypervisor/linux ch-release-v7.2.8-20261209) into $W/bin
  cp verify/hot-pause-ch-steps.py $W/bench.py
  docker run --rm --device /dev/kvm -v $W:/w python:3.12-alpine \\
    sh -c 'apk add --no-cache busybox-static cpio >/dev/null && python3 -I /w/bench.py 12'
"""
import json
import os
import shutil
import statistics
import subprocess
import sys
import time

W = "/w"
CH = f"{W}/bin/cloud-hypervisor-static"
CHR = f"{W}/bin/ch-remote-static"
SOCK = f"{W}/api.sock"
N = int(sys.argv[1]) if len(sys.argv) > 1 else 12


def sh(*a, **kw):
    return subprocess.run(list(a), check=True, capture_output=True, **kw)


def initramfs():
    root = f"{W}/rootfs"
    shutil.rmtree(root, ignore_errors=True)
    for d in ("bin", "proc", "sys", "dev", "tmp"):
        os.makedirs(f"{root}/{d}", exist_ok=True)
    shutil.copy("/bin/busybox.static", f"{root}/bin/busybox")
    with open(f"{root}/init", "w") as f:
        f.write("#!/bin/busybox sh\n"
                "/bin/busybox mount -t proc proc /proc\n"
                "/bin/busybox mount -t devtmpfs dev /dev\n"
                "/bin/busybox mount -t tmpfs -o size=900m tmpfs /tmp\n"
                "/bin/busybox dd if=/dev/urandom of=/tmp/fill bs=1M count=256 2>/dev/null\n"
                "echo READY > /dev/ttyS0\n"
                "i=0; while :; do i=$((i+1)); echo $i > /tmp/cnt; /bin/busybox sleep 0.1; done\n")
    os.chmod(f"{root}/init", 0o755)
    sh("sh", "-c", f"cd {root} && find . | cpio -o -H newc 2>/dev/null | gzip > {W}/initrd.gz")


def ms(f):
    t = time.monotonic()
    f()
    return (time.monotonic() - t) * 1000


def chr_(*a):
    sh(CHR, "--api-socket", SOCK, *a)


def wait_api(timeout=20):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if os.path.exists(SOCK) and subprocess.run([CHR, "--api-socket", SOCK, "info"], capture_output=True).returncode == 0:
            return
        time.sleep(0.002)
    raise SystemExit("cloud-hypervisor API did not answer")


def boot():
    for p in (SOCK, f"{W}/serial.log"):
        if os.path.exists(p):
            os.remove(p)
    proc = subprocess.Popen([CH, "--api-socket", SOCK, "--kernel", f"{W}/bin/vmlinux-x86_64", "--initramfs", f"{W}/initrd.gz",
                             "--cmdline", "console=ttyS0 rdinit=/init quiet", "--cpus", "boot=1", "--memory", "size=1024M",
                             "--serial", f"file={W}/serial.log", "--console", "off"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    end = time.monotonic() + 60
    while time.monotonic() < end:
        if os.path.exists(f"{W}/serial.log") and "READY" in open(f"{W}/serial.log", errors="replace").read():
            return proc
        time.sleep(0.1)
    raise SystemExit("guest did not come up")


def restore():
    if os.path.exists(SOCK):
        os.remove(SOCK)
    proc = subprocess.Popen([CH, "--api-socket", SOCK, "--restore", f"source_url=file://{W}/snap"],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    wait_api()
    chr_("resume")
    return proc


def stat(xs):
    xs = sorted(xs)
    return {"n": len(xs), "p50": round(statistics.median(xs), 1), "p90": round(xs[min(len(xs) - 1, round(0.9 * (len(xs) - 1)))], 1),
            "min": round(xs[0], 1), "max": round(xs[-1], 1)}


def main():
    initramfs()
    proc = boot()
    out = {"hot_pause": [], "hot_resume": [], "today_stop": [], "today_resume": []}
    for i in range(N):
        out["hot_pause"].append(ms(lambda: chr_("pause")))
        time.sleep(0.05)
        out["hot_resume"].append(ms(lambda: chr_("resume")))
        time.sleep(0.3)
    for i in range(N):
        snap = f"{W}/snap"

        def stop():
            shutil.rmtree(snap, ignore_errors=True)
            os.makedirs(snap)
            chr_("pause")
            chr_("snapshot", f"file://{snap}")
            proc.terminate()
            proc.wait()
        out["today_stop"].append(ms(stop))
        t = time.monotonic()
        proc = restore()
        out["today_resume"].append((time.monotonic() - t) * 1000)
        time.sleep(0.3)
        print(json.dumps({"i": i, "today_stop_ms": round(out["today_stop"][-1], 1), "today_resume_ms": round(out["today_resume"][-1], 1)}), flush=True)
    proc.terminate()
    proc.wait()
    print(json.dumps({k: stat(v) for k, v in out.items()}), flush=True)
    print(json.dumps({k: [round(x, 1) for x in v] for k, v in out.items()}), flush=True)


if __name__ == "__main__":
    main()
