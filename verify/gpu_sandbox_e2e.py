#!/usr/bin/env python3
"""GPU sandboxes, end to end, against a live control plane and a real GPU host.

A create gets whole devices on the host under test; two sandboxes get different
cards; a CUDA kernel computes the right answer on each card and on all at once;
what cannot work is refused by name; stop/start gives the GPU back and claims
one again with the disk intact; a CUDA program of the next tenant finds none of
the last one's memory, and the host scrubbed every card in between; a gpu_type
is honoured, kept and refused by name; PyTorch multiplies on every card as on
the CPU; an agent restart and a kill -9 of the hypervisor neither leak nor
double-assign a device; GPU time, and its price, are in usage; the
organization's GPU limit holds.

An HTTP error, an API error, a missing exit code or an empty answer is a
failure. INCONCLUSIVE and SKIPPED are never a pass. NOT HERE is a feature this
control plane or host does not have (or a price nobody set): it fails nothing,
--strict neither, and the result line names it. Only a bare "RESULT: PASSED"
means that everything was proven, and it needs --drill-quarantine. A feature that is there and
answers in a shape this script does not know is a failure, never NOT HERE.

Required:
  PT_API_URL    the control plane
  PT_API_KEY    an API key (or the admin token) whose org has GPU access
  PT_GPU_TPL    a template with python3 and the NVIDIA driver (infra/templates/cuda)
Optional:
  PT_GPU_HOST   a command prefix that runs a shell string as root on the GPU host
                ("ssh root@gpu-1", or "bash -c" on the host itself). Without it
                placement, the scrub's receipts, the agent restart and the kill
                -9 are skipped. So are the receipts when the host runs a
                PT_GPU_SCRUB_CMD: the agent keeps nothing of what it says.
  PT_ADMIN_TOKEN  the admin token, only for --drill-quarantine: it reads the
                state of the host's cards.
  PT_GPU_PYTORCH_TPL   the template of the PyTorch step (cuda-pytorch). Named
                here it must exist; the default one may be missing.
  PT_GPU_CPU / PT_GPU_RAM_MB / PT_GPU_DISK_GB   sandbox size (4 / 16384 / 40)

Every GPU the control plane has must be idle: the script takes them all.
The organization's GPU limit (maxTotalGpus) must be at least that many, and
exactly that many for the limit step to be complete. It is only read: this script
changes no setting of the control plane.
--strict, to qualify a host: a skipped step fails the run too. Needs PT_GPU_HOST
and two GPUs.
--drill-quarantine: makes the scrub of one card fail, and expects that card out
of service and the others in it. A run without it says so in the result. Restarts the host agent twice. Needs
PT_GPU_HOST and PT_ADMIN_TOKEN.

Exit: 0 all passed, 1 something failed or is inconclusive (or skipped, with
--strict), 2 the run could not start or had to stop early.
"""
import array, hashlib, json, os, re, secrets, shlex, signal, subprocess, sys, threading, time
import urllib.error, urllib.request

POLL = 2.0
SIGNALS = signal.SIGINT, signal.SIGTERM, signal.SIGHUP
MOST_GPUS = 8          # that one create may ask for
SETTLE = 40.0          # two heartbeats: what the control plane says after a host event
USAGE_WINDOW = 180.0   # usage is written once a minute
SANDBOX_ID = re.compile(r"^sbx_[0-9A-Za-z]{20,40}$")
BDF = re.compile(r"^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$")
UUID = re.compile(r"^GPU-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
FAILED_STATES = {"failed-start", "deleted", "lost"}
# Percent of the memory.total that nvidia-smi gives for a card that a scrub must reach. It
# never is all: the driver and CUDA keep some for themselves. The agent allows 1 GiB of
# what CUDA counts, checks the scrub image's version and that all it wrote read back, as
# written and then as zeros, and writes a receipt only when all of that holds.
SCRUB_COVERAGE = 90
# journalctl -o short-unix, and in it the line of the host agent (gpu_scrub_vm.go) for one card cleared.
JOURNAL = re.compile(r"^(\d+\.\d+) \S+ [^\s\[]+\[\d+\]: (?:\d{4}/\d\d/\d\d \d\d:\d\d:\d\d(?:\.\d+)? )?(.*)$")
# More may follow the UUID, in its brackets or after them: a later agent can add to the line, never take from it.
RECEIPT = re.compile(r"^\[gpu\] (\S+) memory cleared: (\d+) of (\d+) MiB written and read back in \d+ ms \((GPU-[0-9a-f-]{36})(?:[ ,;][^()]*)?\)(?:[ ,;].*)?$")
MODELS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "../apps/api/src/gpuModels.ts")


class Bad(Exception):
    """This step failed."""


class Failed(Bad):
    """A Bad that waiting longer cannot mend."""


class Abort(Exception):
    """Nothing after this can be trusted: stop, clean up."""


# ── what runs in the guest ──────────────────────────────────────────────────

SEE = r'''
import glob
r = lambda p: open(p).read().strip()
print(" ".join(sorted(r(d + "/vendor")[2:] + ":" + r(d + "/device")[2:]
      for d in glob.glob("/sys/bus/pci/devices/*") if r(d + "/class").startswith("0x03"))))
'''

# pt-init's word on the driver (template-from-docker.sh, pt-gpu). It comes after
# the sandbox is "running": the guest agent does not wait for the driver.
READY = "cat /dev/pt-gpu 2>/dev/null || true"

# The kernels, as PTX, so that no CUDA toolkit is needed: the driver compiles it.
#   mix(x):  x^=x>>30; x*=0xbf58476d1ce4e5b9; x^=x>>27; x*=0x94d049bb133111eb; x^=x>>31
#   lcg(out, seed, rounds):    x = seed^i; rounds times x = x*1664525+1013904223; out[i] = x
#   fill(p, base, key):        p[i] = (base+i, mix((base+i)^key))
#   scan(p, base, key, res):   (a,b) = p[i]; res[0] += b==mix(a^key);
#                              res[1] += that and a==base+i; res[2] += (a|b)!=0
PTX = """.version 8.7
.target sm_75
.address_size 64
.visible .entry lcg(.param .u64 lcg_param_0, .param .u32 lcg_param_1, .param .u32 lcg_param_2) {
.reg .pred %p<6>; .reg .b32 %r<30>; .reg .b64 %rd<8>; ld.param.u64 %rd2, [lcg_param_0]; ld.param.u32 %r16, [lcg_param_1];
ld.param.u32 %r15, [lcg_param_2]; mov.u32 %r17, %ctaid.x; mov.u32 %r18, %ntid.x; mul.wide.u32 %rd3, %r17, %r18; mov.u32 %r19, %tid.x;
cvt.u64.u32 %rd4, %r19; add.s64 %rd1, %rd3, %rd4; cvt.u32.u64 %r20, %rd1; xor.b32 %r29, %r20, %r16; setp.eq.s32 %p1, %r15, 0; @%p1 bra $L__BB0_6;
add.s32 %r22, %r15, -1; and.b32 %r28, %r15, 3; setp.lt.u32 %p2, %r22, 3; @%p2 bra $L__BB0_4; sub.s32 %r24, %r15, %r28;
$L__BB0_3:
mad.lo.s32 %r29, %r29, 158984081, -1426500812; add.s32 %r24, %r24, -4; setp.ne.s32 %p3, %r24, 0; @%p3 bra $L__BB0_3;
$L__BB0_4:
setp.eq.s32 %p4, %r28, 0; @%p4 bra $L__BB0_6;
$L__BB0_5:
.pragma "nounroll"; mad.lo.s32 %r29, %r29, 1664525, 1013904223; add.s32 %r28, %r28, -1; setp.ne.s32 %p5, %r28, 0; @%p5 bra $L__BB0_5;
$L__BB0_6:
cvta.to.global.u64 %rd5, %rd2; shl.b64 %rd6, %rd1, 2; add.s64 %rd7, %rd5, %rd6; st.global.u32 [%rd7], %r29; ret;
}
.visible .entry fill(.param .u64 fill_param_0, .param .u64 fill_param_1, .param .u64 fill_param_2) {
.reg .b32 %r<4>; .reg .b64 %rd<20>; ld.param.u64 %rd1, [fill_param_0]; ld.param.u64 %rd2, [fill_param_1]; ld.param.u64 %rd3, [fill_param_2];
cvta.to.global.u64 %rd4, %rd1; mov.u32 %r1, %ctaid.x; mov.u32 %r2, %ntid.x; mul.wide.u32 %rd5, %r1, %r2; mov.u32 %r3, %tid.x; cvt.u64.u32 %rd6, %r3;
add.s64 %rd7, %rd5, %rd6; add.s64 %rd8, %rd7, %rd2; shl.b64 %rd9, %rd7, 4; add.s64 %rd10, %rd4, %rd9; st.global.u64 [%rd10], %rd8;
xor.b64 %rd11, %rd8, %rd3; shr.u64 %rd12, %rd11, 30; xor.b64 %rd13, %rd12, %rd11; mul.lo.s64 %rd14, %rd13, -4658895280553007687;
shr.u64 %rd15, %rd14, 27; xor.b64 %rd16, %rd15, %rd14; mul.lo.s64 %rd17, %rd16, -7723592293110705685; shr.u64 %rd18, %rd17, 31;
xor.b64 %rd19, %rd18, %rd17; st.global.u64 [%rd10+8], %rd19; ret;
}
.visible .entry scan(.param .u64 scan_param_0, .param .u64 scan_param_1, .param .u64 scan_param_2, .param .u64 scan_param_3) {
.reg .pred %p<4>; .reg .b32 %r<4>; .reg .b64 %rd<30>; ld.param.u64 %rd6, [scan_param_0]; ld.param.u64 %rd5, [scan_param_1];
ld.param.u64 %rd7, [scan_param_2]; ld.param.u64 %rd8, [scan_param_3]; cvta.to.global.u64 %rd1, %rd8; mov.u32 %r1, %ctaid.x; mov.u32 %r2, %ntid.x;
mul.wide.u32 %rd9, %r1, %r2; mov.u32 %r3, %tid.x; cvt.u64.u32 %rd10, %r3; add.s64 %rd2, %rd9, %rd10; cvta.to.global.u64 %rd11, %rd6;
shl.b64 %rd12, %rd2, 4; add.s64 %rd13, %rd11, %rd12; ld.global.u64 %rd3, [%rd13]; xor.b64 %rd14, %rd3, %rd7; shr.u64 %rd15, %rd14, 30;
xor.b64 %rd16, %rd15, %rd14; mul.lo.s64 %rd17, %rd16, -4658895280553007687; shr.u64 %rd18, %rd17, 27; xor.b64 %rd19, %rd18, %rd17;
mul.lo.s64 %rd20, %rd19, -7723592293110705685; shr.u64 %rd21, %rd20, 31; xor.b64 %rd22, %rd21, %rd20; ld.global.u64 %rd4, [%rd13+8];
setp.ne.s64 %p1, %rd4, %rd22; @%p1 bra $L__BB2_3; atom.global.add.u64 %rd23, [%rd1], 1; add.s64 %rd24, %rd2, %rd5; setp.ne.s64 %p2, %rd3, %rd24;
@%p2 bra $L__BB2_3; add.s64 %rd25, %rd1, 8; atom.global.add.u64 %rd26, [%rd25], 1;
$L__BB2_3:
or.b64 %rd27, %rd4, %rd3; setp.eq.s64 %p3, %rd27, 0; @%p3 bra $L__BB2_5; add.s64 %rd28, %rd1, 16; atom.global.add.u64 %rd29, [%rd28], 1;
$L__BB2_5:
ret;
}
"""

CUDA = r'''
import ctypes as C, hashlib, json, sys, time
L = C.CDLL("libcuda.so.1")
def ck(name, *a, ok=(0,)):
    e = getattr(L, name)(*a)
    if e not in ok: raise SystemExit(f"{name}: CUDA error {e}")
    return e
u64, u32, size = C.c_uint64, C.c_uint32, C.c_size_t
class Gpu:
    def __init__(s, i):
        d, s.ctx, total, uid, name, mod = C.c_int(), C.c_void_p(), size(), (C.c_ubyte * 16)(), C.create_string_buffer(96), C.c_void_p()
        ck("cuDeviceGet", C.byref(d), C.c_int(i)); ck("cuDeviceGetName", name, C.c_int(96), d)
        ck("cuDeviceTotalMem_v2", C.byref(total), d); ck("cuDeviceGetUuid_v2", uid, d)
        h = bytes(uid).hex()
        s.uuid, s.name, s.total = f"GPU-{h[:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:]}", name.value.decode(), total.value
        ck("cuCtxCreate_v2", C.byref(s.ctx), C.c_uint(0), d); ck("cuModuleLoadData", C.byref(mod), C.c_char_p(PTX.encode()))
        s.fn = {}
        for k in ("lcg", "fill", "scan"):
            s.fn[k] = C.c_void_p(); ck("cuModuleGetFunction", C.byref(s.fn[k]), mod, C.c_char_p(k.encode()))
        s.res = s.alloc(4096); s.chunks = []
    def use(s): ck("cuCtxSetCurrent", s.ctx)
    def alloc(s, n):
        s.use(); p = u64(); return p if ck("cuMemAlloc_v2", C.byref(p), size(n), ok=(0, 2)) == 0 else None
    def run(s, k, n, *a):   # n: threads, a multiple of 256
        s.use(); args = (C.c_void_p * len(a))(*[C.cast(C.byref(x), C.c_void_p) for x in a])
        ck("cuLaunchKernel", s.fn[k], *[C.c_uint(v) for v in (n // 256, 1, 1, 256, 1, 1, 0)], None, args, None)
    def sync(s): s.use(); ck("cuCtxSynchronize")
    def read(s, p, n):
        s.use(); b = (C.c_ubyte * n)(); ck("cuMemcpyDtoH_v2", b, p, size(n)); return bytes(b)
    def take_all(s):   # all the memory CUDA gives, none of it cleared by us
        for n in (1 << 30, 1 << 26, 1 << 21):
            while True:
                p = s.alloc(n)
                if p is None: break
                s.chunks.append((p, n))
        for _ in range(16):   # leave the driver room to launch
            if len(s.chunks) > 1 and s.chunks[-1][1] == 1 << 21: ck("cuMemFree_v2", s.chunks.pop()[0])
    def key(s, nonce): return int.from_bytes(hashlib.sha256((nonce + s.uuid).encode()).digest()[:8], "little")
    def fill(s, nonce):
        base = 0
        for p, n in s.chunks: s.run("fill", n // 16, p, u64(base), u64(s.key(nonce))); base += n // 16
        s.sync()
    def scan(s, nonce):   # records with this card's mark, of them in their place, not zero
        s.use(); ck("cuMemsetD32_v2", s.res, C.c_uint(0), size(1024)); base = 0
        for p, n in s.chunks: s.run("scan", n // 16, p, u64(base), u64(s.key(nonce)), s.res); base += n // 16
        s.sync(); b = s.read(s.res, 24); m, placed, nonzero = [int.from_bytes(b[i:i + 8], "little") for i in (0, 8, 16)]
        return {"uuid": s.uuid, "total": s.total, "bytes": base * 16, "records": base, "marked": m, "placed": placed, "nonzero": nonzero}
ck("cuInit", C.c_uint(0)); n = C.c_int(); ck("cuDeviceGetCount", C.byref(n))
gpus, mode = [Gpu(i) for i in range(n.value)], sys.argv[1]
if mode == "compute":
    N, seed = 1 << 20, int(sys.argv[2]); out = [g.alloc(4 * N) for g in gpus]; got = []
    def go(g, p, rounds): g.run("lcg", N, p, u32(seed), u32(rounds))
    dig = lambda g, p: hashlib.sha256(g.read(p, 4 * N)).hexdigest()
    for g, p in zip(gpus, out):
        t = time.time(); go(g, p, 1000003); g.sync()
        got.append({"uuid": g.uuid, "name": g.name, "ms": round(1000 * (time.time() - t)), "alone": dig(g, p)})
    busy, rounds = False, 20000003
    while not busy and rounds < 1 << 31:   # every card still working when the last one has started
        for g, p in zip(gpus, out): go(g, p, rounds)
        busy = True
        for g in gpus: g.use(); busy &= ck("cuStreamQuery", None, ok=(0, 600)) == 600
        for g in gpus: g.sync()
        used, rounds = rounds, rounds * 8
    for g, p, r in zip(gpus, out, got): r["together"] = dig(g, p)
    print(json.dumps({"gpus": got, "busy_at_once": busy, "rounds": used}), flush=True)
else:   # "fill" and exit, "hold" (fill and keep it), "scan"
    for g in gpus: g.take_all()
    if mode != "scan":
        for g in gpus: g.fill(sys.argv[2])
    print(json.dumps([g.scan(sys.argv[2]) for g in gpus]), flush=True)
    while mode == "hold": time.sleep(60)
'''.replace("import ctypes", "PTX = '''" + PTX + "'''\nimport ctypes", 1)

# Start a program that stays, and pass on the one line it prints.
HOLD = r'''
import subprocess, sys, time
f = open("/root/hold.out", "w")
p = subprocess.Popen([sys.executable, "-c", *sys.argv[1:]], stdin=subprocess.DEVNULL, stdout=f, stderr=subprocess.STDOUT, start_new_session=True)
open("/root/hold.pid", "w").write(str(p.pid))
for _ in range(150):
    out = open("/root/hold.out").read()
    if p.poll() is not None: raise SystemExit("ended: " + out)
    if out.endswith("\n"): print(out); break
    time.sleep(.5)
else: raise SystemExit("no answer in 75 s: " + out)
'''

# A program that may outlast one exec (importing torch from a cold disk does):
# started here, its exit code and output fetched later.
JOB = r'''
import os, subprocess, sys
for f in ("/root/job.rc", "/root/job.out"):
    if os.path.exists(f): os.remove(f)
subprocess.Popen(["sh", "-c", 'python3 -c "$0" "$@" >/root/job.out 2>&1; echo $? >/root/job.rc', *sys.argv[1:]],
                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
'''

# Small whole numbers, whose float32 products and sums are exact: the CPU and
# every GPU must agree to the bit.
TORCH = r'''
import hashlib, json, sys, torch
g = torch.Generator().manual_seed(int(sys.argv[1]))
a, b = (torch.randint(-8, 8, (512, 512), generator=g).float() for _ in range(2))
dig = lambda t: hashlib.sha256(repr(t.cpu().long().flatten().tolist()).encode()).hexdigest()
out = {"torch": torch.__version__, "cuda": torch.version.cuda, "available": torch.cuda.is_available(), "count": torch.cuda.device_count(), "cpu": dig(a @ b), "cards": []}
for i in range(out["count"]):
    p = a.to(f"cuda:{i}") @ b.to(f"cuda:{i}")
    out["cards"].append({"device": str(p.device), "name": torch.cuda.get_device_name(i), "product": dig(p)})
print(json.dumps(out))
'''

# ── what runs on the host, as root ──────────────────────────────────────────

# The hypervisor of ONE sandbox, found by its command line: the exact socket path
# names the sandbox, whether or not the socket is still there. Exactly one may
# fit. With "kill" the binary and the socket's owner must fit as well, and it
# signals that process alone, and only the one it was told about: the pidfd is
# taken before the last look, so a reused pid cannot be hit.
VMM = r'''
import json, os, re, signal, sys, time
proc, sid = os.environ.get("PT_PROC", "/proc"), sys.argv[1]
if not re.fullmatch(r"sbx_[0-9A-Za-z]{20,40}", sid): raise SystemExit("not a sandbox id")
def find():
    out = []
    for n in os.listdir(proc):
        if not n.isdigit(): continue
        try:
            args = open(f"{proc}/{n}/cmdline", "rb").read().decode("utf-8", "replace").split("\0")
            if os.path.basename(args[0]) != "cloud-hypervisor" or "--api-socket" not in args: continue
            sock = args[args.index("--api-socket") + 1]
            if os.path.basename(sock) != "api.sock" or os.path.basename(os.path.dirname(sock)) != sid: continue
            start = open(f"{proc}/{n}/stat").read().rsplit(")", 1)[1].split()[19]
        except (FileNotFoundError, ProcessLookupError): continue
        out.append({"pid": int(n), "start": start, "sock": sock, "gpus": sorted(re.findall(r"/bus/pci/devices/([0-9a-f:.]+)", " ".join(args)))})
    return out
def ours(v):   # before a signal: the real binary, and its socket is there and its own
    try:
        exe = os.path.basename(os.readlink(f"{proc}/{v['pid']}/exe").replace(" (deleted)", ""))
        uid = re.search(r"^Uid:\s+\d+\s+(\d+)", open(f"{proc}/{v['pid']}/status").read(), re.M)[1]
        return exe == "cloud-hypervisor" and os.stat(v["sock"]).st_uid == int(uid)
    except OSError: return False
v = find()
if sys.argv[2] == "gone":
    end = time.time() + float(sys.argv[3])
    while v and time.time() < end: time.sleep(.5); v = find()
    print(json.dumps(v)); raise SystemExit(0)
if len(v) != 1: raise SystemExit(f"{len(v)} hypervisors for {sid}, want exactly 1")
if sys.argv[2] == "kill":
    pid = v[0]["pid"]
    if pid <= 1: raise SystemExit("not a hypervisor's pid")
    fd = os.pidfd_open(pid)
    v = find()
    if len(v) != 1 or [str(pid), v[0]["start"]] != sys.argv[3:5] or v[0]["pid"] != pid or not ours(v[0]): raise SystemExit("not the process that was named")
    signal.pidfd_send_signal(fd, signal.SIGKILL)
print(json.dumps(v[0]))
'''


# What clears a card's memory here, and the time by the host's clock. The running
# agent itself is read: its environment, not a file it may not have loaded yet,
# and whether its program has the scrub VM at all.
SCRUB = r'''
import json, os, subprocess, time
root = os.environ.get("PT_ROOT", "")
pid = subprocess.run(["systemctl", "show", "-p", "MainPID", "--value", "platinum-host-agent"], capture_output=True, text=True, check=True).stdout.strip()
with open(f"{root}/proc/{pid}/environ") as f: env = dict(v.split("=", 1) for v in f.read().split("\0") if "=" in v)
with open(f"{root}/proc/{pid}/exe", "rb") as f: builtin = b"gpu-scrub" in f.read()
print(json.dumps({"now": time.time(), "command": env.get("PT_GPU_SCRUB_CMD", ""), "builtin": builtin}))
'''

# Makes the scrub of one card fail ("break"), and undoes that ("mend", which can
# run any number of times). An operator's command still clears every other card;
# the agent's own scrub VM is not a command, so with it they are not cleared until
# "mend", whose restart clears every idle card again. The setting
# is a drop-in under /run, so host.env is not touched and a reboot forgets it;
# the script itself is not there because /run is often mounted noexec. A file that
# is already there stops "break" before it changes anything. Each new file names
# the run that made it, and appears whole or not at all; "mend" takes only those.
# The script is the first to come and the last to go: without it nothing is changed.
DRILL = r'''
import os, shlex, subprocess, sys
root = os.environ.get("PT_ROOT", "")
cmd, var, unit = "/usr/local/sbin/pt-gpu-scrub-drill", "/run/pt-gpu-drill.env", "/run/systemd/system/platinum-host-agent.service.d/zz-gpu-drill.conf"
def ctl(*a): return subprocess.run(["systemctl", *a], capture_output=True, text=True, check=True).stdout.strip()
op, tag = sys.argv[1], sys.argv[2]
mark = f"# {tag}\n"
def write(path, text, mode):
    os.makedirs(os.path.dirname(root + path), exist_ok=True)
    new = f"{root}{path}.{tag}"
    with open(new, "w") as f: f.write(text)
    os.chmod(new, mode)
    try: os.link(new, root + path)   # unlike a rename, never over another file
    finally: os.remove(new)
def ours(path):
    try:
        with open(root + path) as f: return mark in f.readlines()
    except FileNotFoundError: return False
if op == "break":
    with open(f"{root}/proc/{ctl('show', '-p', 'MainPID', '--value', 'platinum-host-agent')}/environ") as f:
        real = dict(v.split("=", 1) for v in f.read().split("\0") if "=" in v).get("PT_GPU_SCRUB_CMD", "")
    there = [f for f in (cmd, var, unit) if os.path.lexists(root + f)]
    if real == cmd or there: raise SystemExit(f"an earlier drill was not undone (DEPLOY.md, GPU support): {' '.join(there) or real}")
    write(cmd, f"#!/bin/sh\n{mark}if [ \"$1\" = {shlex.quote(sys.argv[3])} ]; then echo 'quarantine drill'; exit 1; fi\n" + (f"exec {shlex.quote(real)} \"$@\"\n" if real else "exit 0\n"), 0o755)
    write(var, f"{mark}PT_GPU_SCRUB_CMD={cmd}\n", 0o600)
    write(unit, f"{mark}[Service]\nEnvironmentFile={var}\n", 0o644)
elif not ours(cmd):
    raise SystemExit(0)
else:
    for f in (unit, var):
        if ours(f): os.remove(root + f)
ctl("daemon-reload"); ctl("restart", "platinum-host-agent")
if op == "mend": os.remove(root + cmd)
'''


def gpu_names():
    """{PCI id: its gpu_type name}, from the control plane's own table."""
    try:
        with open(MODELS) as f:
            rows = re.findall(r"^  \['([a-z0-9-]+)', \[([^\]]*)\]\]", f.read(), re.M)
    except OSError as e:
        raise Bad(f"the table of gpu_type names: {e}")
    names = {i: name for name, ids in rows for i in re.findall(r"[0-9a-f]{4}:[0-9a-f]{4}", ids)}
    if not names:
        raise Bad(f"no gpu_type names in {MODELS}")
    return names


def number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def receipts(journal, since, until):
    """{PCI address: (MiB cleared, MiB of the card, its UUID)} of the scrubs between two moments of the host's clock."""
    out = {}
    for line in journal.splitlines():
        at = JOURNAL.match(line)
        r = at and since <= float(at[1]) <= until and RECEIPT.match(at[2])
        if r:
            out[r[1]] = (int(r[2]), int(r[3]), r[4])
    return out


def lcg_digest(seed, rounds, n=1 << 20):
    """sha256 of what the lcg kernel must write, from its closed form."""
    a, c, m = 1, 0, (1 << 32) - 1
    fa, fc = 1664525, 1013904223
    while rounds:
        if rounds & 1:
            a, c = a * fa & m, (c * fa + fc) & m
        fa, fc, rounds = fa * fa & m, (fc * fa + fc) & m, rounds >> 1
    out = array.array("I", [((seed ^ i) * a + c) & m for i in range(n)])
    if sys.byteorder != "little":
        out.byteswap()
    return hashlib.sha256(out.tobytes()).hexdigest()


class Run:
    def __init__(self, env, strict, drill=False):
        self.url, self.key, self.tpl = env["PT_API_URL"].rstrip("/"), env["PT_API_KEY"], env["PT_GPU_TPL"]
        self.host = shlex.split(env.get("PT_GPU_HOST", ""))
        self.shape = {"cpu": int(env.get("PT_GPU_CPU", 4)), "ram_mb": int(env.get("PT_GPU_RAM_MB", 16384)),
                      "disk_gb": int(env.get("PT_GPU_DISK_GB", 40))}
        self.admin, self.torch = env.get("PT_ADMIN_TOKEN", ""), env.get("PT_GPU_PYTORCH_TPL", "")
        self.strict, self.drill = strict, drill
        self.tag = "gpu-e2e-" + secrets.token_hex(6)
        self.names = 0
        self.lost = {}       # idempotency key → body, of each create whose id is not known (yet)
        self.made = []       # the ids its own creates answered with: nothing else is ever stopped, killed or deleted
        self.known = {}      # idempotency key → id, of each create whose id was ever known, deleted ones too
        self.a = self.nvidia = None
        self.devices, self.cards = set(), set()   # every GPU of the host: PCI addresses, UUIDs
        self.models = set()  # the PCI ids of all of them
        self.card, self.pid = set(), None
        self.undo = {}       # what → how, of each change to the host that must not outlive the run
        self.began = time.time()
        self.n = {"PASS": 0, "FAIL": 0, "INCONCLUSIVE": 0, "SKIPPED": 0, "NOT HERE": 0}
        self.absent = []
        self.stopping = False   # an interrupt was raised, or none may be any more
        self.memory = {}   # card → MiB, by nvidia-smi in a guest

    # ── reporting
    def clean(self, text):
        """Whatever a server or a program echoed, no token of ours is printed."""
        for t in (self.key.strip(), self.admin.strip()):
            text = text.replace(t, "***") if len(t) > 7 else text   # a shorter one is no token, and would garble the words
        return text

    def say(self, kind, what):
        self.n[kind] += 1
        what = self.clean(what)
        mark = {"PASS": "\033[32m✓\033[0m", "FAIL": "\033[31m✗\033[0m"}.get(kind, f"\033[33m- {kind}:\033[0m")
        print(f"  {mark} {what}", flush=True)

    def not_here(self, feature, why):
        """A feature that does not exist here, or is switched off. Never for one that exists and could not be tested."""
        self.absent.append(feature)
        self.say("NOT HERE", f"{feature}: {why}")

    def check(self, what, good, got=""):
        self.say("PASS" if good is True else "FAIL", what + ("" if good is True or got == "" else f" (got {got})"))
        return good is True

    def step(self, title, fn, *a):
        """Run one step. What goes wrong in it is a failure of the step, not of the script."""
        print(f"\n\033[1m── {title}\033[0m", flush=True)
        try:
            return fn(*a)
        except Bad as e:
            self.say("FAIL", str(e))
            self.put_back()
            for sid in [s for s in self.made if s != self.a]:   # it would keep its GPUs from the steps that follow
                try:
                    self.remove(sid)
                except Bad as e:
                    self.say("FAIL", str(e))
            for key in list(self.lost):
                try:
                    self.recover(key)
                except Bad as e:
                    self.say("FAIL", str(e))

    def put_back(self):
        """Undo what is still changed. What fails stays in the list, and cleanup() tries it again."""
        for what, fn in list(self.undo.items()):
            try:
                fn()
                del self.undo[what]
                print(f"    put back: {what}")
            except Bad as e:
                self.say("FAIL", f"could not put back {what}: {e}")

    # ── the API
    def api(self, *a, **k):
        """(status, JSON object), as call(). An answer that is no object is none at all."""
        code, v = self.call(*a, **k)
        return (code, v) if isinstance(v, dict) else (code if code >= 400 else 0, {"error": f"not a JSON object: {str(v)[:120]}"})

    def call(self, method, path, body=None, timeout=120, headers={}):
        """(status, JSON of whatever type it is). Never raises: no answer at all is status 0."""
        req = urllib.request.Request(self.url + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                     headers={"Authorization": f"Bearer {self.key}", "Content-Type": "application/json",
                                              "User-Agent": "platinum-gpu-e2e", **headers})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                code, raw = r.status, r.read()
        except urllib.error.HTTPError as e:
            code, raw = e.code, e.read()
        except Exception as e:
            return 0, {"error": self.clean(f"no answer: {e}")}
        raw = self.clean(raw.decode("utf-8", "replace"))   # here, before a message cuts a token in two
        try:
            v = json.loads(raw or "{}")
        except ValueError:
            v = {"error": "not JSON: " + raw[:120]}
            code = code if code >= 400 else 0
        return code, v

    def good(self, method, path, body=None, want=(200, 201, 202), timeout=120):
        code, b = self.api(method, path, body, timeout)
        if code not in want:
            raise Bad(f"{method} {path.split('?')[0]} → HTTP {code}: {str(b)[:300]}")
        return b

    def rows(self, path, *fields, admin=False):
        """The objects of an answer that must be a JSON array, each with these fields as strings."""
        code, rows = self.call("GET", path, headers={"Authorization": f"Bearer {self.admin}"} if admin else {})
        if code != 200:
            raise Bad(f"GET {path} → HTTP {code or 'no answer'}" + ("" if admin else f": {str(rows)[:300]}"))
        if not isinstance(rows, list) or not all(isinstance(r, dict) and all(isinstance(r.get(f), str) for f in fields) for r in rows):
            raise Bad(f"{path} is not a JSON array of objects with {', '.join(fields)}")
        return rows

    def limit(self):
        """The organization's GPUs in use and its limit (None: no limit), or None on a control plane without one."""
        pool = self.good("GET", "/v1/auth/orgs/quota").get("pool")
        def entry(k):
            g = pool.get(k)
            used, cap = (g.get("used"), g.get("cap", 0)) if isinstance(g, dict) else (None, 0)
            if type(used) is not int or used < 0 or not (cap is None or type(cap) is int and cap > 0):
                raise Bad(f"/v1/auth/orgs/quota: pool.{k} is {g!r}")
            return used, cap
        if not isinstance(pool, dict):
            raise Bad(f"/v1/auth/orgs/quota has no pool: {pool!r}")
        for k in ("cpu", "ramMb", "diskGb"):   # every control plane has these: without them it is no pool, not one without GPUs
            entry(k)
        return entry("gpus") if "gpus" in pool else None

    def poll(self, what, seconds, fn):
        """fn() until it answers something, or Bad. Three failed calls in a row end it too."""
        end, bad = time.time() + seconds, 0
        while True:
            try:
                v, bad = fn(), 0
                if v:
                    return v
            except Failed:
                raise
            except Bad:
                bad += 1
                if bad >= 3:
                    raise
            if time.time() >= end:
                raise Bad(f"{what}: not within {int(seconds)} s")
            time.sleep(POLL)

    def state(self, sid):
        s = self.good("GET", f"/v1/sandboxes/{sid}").get("state")
        if not isinstance(s, str) or not s:
            raise Bad(f"{sid}: the API gave no state")
        return s

    def wait_state(self, sid, want, seconds=600):
        def look():
            s = self.state(sid)
            if s != want and s in FAILED_STATES:
                raise Failed(f"{sid} is {s}, wanted {want}: {str(self.api('GET', f'/v1/sandboxes/{sid}/events')[1])[:400]}")
            return s == want
        self.poll(f"{sid} {want}", seconds, look)

    def capacity(self):
        b = self.good("GET", "/v1/gpu/capacity")
        t, f = b.get("gpuTotal"), b.get("gpuFree")
        if type(t) is not int or type(f) is not int:
            raise Bad(f"/v1/gpu/capacity: {b}")
        return t, f

    def wait_free(self, free, seconds=300):
        seen = []

        def look():
            seen[:] = self.capacity()
            return seen == [self.total, free]
        try:
            self.poll(f"{free} of {self.total} GPUs free", seconds, look)
        except Bad as e:
            raise Bad(f"{e}, but {seen[1:]} of {seen[:1]}")
        self.check(f"{free} of {self.total} GPUs are free", True)

    # ── sandboxes
    def ask(self, gpus, ttl, **more):
        """One create: (status, answer, its id or None)."""
        self.names += 1
        key = f"{self.tag}-{self.names}-{secrets.token_hex(8)}"
        # Kept before it is sent, so that an interrupt cannot lose it.
        self.lost[key] = {"template": self.tpl, "name": f"{self.tag}-{self.names}", "gpus": gpus, "ttl_seconds": ttl, **self.shape, **more}
        code, b, sid = self.send(key)
        refused = isinstance(b.get("code"), str) and (400 <= code < 500 or (code, b["code"]) == (503, "capacity"))
        if refused:   # the API itself said no: nothing was made
            del self.lost[key]
        return code, b, sid

    def send(self, key):
        """The create of this key. Sent again, the API answers with the sandbox it made the first time."""
        code, b = self.api("POST", "/v1/sandboxes", self.lost[key], headers={"Idempotency-Key": key})
        sid = b.get("id")
        if code not in (200, 201, 202) or not isinstance(sid, str) or not SANDBOX_ID.match(sid):
            return code, b, None
        at, row = self.api("GET", f"/v1/sandboxes/{sid}")
        if at != 200 or row.get("id") != sid or row.get("name") != self.lost[key]["name"]:
            return code, b, None
        # An interrupt can fall between any two of these lines: the key goes last, when all else knows the sandbox.
        self.known[key] = sid
        if sid not in self.made:
            self.made.append(sid)
        del self.lost[key]
        return code, b, sid

    def recover(self, key):
        """Delete what a create made whose answer was lost. Its id may be known all the same, and the sandbox deleted
        already: then nothing is asked for again, which would make another, and a second delete does no harm."""
        sid = self.known.get(key)
        if sid:
            if sid not in self.made:
                self.made.append(sid)
            self.remove(sid)
            del self.lost[key]
            return
        sid = self.send(key)[2]
        if sid:
            print(f"    {sid} is what a lost create had made, or its repeat: deleting it")
            self.remove(sid)

    def copy_of_ours(self, row):
        """Says it is a copy of a sandbox of this run. Only good enough to tell a person."""
        meta = row.get("metadata")
        return isinstance(meta, dict) and any(isinstance(meta.get(k), str) and meta[k] in self.known.values() for k in ("clonedFrom", "forkedFrom"))

    def create(self, gpus, marker=False, **more):
        """A running sandbox whose driver is ready, on the host under test. `marker`: the guest must say so itself."""
        # No server-side wait: it is capped at 60 s, and a proxy may cut it before the id is known.
        t0 = time.time()
        code, b, sid = self.ask(gpus, 7200, **more)
        if not sid:
            raise Bad(f"create with {gpus} GPU(s) {more or ''} → HTTP {code}, id {b.get('id')!r}: {str(b)[:300]}")
        self.wait_state(sid, "running")
        t1 = time.time()
        self.ready(sid, marker)
        self.check(f"{sid} with {gpus} GPU(s): running after {t1 - t0:.0f} s, driver ready {time.time() - t1:.0f} s later", True)
        return sid

    def remove(self, sid):
        self.mine(sid)
        self.good("DELETE", f"/v1/sandboxes/{sid}", want=(200, 202, 204, 404))
        self.poll(f"{sid} deleted", 180, lambda: self.api("GET", f"/v1/sandboxes/{sid}")[0] == 404)
        self.gone(sid, "its delete")
        self.made.remove(sid)

    def mine(self, sid):
        if sid not in self.made:
            raise Abort(f"{sid!r} is not a sandbox of this run")

    def gone(self, sid, after):
        """The API can say stopped or deleted while the hypervisor lives on with the GPU."""
        if self.host:
            left = self.vmm(sid, "gone", 60)
            self.check(f"no hypervisor of {sid} is left after {after}", left == [], left)

    def exec(self, sid, cmd, timeout=80):
        b = self.good("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": cmd, "timeout_ms": timeout * 1000}, want=(200,), timeout=timeout + 30)
        r = b.get("result")
        if not isinstance(r, dict) or type(r.get("exit_code")) is not int:
            raise Bad(f"exec: no exit code: {str(b)[:300]}")
        if r["exit_code"] != 0 or r.get("error"):
            raise Bad(f"exec exited {r['exit_code']}: {str(r.get('error') or '')} {str(r.get('stderr') or r.get('stdout'))[-600:].strip()}")
        return r.get("stdout") or ""

    def py(self, sid, code, *args):
        return self.exec(sid, ["python3", "-c", code, *map(str, args)]).strip()

    def py_json(self, sid, code, *args):
        out = self.py(sid, code, *args)
        try:
            return json.loads(out)
        except ValueError:
            raise Bad(f"the guest program answered {out[:200]!r}")

    def job(self, sid, code, *args, seconds=600):
        """The last line that a long guest program prints, as JSON."""
        self.py(sid, JOB, code, *args)
        rc = self.poll("the guest program's end", seconds, lambda: self.exec(sid, ["sh", "-c", "cat /root/job.rc 2>/dev/null || true"]).strip())
        out = self.exec(sid, ["cat", "/root/job.out"]).strip()
        if rc != "0":
            raise Bad(f"the guest program exited {rc}: {out[-600:]}")
        try:
            return json.loads(out.splitlines()[-1])
        except (ValueError, IndexError):
            raise Bad(f"the guest program answered {out[-200:]!r}")

    def ready(self, sid, marker=False):
        """pt-init says "ok" or what is wrong. A template built before it did says nothing: then nvidia-smi is asked,
        unless the marker is required."""
        t0 = time.time()
        if self.nvidia is None:
            self.nvidia = "10de:" in self.py(sid, SEE)
        if not self.nvidia:
            return

        def look():
            s = self.exec(sid, READY).strip()
            if s and s != "ok":
                raise Failed(f"{sid}: the guest says its GPU is not usable: {s[:300]}")
            if s == "ok":
                return True
            if marker or time.time() - t0 < 90:
                return False
            self.smi(sid)   # raises when it does not work
            print("    note: no /dev/pt-gpu in the guest; the template was built by an older host")
            return True
        self.poll("ok in the guest's /dev/pt-gpu", 240, look)

    # ── the host
    def on_host(self, cmd, timeout=120):
        """A shell command."""
        try:
            r = subprocess.run([*self.host, cmd], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout)
        except (OSError, subprocess.TimeoutExpired) as e:
            raise Bad(f"on the host: {e}")
        if r.returncode != 0:
            raise Bad(f"on the host, exit {r.returncode}: {(r.stderr or r.stdout).strip()[-300:]}")
        return r.stdout.strip()

    def vmm(self, sid, op="find", *args):
        self.mine(sid)
        return self.on_host_json(VMM, sid, op, *args)

    def placed(self, sid, gpus):
        """Its hypervisor runs on the host under test and names that many devices."""
        v = self.vmm(sid)
        good = len(v["gpus"]) == len(set(v["gpus"])) == gpus and all(BDF.match(x) for x in v["gpus"])
        self.check(f"it runs on the host under test, pid {v['pid']}, with {' '.join(v['gpus'])}", good, v)
        return v

    def on_host_py(self, script, *args):
        """A Python program, with or without arguments."""
        return self.on_host("python3 -c " + " ".join(shlex.quote(str(a)) for a in (script, *args)))

    def on_host_json(self, script, *args):
        out = self.on_host_py(script, *args)
        try:
            return json.loads(out)
        except ValueError:
            raise Bad(f"on the host: answered {out[:200]!r}")

    def agent_up(self):
        self.poll("the host agent up again", 120, lambda: self.on_host("systemctl is-active platinum-host-agent || true") == "active")

    # ── GPU checks in a guest
    def smi(self, sid):
        """{uuid: (name, MiB, driver)}; an empty or odd answer is a failure."""
        out = self.exec(sid, ["nvidia-smi", "--query-gpu=uuid,name,memory.total,driver_version", "--format=csv,noheader,nounits"])
        rows = [[f.strip() for f in l.split(",")] for l in out.splitlines() if l.strip()]
        if not rows or any(len(r) != 4 or not UUID.match(r[0]) or not r[2].isdigit() or int(r[2]) < 1 for r in rows):
            raise Bad(f"nvidia-smi answered {out[:300]!r}")
        return {r[0]: (r[1], int(r[2]), r[3]) for r in rows}

    def uuids(self, sid, gpus):
        got = self.smi(sid)
        for u, (name, mib, drv) in got.items():
            print(f"    {u}  {name}  {mib} MiB  driver {drv}")
            self.memory[u] = mib
        self.check(f"nvidia-smi shows {gpus} GPU(s)", len(got) == gpus, len(got))
        return set(got)

    def compute(self, sid, uuids):
        """The CUDA kernel on every GPU of the guest, alone and all at once; the answer is worked out here."""
        seed = secrets.randbits(32)
        r = self.py_json(sid, CUDA, "compute", seed)
        got = r.get("gpus") or []
        self.check(f"CUDA sees the same {len(uuids)} GPU(s) as nvidia-smi", bool(got) and {g["uuid"] for g in got} == uuids and len(got) == len(uuids), got)
        want = lcg_digest(seed, 1000003)
        for g in got:
            self.check(f"CUDA kernel on {g['name']} {g['uuid'][:12]}: right answer in {g['ms']} ms", g["alone"] == want, g["alone"])
        if len(uuids) > 1:
            want = lcg_digest(seed, r["rounds"])
            self.check(f"CUDA kernel on all {len(got)} GPUs at the same time: right answers",
                       r["busy_at_once"] is True and len(got) == len(uuids) and all(g["together"] == want for g in got), r)

    def works(self, sid, gpus):
        """Everything a guest with GPUs must show. Returns the cards' UUIDs."""
        seen = self.py(sid, SEE).split()
        if not self.check(f"exactly {gpus} GPU(s) on the guest's PCI bus", len(seen) == gpus, seen):
            return set()
        if not all(s.startswith("10de:") for s in seen):
            self.say("SKIPPED", f"nvidia-smi and CUDA: the device is {seen}, not NVIDIA")
            return set()
        u = self.uuids(sid, gpus)
        self.compute(sid, u)
        return u

    def refused(self, gpus):
        # The organization's limit is asked first: with as many GPUs as the host has, that is the answer.
        used, cap = self.limit() or (0, None)
        code, b, extra = self.ask(gpus, 600)
        got = (code, b.get("code"), b.get("resource"))
        if cap is not None and used + gpus > cap:
            self.check(f"one GPU over the organization's limit of {cap} → 429, code pool_exceeded, resource gpus", got == (429, "pool_exceeded", "gpus") and not b.get("id"), got)
        else:
            self.check("one more GPU than is free → 503, code capacity, resource gpu", got == (503, "capacity", "gpu") and not b.get("id"), got)
        if extra:
            self.remove(extra)

    # ── the steps
    def start(self):
        try:
            self.total, free = self.capacity()
        except Bad as e:
            raise Abort(str(e))
        print(f"    {free} of {self.total} GPUs free")
        if self.total < 1 or free != self.total:
            raise Abort("every GPU must be idle, and there must be one")
        try:
            used, cap = self.limit() or (0, None)
        except Bad as e:
            raise Abort(str(e))
        if cap is not None and cap - used < self.total:
            raise Abort(f"the organization uses {used} of the {cap} GPUs it may have, and this needs {self.total}: set its maxTotalGpus to {self.total} (DEPLOY.md, GPU support)")
        if self.host:
            try:
                uid, active = self.on_host("id -u; systemctl is-active platinum-host-agent").split()
            except (Bad, ValueError) as e:
                raise Abort(f"PT_GPU_HOST: {e}")
            if (uid, active) != ("0", "active"):
                raise Abort(f"PT_GPU_HOST must be root on a host whose agent runs (uid {uid}, agent {active})")
        elif self.strict:
            raise Abort("--strict needs PT_GPU_HOST")
        if self.drill and not (self.host and self.admin):
            raise Abort("--drill-quarantine needs PT_GPU_HOST and PT_ADMIN_TOKEN")
        if self.strict and self.total < 2:
            raise Abort("--strict needs two GPUs")
        self.check("the control plane counts idle GPUs, and the host answers" if self.host else "the control plane counts idle GPUs", True)

    def first(self):
        sid = self.create(1)
        self.wait_free(self.total - 1)
        self.pid = self.placed(sid, 1) if self.host else self.say("SKIPPED", "placement: PT_GPU_HOST is not set")
        self.card = self.works(sid, 1)
        self.a = sid

    def second(self):
        if self.total < 2:
            self.say("SKIPPED", "a second GPU for a second sandbox: there is only one")
            return self.refused(1)
        b = self.create(1)
        self.wait_free(self.total - 2)
        if self.host:
            v = self.placed(b, 1)
            self.check("its device is not the first sandbox's", not set(v["gpus"]) & set(self.pid["gpus"]), (v, self.pid))
        u = self.works(b, 1)
        if self.nvidia:
            self.check("its card is another card (UUID)", len(u | self.card) == 2 and not u & self.card, u)
            errs = []

            def one(s, card):
                try:
                    self.compute(s, card)
                except Exception as e:
                    errs.append(str(e))
            ts = [threading.Thread(target=one, args=x) for x in ((self.a, self.card), (b, u))]
            [t.start() for t in ts]; [t.join() for t in ts]
            self.check("both sandboxes compute at the same time", not errs, errs)
        self.refused(self.total - 1)
        self.remove(b)
        self.wait_free(self.total - 1)

    def unsupported(self):
        for op, body in (("snapshot", {}), ("fork", {}), ("fork", {"memory": True}), ("clone", {}), ("restore", {}),
                         ("stop", {"memory": "keep"}), ("resize", {"cpu": self.shape["cpu"] + 1})):
            code, b = self.api("POST", f"/v1/sandboxes/{self.a}/{op}", body)
            self.check(f"{op} {json.dumps(body)} → 409 gpu_unsupported", (code, b.get("code")) == (409, "gpu_unsupported"), (code, b.get("code")))
            if code < 300:
                raise Abort(f"{op} was not refused, and a copy may hold a GPU: {str(b)[:300]}. Look at it and delete it by hand")
        self.check("it is still running", self.state(self.a) == "running")

    def restart(self):
        mark = secrets.token_hex(8)
        self.py(self.a, "import os,sys; f=open('/root/kept','w'); f.write(sys.argv[1]); f.flush(); os.fsync(f.fileno()); os.sync()", mark)
        self.mine(self.a)
        self.good("POST", f"/v1/sandboxes/{self.a}/stop", {})
        self.wait_state(self.a, "stopped", 300)
        self.gone(self.a, "its stop")
        self.all_gpus("after the stop")
        self.boot("started again", mark)

    def all_gpus(self, when):
        """Another sandbox gets every GPU. Asked before the one that let go starts again: its own start
        would release what it still held."""
        self.wait_free(self.total)
        t = self.create(self.total)
        self.every(t, when)
        self.remove(t)
        self.wait_free(self.total)

    def every(self, sid, when):
        if self.host:
            got = set(self.placed(sid, self.total)["gpus"])
            self.devices = self.devices or got
            self.check(f"{when} another sandbox gets every GPU of the host (PCI address)",
                       len(got) == self.total and got == self.devices and got >= set(self.pid["gpus"]), (got, self.devices, self.pid))
        self.models = self.models or set(self.py(sid, SEE).split())
        u = self.works(sid, self.total)
        if self.nvidia:
            self.cards = self.cards or u
            self.check(f"{when} it has every card (UUID)", len(u) == self.total and u == self.cards and u >= self.card, (u, self.cards, self.card))
        return u

    def boot(self, what, mark):
        self.good("POST", f"/v1/sandboxes/{self.a}/start", {})
        self.wait_state(self.a, "running")
        self.ready(self.a)
        self.check(what, True)
        self.check("the disk is intact", self.py(self.a, "print(open('/root/kept').read())") == mark)
        self.wait_free(self.total - 1)
        if self.host:
            self.pid = self.placed(self.a, 1)
        self.card = self.works(self.a, 1)
        self.mark = mark

    def residue(self):
        self.remove(self.a)
        self.wait_free(self.total)
        # Every GPU at once, so that the second tenant surely has the first one's.
        t1 = self.create(self.total)
        cards = self.every(t1, "after the delete")
        self.refused(1)
        if not self.nvidia:
            self.say("SKIPPED", "GPU memory between tenants: not an NVIDIA GPU")
            self.remove(t1)
            return self.wait_free(self.total)
        nonce = secrets.token_hex(16)

        def covered(rows, who):
            for r in rows:
                part = r["bytes"] / r["total"]
                print(f"    {who} {r['uuid'][:12]}: {r['bytes'] >> 20} of {r['total'] >> 20} MiB ({part:.0%})")
                if part < 0.9:
                    self.say("INCONCLUSIVE", f"{who} reached only {part:.0%} of {r['uuid']}: a remnant could be in the rest")
                    return False
            if {r["uuid"] for r in rows} != cards:
                self.say("INCONCLUSIVE", f"{who} is not on the same cards")
                return False
            return True

        def written(rows):
            good = all(r["records"] > 0 and r["placed"] == r["records"] for r in rows)
            if not good:
                self.say("INCONCLUSIVE", f"tenant A's marks did not read back in full: {rows}")
            return good and covered(rows, "tenant A wrote")

        # Within one tenant: does the driver itself clear what a process leaves?
        ok = written(self.py_json(t1, CUDA, "fill", nonce))
        left = sum(r["marked"] for r in self.py_json(t1, CUDA, "scan", nonce))
        # Then marks that nobody frees: the VM is deleted with the program still holding them.
        nonce = secrets.token_hex(16)
        ok = written(self.py_json(t1, HOLD, CUDA, "hold", nonce)) and ok
        self.exec(t1, "kill -0 $(cat /root/hold.pid)")
        scrub = self.on_host_json(SCRUB) if self.host else None
        self.remove(t1)
        self.wait_free(self.total)
        t2 = self.create(self.total)
        self.scrubbed(scrub)
        rows = self.py_json(t2, CUDA, "scan", nonce)
        found = sum(r["marked"] for r in rows)
        if found:
            self.check("tenant B's CUDA program finds nothing of tenant A's", False,
                       f"{found} of tenant A's records: the host's memory scrub does not work (DEPLOY.md, GPU support)")
        elif ok and covered(rows, "tenant B read"):
            self.check("tenant B's CUDA program finds nothing of tenant A's", True)
        print("    What this shows: memory that CUDA hands to the next tenant, not cleared by it, holds none of the last tenant's marks.")
        print("    What it does not: that the memory was cleared before tenant B's driver started, or anything about the share not reached.")
        print("    A tenant is root and could load a driver of its own that reads the raw memory; that is NOT tested here.")
        print("    Between two processes of one tenant " + ("marks were still readable, so a zero above comes from the reset or the driver's start."
              if left else "the driver had cleared them as well, so the zero above may be the driver's work and not the reset's."))
        self.compute(t2, self.uuids(t2, self.total))
        self.remove(t2)
        self.wait_free(self.total)

    def scrubbed(self, scrub):
        """The host cleared every card after `scrub` was taken (tenant A still had them) and before now (B has them).
        That B finds nothing does not prove it: the driver may have cleared what B can see."""
        if not scrub:
            return self.say("SKIPPED", "the scrub's receipts: PT_GPU_HOST is not set")
        if scrub["command"]:
            return self.say("SKIPPED", f"the scrub's receipts: PT_GPU_SCRUB_CMD={scrub['command']} runs in place of the agent's own scrub, and the agent keeps nothing of what it says")
        if not scrub["builtin"]:
            return self.not_here("the memory scrub between tenants", "this host agent has none, and PT_GPU_SCRUB_CMD is not set")
        got = receipts(self.on_host(f"journalctl -u platinum-host-agent -o short-unix --no-pager --since @{int(scrub['now'])}"),
                       scrub["now"], self.on_host_json(SCRUB)["now"])
        self.check(f"the agent's journal has a receipt for each of the {self.total} GPUs between tenant A and tenant B",
                   len(got) == self.total and set(got) == self.devices and {u for _, _, u in got.values()} == self.cards, got or "none")
        size = {u: self.memory.get(u, 0) for _, _, u in got.values()}   # not the receipt's own total: that would prove itself
        self.check(f"each says that at least {SCRUB_COVERAGE}% of the memory nvidia-smi shows was cleared",
                   bool(got) and all(0 < n <= of and SCRUB_COVERAGE * size[u] <= 100 * n <= 100 * size[u] for n, of, u in got.values()), (got, size))

    def gpu_type(self):
        """The card by name and by PCI id: placed, kept over a stop and a start. What no host has: refused."""
        if not self.models:
            raise Bad("the GPUs' PCI ids are not known: no sandbox had every GPU")
        names = gpu_names()
        code, b, extra = self.ask(1, 600, gpu_type="no-such-gpu")
        valid = b.get("valid_gpu_types")
        self.check("gpu_type no-such-gpu → 400 gpu_type_unavailable, with the types there are",
                   (code, b.get("code")) == (400, "gpu_type_unavailable") and not extra and isinstance(valid, list), (code, b))
        if extra:
            self.remove(extra)
        if len(self.models) > 1:
            return self.say("SKIPPED", f"a create with a gpu_type: this host mixes {' '.join(sorted(self.models))}, and such a host takes none")
        model = next(iter(self.models))
        name = names.get(model)
        if not isinstance(valid, list):
            raise Bad("no list of valid types to go on with")
        self.check(f"{name or model} is among the valid types", (name or model) in valid, valid)
        other = next(n for n in names.values() if n != name and n not in valid)
        code, b, extra = self.ask(1, 600, gpu_type=other)
        self.check(f"gpu_type {other}, a real model that is not here → 400 gpu_type_unavailable", (code, b.get("code")) == (400, "gpu_type_unavailable") and not extra, (code, b))
        if extra:
            self.remove(extra)
        if not name:
            print(f"    note: {model} has no name in gpuModels.ts, so it is asked for by its id only")
        for t in filter(None, (name, model)):
            sid = self.create(1, gpu_type=t)
            self.typed(sid, t, model, "created")
            self.good("POST", f"/v1/sandboxes/{sid}/stop", {})
            self.wait_state(sid, "stopped", 300)
            self.gone(sid, "its stop")
            self.good("POST", f"/v1/sandboxes/{sid}/start", {})
            self.wait_state(sid, "running")
            self.ready(sid)
            self.typed(sid, t, model, "started again")
            self.remove(sid)
            self.wait_free(self.total)

    def typed(self, sid, t, model, when):
        row, seen = self.good("GET", f"/v1/sandboxes/{sid}"), self.py(sid, SEE).split()
        self.check(f"{when} with gpu_type {t}: the sandbox says so, and has one {model}", row.get("gpuType") == t and seen == [model], (row.get("gpuType"), seen))

    def pytorch(self):
        name = self.torch or "cuda-pytorch"
        if self.nvidia is False:
            return self.not_here("PyTorch", "not an NVIDIA GPU")
        # The published one is listed under the name of its version, cuda-pytorch-<version>, and a create may leave that out.
        ours = lambda t: t == name or name == "cuda-pytorch" and t.startswith("cuda-pytorch-")
        rows = [r for r in self.rows("/v1/templates", "name", "state") if ours(r["name"])]
        if not rows and not self.torch:
            return self.not_here("PyTorch", f"there is no template {name}")
        if not any(r["state"] == "ready" for r in rows):
            raise Bad(f"template {name} is not ready: {[r['state'] for r in rows] or 'there is none'}")
        sid = self.create(self.total, marker=True, template=name)
        self.uuids(sid, self.total)
        r = self.job(sid, TORCH, secrets.randbits(32))
        print(f"    torch {r.get('torch')}, CUDA {r.get('cuda')}: {[c.get('name') for c in r.get('cards') or []]}")
        self.check("torch.cuda.is_available()", r.get("available") is True, r.get("available"))
        self.check(f"torch.cuda.device_count() is {self.total}", r.get("count") == self.total, r.get("count"))
        cards = r.get("cards") or []
        self.check("torch multiplied on every one of them", [c.get("device") for c in cards] == [f"cuda:{i}" for i in range(self.total)], cards)
        self.check("each product is the CPU's, to the bit", bool(r.get("cpu")) and bool(cards) and all(c.get("product") == r["cpu"] for c in cards), r)
        self.remove(sid)
        self.wait_free(self.total)

    def agent(self):
        self.a = self.create(1)
        self.pid = self.placed(self.a, 1)
        card = self.works(self.a, 1)
        show = "systemctl show -p MainPID --value platinum-host-agent"
        before = self.on_host(show)
        self.on_host("systemctl restart platinum-host-agent")
        self.agent_up()
        after = self.on_host(show)
        self.check("the host agent is a new process", before != after and int(after or 0) > 1, (before, after))
        time.sleep(SETTLE)
        self.wait_free(self.total - 1)
        self.check("the sandbox is still running", self.state(self.a) == "running")
        self.check("the same hypervisor holds the same device", self.vmm(self.a) == self.pid, self.pid)
        self.check("the guest has the same card", self.works(self.a, 1) == card)
        if self.total < 2:
            self.refused(1)
            return self.say("SKIPPED", "a new sandbox beside it after the restart: there is only one GPU")
        b = self.create(1)
        self.check("a new sandbox gets another device", not set(self.placed(b, 1)["gpus"]) & set(self.pid["gpus"]))
        u = self.works(b, 1)
        if self.nvidia:
            self.check("and another card (UUID), which works", len(u) == 1 and not u & card, u)
        self.remove(b)
        self.wait_free(self.total - 1)

    def usage(self):
        if not self.a:   # no agent step made one
            self.a = self.create(1)

        def read():
            b = self.good("GET", f"/v1/sandboxes/{self.a}/usage")
            v = b.get("gpu_seconds")
            if not number(v):
                raise Bad(f"usage has no gpu_seconds: {str(b)[:300]}")
            return time.time(), float(v), b
        price = self.price()
        low, high = price or (0, 0)
        org0 = self.charged() if high else None
        t0, u0, b = read()
        time.sleep(USAGE_WINDOW)
        t1, u1, b = read()
        wall, slack = t1 - t0, USAGE_WINDOW / 2
        self.check(f"{wall:.0f} s with one GPU added {u1 - u0:.0f} GPU-seconds (±{slack:.0f}: written once a minute)",
                   abs((u1 - u0) - wall) <= slack and u1 > u0, (u0, u1))
        costs, total = b.get("cost_breakdown_usd"), b.get("cost_usd")   # every control plane has both, GPUs priced or not
        parts = list(costs.values()) if isinstance(costs, dict) else []
        self.check("the sandbox's cost is the sum of its parts, the GPU's too, and none is below 0",
                   bool(parts) and all(number(v) and v >= 0 for v in (total, *parts)) and abs(total - sum(parts)) <= 1e-5, (total, costs))
        cost = costs.get("gpu") if isinstance(costs, dict) else None
        if price is None and "gpu_hours" not in b:
            self.check("no charge for a GPU whose price is not published", not cost, cost)
            return self.not_here("GPU pricing", "/v1/gpu/capacity lists no models with a price")
        hours = b.get("gpu_hours")
        self.check("gpu_hours is gpu_seconds in hours", number(hours) and hours > 0 and abs(hours - u1 / 3600) <= 0.001, (hours, u1))
        if not high:
            self.check("a GPU without a price costs nothing", number(cost) and cost == 0, cost)
            return self.not_here("GPU pricing", "no price is set for this model")
        rate = f"${low}/h" if low == high else f"${low} to ${high}/h, by its board,"

        def fits(usd, secs, low, high):   # GPU-seconds are rounded to a second, dollars to a millionth
            return number(usd) and low * (secs - 1) / 3600 * 0.999 - 2e-6 <= usd <= high * (secs + 1) / 3600 * 1.001 + 2e-6
        what = f"{u1:.0f} GPU-seconds at {rate} cost ${low * u1 / 3600:.4f}" + (f" to ${high * u1 / 3600:.4f}" if low != high else "")
        # What rounding forgives must not hide a charge that is missing, or below nothing.
        if not self.check(what, fits(cost, u1, low, high) and (cost > 0 or low == 0 == cost), cost):
            return
        if low == 0 == cost:   # a board of this type may be free. That this one is, or that nobody charged for it, look the same
            org = self.charged()
            self.check("the organization is not charged for it either", org == org0, (org0, org))
            return self.say("SKIPPED", f"the charge for a GPU: this type costs {rate} and this sandbox nothing. Set one price for the type for this run")
        # The organization's own count, over the same time. Its other GPU sandboxes have ended: only this one adds to it.
        seen = []

        def grown():
            org, (_, u, _) = self.charged(), read()
            seen[:] = [round(org[0] - org0[0], 1), round(org[1] - org0[1], 1), u - u0]
            return seen[0] >= u1 - u0 - 1
        try:
            self.poll("the organization's GPU-seconds", 180, grown)
        except Failed:
            raise
        except Bad as e:
            raise Bad(f"{e}: sandbox.uptime/gpu grew by {seen} (GPU-seconds, millionths of a dollar, the sandbox's own GPU-seconds)")
        units, micros, own = seen
        self.check(f"meanwhile the organization's sandbox.uptime/gpu grew by {units:.0f} GPU-seconds, as the sandbox's did (±{slack:.0f})", abs(units - own) <= slack, seen)
        own = [max(low, (cost - 2e-6) * 3600 / (u1 + 1)), min(high, (cost + 2e-6) * 3600 / (u1 - 1))]   # the rate the sandbox was charged
        self.check(f"and by what they cost at {rate} as the sandbox pays", micros > 0 and fits(micros / 1e6, units, *own), (seen, own))

    def charged(self):
        """(GPU-seconds, millionths of a dollar) of the organization since this run began."""
        events = self.good("GET", f"/v1/billing/usage?since_ms={int(self.began * 1000)}").get("by_event")
        if not isinstance(events, dict):
            raise Failed(f"/v1/billing/usage has no by_event: {str(events)[:200]}")
        e = events.get("sandbox.uptime/gpu", {"units": 0, "micros": 0})   # no GPU charged yet: no such event
        if not isinstance(e, dict) or not number(e.get("units")) or not number(e.get("micros")):
            raise Failed(f"/v1/billing/usage: sandbox.uptime/gpu is {str(e)[:200]}")
        return e["units"], e["micros"]

    def price(self):
        """(lowest, highest) dollars an hour of the sandbox's type; its boards may be priced apart. (0, 0): not charged.
        None: this control plane publishes no prices."""
        b = self.good("GET", "/v1/gpu/capacity")
        if "models" not in b:
            return None
        models = b["models"]
        if not isinstance(models, list) or not all(isinstance(m, dict) and isinstance(m.get("type"), str) for m in models):
            raise Bad(f"/v1/gpu/capacity: models is {str(models)[:300]}")
        names, seen = gpu_names(), self.py(self.a, SEE).split()
        ours = {names.get(seen[0], seen[0]), seen[0]} if len(seen) == 1 else set()
        rows = [m for m in models if m["type"] in ours]
        if len(rows) != 1:
            raise Bad(f"/v1/gpu/capacity: not one price for the sandbox's {seen}: {str(models)[:300]}")
        one, low, high = (rows[0].get(k, "missing") for k in ("price_usd_hour", "price_usd_hour_min", "price_usd_hour_max"))
        if not (number(low) and number(high) and 0 <= low <= high < float("inf") and (one is None if low != high else number(one) and one == low)):
            raise Bad(f"/v1/gpu/capacity: the price of {rows[0]['type']} is {one!r}, from {low!r} to {high!r}")
        return low, high

    def org_limit(self):
        """One GPU over the limit: no create, no start. The limit itself is only read. It is judged before the hosts
        are, so 429 is the answer although no host has such a GPU free either: 503 would mean that nobody looked."""
        if self.limit() is None:
            return self.not_here("the organization's GPU limit", "/v1/auth/orgs/quota has no pool.gpus")
        used, cap = self.limit()
        self.check("the organization's usage counts the one GPU that runs", used == 1, used)
        if cap is None:
            return self.say("SKIPPED", "the organization's GPU limit: it has none")

        def refused(what, code, answer):
            got = (code, answer.get("code"), answer.get("resource"))
            self.check(f"{what} over the limit → 429, code pool_exceeded, resource gpus", got == (429, "pool_exceeded", "gpus"), got)
        over = cap - used + 1
        if over > MOST_GPUS:
            self.say("SKIPPED", f"a create over the organization's GPU limit of {cap}: one create takes at most {MOST_GPUS}. Set maxTotalGpus to {self.total} for this run (DEPLOY.md)")
        else:
            code, answer, extra = self.ask(over, 600)
            refused(f"a create of {over} GPU(s), one", code, answer)
            if extra:
                self.remove(extra)
        if cap > self.total:
            return self.say("SKIPPED", f"a start over the organization's GPU limit: the {self.total} GPU(s) here cannot reach its {cap}. Set maxTotalGpus to {self.total} for this run (DEPLOY.md)")
        # Stopped, it holds none. Others then take all that the limit allows.
        self.good("POST", f"/v1/sandboxes/{self.a}/stop", {})
        self.wait_state(self.a, "stopped", 300)
        self.gone(self.a, "its stop")
        self.wait_free(self.total)
        full = self.create(cap)
        self.check(f"the organization is at its limit of {cap}", self.limit() == (cap, cap), self.limit())
        code, answer = self.api("POST", f"/v1/sandboxes/{self.a}/start", {})
        refused("a start", code, answer)
        self.check("the sandbox that was not started is still stopped", self.state(self.a) == "stopped")
        self.remove(full)
        self.wait_free(self.total)
        self.good("POST", f"/v1/sandboxes/{self.a}/start", {})
        self.wait_state(self.a, "running")
        self.ready(self.a)
        self.check("with room under the limit it starts", True)
        self.wait_free(self.total - 1)

    def quarantine(self):
        """A card whose memory could not be cleared is out of service, alone, until it is cleared."""
        self.wait_free(self.total)
        if len(self.devices) != self.total:
            raise Bad(f"the GPUs' PCI addresses are not known: {self.devices}")
        bdf = sorted(self.devices)[0]

        def states():
            rows = self.rows("/internal/admin/hosts.json", "state", admin=True)
            lists = [{g.get("bdf"): {k: g.get(k) for k in ("state", "why")} for g in (h.get("metadata") or {}).get("gpus") or []} for h in rows if h["state"] == "ready"]
            ours = [g for g in lists if set(g) == self.devices]
            if len(ours) != 1:
                raise Bad(f"{len(ours)} ready hosts list the GPUs {' '.join(sorted(self.devices))}, want 1")
            return ours[0]

        def mend():
            self.on_host_py(DRILL, "mend", self.tag)
            self.agent_up()
        self.undo[f"the scrub of {bdf} on the host (systemd drop-in zz-gpu-drill.conf)"] = mend
        self.on_host_py(DRILL, "break", self.tag, bdf)
        self.agent_up()
        self.poll(f"{bdf} quarantined", 300, lambda: states()[bdf].get("state") == "quarantined")
        now = states()
        self.check(f"{bdf} is quarantined, and the reason is its scrub", "scrub" in str(now[bdf].get("why")), now[bdf])
        self.poll("the control plane one GPU short", 120, lambda: self.capacity() == (self.total - 1, self.total - 1))
        self.check(f"the control plane counts {self.total - 1} of {self.total} GPUs", True)
        self.check("no other card is quarantined", not [g for b, g in now.items() if b != bdf and g.get("state") == "quarantined"], now)
        if self.total > 1:
            sid = self.create(1)
            self.check("a sandbox gets another card", bdf not in self.placed(sid, 1)["gpus"])
            self.remove(sid)
        self.put_back()
        if self.undo:
            raise Bad("the host is not back as it was")
        self.wait_free(self.total)
        sid = self.create(self.total)
        self.every(sid, "after the drill")
        self.remove(sid)
        self.wait_free(self.total)

    def last(self):
        self.remove(self.a)
        self.wait_free(self.total)

    def kill(self):
        mark = secrets.token_hex(8)
        self.py(self.a, "import os,sys; f=open('/root/kept','w'); f.write(sys.argv[1]); f.flush(); os.fsync(f.fileno()); os.sync()", mark)
        v = self.placed(self.a, 1)
        self.vmm(self.a, "kill", v["pid"], v["start"])
        self.check("its hypervisor, and only that, was killed", self.vmm(self.a, "gone", 60) == [])
        self.poll("the sandbox reported failed-start", 300, lambda: self.state(self.a) == "failed-start")
        self.all_gpus("after the kill -9")
        self.boot("it starts again from its disk after the kill -9", mark)
        self.remove(self.a)
        self.wait_free(self.total)

    def cleanup(self):
        """Put back what is changed. Delete the ids this run's own creates answered with, lost answers asked for again by their key.
        A name or metadata never makes a sandbox deletable: anyone can use the same."""
        for left in (2, 1, 0):
            if self.undo:   # first: without the host agent nothing is deleted
                self.put_back()
            for what, fn in [(s, self.remove) for s in self.made] + [(k, self.recover) for k in self.lost]:
                try:
                    fn(what)
                    if fn == self.remove:
                        print(f"    deleted {what}")
                except Bad as e:
                    if not left:
                        self.say("FAIL", f"{what}: {e}")
            if not self.made and not self.lost and not self.undo:
                break
            time.sleep(POLL)
        for what in self.undo:
            self.say("FAIL", f"STILL CHANGED, put it back by hand: {what}")
        for sid in self.made:
            self.say("FAIL", f"{sid} may still be running: delete it by hand")
        for body in self.lost.values():
            self.say("FAIL", f"a create's answer was lost and a sandbox named {body['name']} may be running: look at it and delete it by hand")
        for page in range(50):   # only to tell a person
            code, rows = self.call("GET", f"/v1/sandboxes?limit=200&offset={200 * page}")
            if code != 200 or not isinstance(rows, list):
                self.say("FAIL", f"could not look for copies of this run's sandboxes: HTTP {code}, {type(rows).__name__}")
                break
            for row in rows:
                if isinstance(row, dict) and self.copy_of_ours(row):
                    self.say("INCONCLUSIVE", f"{row.get('id')} says it is a copy of a sandbox of this run: NOT deleted, look at it and delete it by hand")
            if len(rows) < 200:
                break

    def interrupted(self, *_):
        """Only the first signal interrupts. One more must not end the cleanup it began, nor (a handler, unlike "ignore",
        is not passed on) the ssh that the cleanup runs."""
        if not self.stopping:
            self.deaf()
            raise KeyboardInterrupt

    def deaf(self):
        self.stopping = True
        for s in SIGNALS:
            signal.signal(s, signal.SIG_IGN)

    def steps(self):
        """Every step. Returns why it stopped early, or None."""
        try:
            self.step("1. idle GPUs, and a host that answers", self.start)
            for title, fn in (("2. a sandbox with one GPU", self.first), ("3. a second one gets another GPU", self.second),
                              ("4. what needs a memory image is refused", self.unsupported),
                              ("5. stop gives the GPU back, start claims one and keeps the disk", self.restart),
                              ("6. all GPUs in one sandbox, and what the next tenant can read", self.residue)):
                self.step(title, fn)
                if not self.a:
                    raise Abort("no sandbox with a GPU to go on with")
            self.a = None
            self.step("7. a GPU model by name, by PCI id, and one that is not here", self.gpu_type)
            self.step("8. PyTorch on every GPU", self.pytorch)
            if self.host:
                self.step("9. the host agent restarts under a live GPU sandbox", self.agent)
            else:
                self.say("SKIPPED", "agent restart and kill -9: PT_GPU_HOST is not set")
            if self.host and not self.a:
                raise Abort("no sandbox with a GPU to go on with")
            self.step("10. GPU time in usage, and its price", self.usage)
            if not self.a:
                raise Abort("no sandbox with a GPU to go on with")
            self.step("11. the organization's GPU limit", self.org_limit)
            if self.host:
                self.step("12. kill -9 of one hypervisor", self.kill)
            else:
                self.step("12. the last sandbox gives its GPU back", self.last)
            if self.drill:
                self.step("13. a card that could not be scrubbed leaves service", self.quarantine)
        except (Abort, Bad) as e:
            return str(e)
        except Exception as e:   # a hole in this script must not read as a pass
            return f"{type(e).__name__}: {e}"

    def main(self):
        stopped = None
        self.total = 0
        try:   # an interrupt anywhere in here comes out at its one except, and none comes after it
            for s in SIGNALS:
                signal.signal(s, self.interrupted)
            stopped = self.steps()
            self.deaf()
        except KeyboardInterrupt:
            stopped = "interrupted"
        print("\n\033[1m── cleanup\033[0m", flush=True)
        try:
            self.cleanup()
        except Exception as e:
            self.say("FAIL", f"cleanup: {type(e).__name__}: {e}; look for sandboxes named {self.tag}-* by hand")
        if stopped:
            print(f"\nSTOPPED EARLY: {self.clean(stopped)}")
        print("\n" + "   ".join(f"{k} {v}" for k, v in self.n.items()))
        if stopped:
            return 2
        bad = self.n["FAIL"] + self.n["INCONCLUSIVE"] + (self.n["SKIPPED"] if self.strict else 0)
        without = []
        if self.absent:
            without.append("; ".join(dict.fromkeys(self.absent)) + " (NOT HERE above)")
        if self.n["SKIPPED"]:
            without.append("what is SKIPPED above")
        if not self.drill:
            without.append("the quarantine drill")
        passed = self.n["PASS"] and not bad
        print("RESULT: " + ("PASSED" + "".join(", without " + w for w in without) if passed else "NOT PASSED"))
        return 0 if passed else 1


if __name__ == "__main__":
    if not set(sys.argv[1:]) <= {"--strict", "--drill-quarantine"}:
        print("usage: gpu_sandbox_e2e.py [--strict] [--drill-quarantine]"); sys.exit(2)
    missing = [k for k in ("PT_API_URL", "PT_API_KEY", "PT_GPU_TPL") if not os.environ.get(k)]
    if missing:
        print("set " + ", ".join(missing)); sys.exit(2)
    sys.exit(Run(os.environ, "--strict" in sys.argv, "--drill-quarantine" in sys.argv).main())
