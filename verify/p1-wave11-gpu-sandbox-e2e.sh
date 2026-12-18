#!/usr/bin/env bash
# GPU sandboxes, end to end, against a live control plane and a real GPU host.
#
# Proves: a create gets a whole device; nvidia-smi and a CUDA job work in the
# guest; what cannot work is refused; stop/start gives the GPU back and claims
# one again with the disk intact; one tenant's GPU memory never reaches the
# next; an agent restart and a kill -9 of the hypervisor neither leak nor
# double-assign a device; GPU time is in usage.
#
# On a host without an NVIDIA device (a rig with any other display-class PCI
# device) the NVIDIA steps are SKIPPED and say so. A skip is not a pass.
#
# Required:
#   PT_API_URL    the control plane
#   PT_API_KEY    an API key (or the admin token) whose org has GPU access.
#                 The GPUs it can reach must be idle: the script takes them all.
#   PT_GPU_TPL    a template with python3, and for an NVIDIA GPU its driver
#                 (infra/templates/cuda)
# Optional:
#   PT_GPU_HOST   a command prefix that runs a shell string as root on the GPU
#                 host ("ssh root@gpu-1", or "bash -c" on the host itself).
#                 Without it the restart and kill -9 steps are skipped.
#   PT_GPU_CPU / PT_GPU_RAM_MB / PT_GPU_DISK_GB   sandbox size (4 / 16384 / 40)
set -uo pipefail
: "${PT_API_URL:?}" "${PT_API_KEY:?}" "${PT_GPU_TPL:?}"
CPU="${PT_GPU_CPU:-4}" RAM="${PT_GPU_RAM_MB:-16384}" DISK="${PT_GPU_DISK_GB:-40}"

PASS=0 FAIL=0 SKIP=0 MADE=() BODY='' CODE=''
ok()   { PASS=$((PASS+1)); printf '  \033[32m✓\033[0m %s\n' "$*"; }
nok()  { FAIL=$((FAIL+1)); printf '  \033[31m✗\033[0m %s\n' "$*"; }
skip() { SKIP=$((SKIP+1)); printf '  \033[33m-\033[0m SKIPPED: %s\n' "$*"; }
hr()   { printf '\n\033[1m── %s\033[0m\n' "$*"; }
check() { local what=$1; shift; if "$@"; then ok "$what"; else nok "$what"; fi; }

# The key goes through a config on stdin, never an argument. Sets BODY and CODE.
api() {
  local out
  out=$(printf 'header = "Authorization: Bearer %s"\n' "$PT_API_KEY" |
    curl -sS -K - -m 900 -X "$1" -H 'Content-Type: application/json' ${3:+-d "$3"} -w '\n%{http_code}' "$PT_API_URL$2")
  CODE=${out##*$'\n'} BODY=${out%$'\n'*}
}
j() { python3 -c 'import json,sys
v=json.load(sys.stdin)
for k in sys.argv[1].split("."): v=v.get(k) if isinstance(v,dict) else None
print("" if v is None else v)' "$1" <<<"$BODY"; }
create() { # gpus → SBX, state in BODY
  api POST '/v1/sandboxes?wait_for_state=running&wait_timeout_ms=600000' \
    "{\"template\":\"$PT_GPU_TPL\",\"cpu\":$CPU,\"ram_mb\":$RAM,\"disk_gb\":$DISK,\"gpus\":$1}"
  SBX=$(j id); [ -n "$SBX" ] && MADE+=("$SBX"); [ "$(state)" = running ]
}
state() { [ -n "${SBX:-}" ] || return; api GET "/v1/sandboxes/$SBX"; j state; }
wait_state() { for _ in $(seq "${2:-180}"); do [ "$(state)" = "$1" ] && return 0; sleep 1; done; return 1; }
refused_create() { # one more GPU than there are: CODE and resource say why not
  api POST /v1/sandboxes "{\"template\":\"$PT_GPU_TPL\",\"cpu\":$CPU,\"ram_mb\":$RAM,\"disk_gb\":$DISK,\"gpus\":1}"
  local id; id=$(j id); [ -z "$id" ] || MADE+=("$id")
}
remove() { api DELETE "/v1/sandboxes/$1"; }
free_gpus() { api GET /v1/gpu/capacity; j gpuFree; }
wait_free() { for _ in $(seq 180); do [ "$(free_gpus)" = "$1" ] && return 0; sleep 1; done; return 1; }
# Run python in the guest; its stdout is the result. A failure prints its stderr.
guest_py() {
  local body
  body=$(python3 -c 'import json,sys; print(json.dumps({"cmd":["python3","-c",sys.stdin.read()]+sys.argv[1:],"timeout_ms":300000}))' "$@")
  api POST "/v1/sandboxes/$SBX/exec" "$body"
  python3 -c 'import json,sys
d=json.load(sys.stdin); r=d.get("result") or d
sys.stdout.write(r.get("stdout") or ""); sys.stderr.write(r.get("stderr") or "")
sys.exit(r.get("exit_code") or 0)' <<<"$BODY"
}
on_host() { $PT_GPU_HOST "$1"; }
trap 'hr cleanup; for s in "${MADE[@]}"; do remove "$s"; done' EXIT

# What the guest sees: "vendor:device" per display-class PCI device.
read -r -d '' SEE <<'PY'
import glob
r = lambda p: open(p).read().strip()
print(" ".join(sorted(r(d + "/vendor")[2:] + ":" + r(d + "/device")[2:]
      for d in glob.glob("/sys/bus/pci/devices/*") if r(d + "/class").startswith("0x03"))))
PY

# CUDA without any framework: allocate, fill on the GPU, copy back, compare.
read -r -d '' CUDA <<'PY'
import ctypes as C
L = C.CDLL("libcuda.so.1")
def ck(n, *a):
    e = getattr(L, n)(*a)
    if e: raise SystemExit(f"{n} failed: CUDA error {e}")
ck("cuInit", 0); n = C.c_int(); ck("cuDeviceGetCount", C.byref(n))
for i in range(n.value):
    d, ctx, p, name = C.c_int(), C.c_void_p(), C.c_ulonglong(), C.create_string_buffer(96)
    ck("cuDeviceGet", C.byref(d), i); ck("cuDeviceGetName", name, 96, d)
    ck("cuCtxCreate_v2", C.byref(ctx), 0, d)
    words = 64 << 20
    ck("cuMemAlloc_v2", C.byref(p), C.c_size_t(words * 4))
    ck("cuMemsetD32_v2", p, C.c_uint(0xC0FFEE00 + i), C.c_size_t(words))
    out = (C.c_uint * 1024)()
    ck("cuMemcpyDtoH_v2", out, C.c_ulonglong(p.value + (words - 1024) * 4), C.c_size_t(4096))
    assert set(out) == {0xC0FFEE00 + i}, "memory read back wrong"
    print(f"cuda {i}: {name.value.decode()}: 256 MiB filled on the GPU and read back")
try: import torch
except ImportError: print("torch: not in this template")
else:
    a = torch.rand(2048, 2048, device="cuda"); s = (a @ a).sum().item()
    print("torch:", torch.__version__, "matmul ok" if s > 0 else "matmul WRONG")
PY

# Raw device memory, past any driver: "write" plants a pattern, "read" looks for
# it. NVIDIA: the 1 MiB PRAMIN window in BAR0, moved over the whole memory by the
# window register (another one from Hopper on). Others: BAR0 is the memory.
# Prints FOUND n/m, or UNREADABLE when the probe cannot prove anything.
read -r -d '' VRAM <<'PY'
import glob, mmap, os, struct, subprocess, sys
mode, PAT, hits, spots, seen = sys.argv[1], b"PT-TENANT-SECRET", 0, 0, False
r = lambda p: open(p).read().strip()
for m in ("nvidia_drm", "nvidia_modeset", "nvidia_uvm", "nvidia"):
    subprocess.run(["rmmod", m], stderr=subprocess.DEVNULL)
for dev in sorted(glob.glob("/sys/bus/pci/devices/*")):
    if not r(dev + "/class").startswith("0x03"): continue
    if os.path.exists(dev + "/driver"): open(dev + "/driver/unbind", "w").write(os.path.basename(dev))
    cfg = os.open(dev + "/config", os.O_RDWR)  # memory space on
    os.pwrite(cfg, struct.pack("<H", struct.unpack("<H", os.pread(cfg, 2, 4))[0] | 2), 4)
    bar = mmap.mmap(os.open(dev + "/resource0", os.O_RDWR | os.O_SYNC), 0 if r(dev + "/vendor") != "0x10de" else 16 << 20)
    rd = lambda o: struct.unpack("<I", bar[o:o + 4])[0]
    def wr(o, v): bar[o:o + 4] = struct.pack("<I", v)
    if r(dev + "/vendor") == "0x10de":
        arch, size = (rd(0) >> 20) & 0x1ff, 0
        win = 0x10fd40 if arch >= 0x180 else 0x1700
        size = int(sys.argv[2]) if len(sys.argv) > 2 else 8 << 30
        places = [(base, 0x700000) for base in range(256 << 20, size, 64 << 20)]
    else:
        win, places = None, [(None, o) for o in range(1 << 20, len(bar) - 4096, 1 << 20)]
    for base, off in places:
        if win: wr(win, base >> 16); rd(win)
        if mode == "write":
            for i in range(0, 16, 4): wr(off + i, struct.unpack("<I", PAT[i:i + 4])[0])
        got = b"".join(struct.pack("<I", rd(off + i)) for i in range(0, 16, 4))
        spots += 1; hits += got == PAT
        seen = seen or got not in (b"\xff" * 16,) and got[2:4] not in (b"\xd0\xba", b"\xdf\xba", b"\xad\xba")
print(f"FOUND {hits}/{spots}" if seen else "UNREADABLE")
PY

hr "1. the cluster has idle GPUs, and the count is honest"
api GET /v1/gpu/capacity; TOTAL=$(j gpuTotal); FREE=$(j gpuFree)
echo "  total=$TOTAL free=$FREE"
[ "${FREE:-0}" -ge 1 ] && [ "$FREE" = "$TOTAL" ] || { echo "need idle GPUs (free == total >= 1)"; exit 2; }

hr "2. a sandbox with one GPU"
t0=$(date +%s); create 1 || { nok "create: $BODY"; exit 1; }
ok "$SBX running after $(( $(date +%s) - t0 )) s"
A=$SBX; SEEN=$(guest_py <<<"$SEE"); echo "  guest sees: $SEEN"
check "exactly one GPU in the guest" [ "$(wc -w <<<"$SEEN")" = 1 ]
check "the cluster counts it" [ "$(free_gpus)" = $((TOTAL-1)) ]
NVIDIA=0; [[ $SEEN == 10de:* ]] && NVIDIA=1
nvidia_works() {
  [ $NVIDIA = 1 ] || { skip "nvidia-smi and CUDA $1: the device is $SEEN, not NVIDIA"; return; }
  local out
  if out=$(guest_py <<<'import subprocess; print(subprocess.run(["nvidia-smi","--query-gpu=name,memory.total,driver_version","--format=csv,noheader"],capture_output=True,text=True,check=True).stdout.strip())'); then ok "nvidia-smi $1: $out"; else nok "nvidia-smi $1"; fi
  if out=$(guest_py <<<"$CUDA"); then ok "CUDA $1"; sed 's/^/      /' <<<"$out"; else nok "CUDA $1"; fi
}
nvidia_works "after create"

hr "3. what needs a memory image is refused, and nothing changes"
for c in 'snapshot {}' 'fork {}' 'fork {"memory":true}' 'clone {}' 'restore {}' 'stop {"memory":"keep"}' "resize {\"cpu\":$((CPU+1))}"; do
  api POST "/v1/sandboxes/$A/${c%% *}" "${c#* }"
  check "$c → 409 gpu_unsupported (got $CODE $(j code))" [ "$CODE $(j code)" = "409 gpu_unsupported" ]
done
check "still running" [ "$(state)" = running ]

hr "4. stop gives the GPU back; start claims one and keeps the disk"
guest_py <<<'open("/root/kept","w").write("disk-ok"); import os; os.sync()'
api POST "/v1/sandboxes/$A/stop?wait_for_state=stopped&wait_timeout_ms=180000"
check "stopped" wait_state stopped
check "its GPU is free again" wait_free "$TOTAL"
api POST "/v1/sandboxes/$A/start?wait_for_state=running&wait_timeout_ms=300000"
check "started ($CODE)" wait_state running
check "the disk is intact" [ "$(guest_py <<<'print(open("/root/kept").read())')" = disk-ok ]
check "a GPU is attached again" [ "$(guest_py <<<"$SEE")" = "$SEEN" ]
nvidia_works "after stop/start"

hr "5. GPU memory does not survive into the next sandbox"
MEM=$([ $NVIDIA = 1 ] && guest_py <<<'import subprocess; print(int(subprocess.run(["nvidia-smi","--query-gpu=memory.total","--format=csv,noheader,nounits"],capture_output=True,text=True,check=True).stdout.split()[0])*1024*1024)')
remove "$A"; wait_free "$TOTAL" || nok "the GPU did not come back"
# Every GPU at once, so the second round surely gets the ones the first wrote to.
create "$TOTAL" || nok "create with $TOTAL GPUs: $BODY"; W=$SBX
check "all $TOTAL GPUs in one guest" [ "$(guest_py <<<"$SEE" | wc -w)" = "$TOTAL" ]
OUT=$(guest_py write ${MEM:-} <<<"$VRAM"); echo "  tenant A planted: $OUT"
refused_create
check "one more GPU → 503 for gpu (got $CODE $(j resource))" [ "$CODE $(j resource)" = "503 gpu" ]
if [[ $OUT =~ ^FOUND\ ([0-9]+)/([0-9]+)$ ]] && [ "${BASH_REMATCH[1]}" -gt 0 ]; then
  remove "$W"; wait_free "$TOTAL"; create "$TOTAL" || nok "second create: $BODY"
  OUT=$(guest_py read ${MEM:-} <<<"$VRAM"); echo "  tenant B found:   $OUT"
  case "$OUT" in
    "FOUND 0/"*) ok "nothing of tenant A's is left";;
    FOUND*) nok "tenant A's data reached tenant B: this host needs PT_GPU_SCRUB_CMD (DEPLOY.md, GPU support)";;
    *) nok "could not read the memory back: isolation NOT proven";;
  esac
else nok "could not plant a pattern ($OUT): isolation NOT proven"; fi
remove "$SBX"; check "all GPUs free" wait_free "$TOTAL"

hr "6. the host agent restarts under a live GPU sandbox"
if [ -z "${PT_GPU_HOST:-}" ]; then skip "PT_GPU_HOST is not set: agent restart and kill -9 not tested"; else
  create 1 || nok "create: $BODY"; A=$SBX
  dev() { on_host "tr '\\0' '\\n' < /proc/\$(pgrep -f '[c]loud-hypervisor.*$1/api.sock' | head -1)/cmdline | grep -o 'devices/[0-9a-f:.]*' | sort | tr '\\n' ' '"; }
  DEV=$(dev "$A"); echo "  holds $DEV"
  check "its hypervisor names a device" [ -n "$DEV" ]
  on_host 'systemctl restart platinum-host-agent'; sleep 20
  check "still running, same device" [ "$(state) $(dev "$A")" = "running $DEV" ]
  check "the guest still answers" [ "$(guest_py <<<"$SEE")" = "$SEEN" ]
  if [ "$TOTAL" -ge 2 ]; then
    create 1 || nok "a second create after the restart: $BODY"
    check "a new sandbox gets another device" [ "$(dev "$SBX")" != "$DEV" ]; remove "$SBX"
  else refused_create
    check "the live device is not offered again" [ "$CODE" = 503 ]; fi
  wait_free $((TOTAL-1))

  hr "7. kill -9 of the hypervisor"
  SBX=$A; on_host "pkill -9 -f '[c]loud-hypervisor.*$A/api.sock'"
  check "the sandbox is reported failed" wait_state failed-start
  check "its GPU comes back" wait_free "$TOTAL"
  api POST "/v1/sandboxes/$A/start?wait_for_state=running&wait_timeout_ms=300000"
  check "it starts again from its disk, with a GPU" wait_state running
  check "a GPU is attached" [ "$(guest_py <<<"$SEE")" = "$SEEN" ]
  nvidia_works "after a kill -9"
  hr "8. usage"
  sleep 70; api GET "/v1/sandboxes/$A/usage"
  check "GPU seconds recorded ($(j gpu_seconds))" [ "$(python3 -c "print(int(float('$(j gpu_seconds)' or 0) > 0))")" = 1 ]
fi

printf '\nPASS %s   FAIL %s   SKIPPED %s\n' "$PASS" "$FAIL" "$SKIP"
[ "$FAIL" -eq 0 ]
