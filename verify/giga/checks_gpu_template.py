"""The CUDA + PyTorch template (infra/templates/cuda-pytorch): in a sandbox PyTorch loads and is a CUDA build, and the
three parts of the driver are one version; and the published ones are listed only to an org with GPU access.

Needs no GPU: the template boots without one and skips loading the driver. Only a GPU host shows that PyTorch computes on
the card; that is verify/p1-wave11-gpu-sandbox-e2e.sh's job. A target without the template has nothing to boot, and the
note says so."""
import re

from core import Fail, check

GPU_TEMPLATE = re.compile(r"cuda|cuda-pytorch|(own-)?cuda-pytorch-[0-9][0-9.]*-[0-9a-f]{8}", re.I)  # GPU_TEMPLATE_NAME in apps/api/src/gpuTemplate.ts

# Metadata only for the modules: they load where a GPU is attached.
PROBE = r"""
set -e
mod=$(modinfo -F version /lib/modules/*/updates/nvidia.ko)
echo "module=$mod"
echo "user=$(dpkg-query -W -f '${Version}' 'libnvidia-compute-*-server' | cut -d- -f1)"
ls /lib/firmware/nvidia/$mod/gsp_*.bin >/dev/null && echo "firmware=$mod"
echo "kernel=$(uname -r) $(ls /lib/modules/*/updates/nvidia.ko)"
python3 -c 'import torch, torchvision; print("torch=" + torch.__version__); print("cuda=" + str(torch.version.cuda))'
df -BM --output=avail / | tail -1 | sed 's/ *\([0-9]*\)M/free_mb=\1/'
"""


@check("gpu.pytorch_template", "template", cost="heavy")
def gpu_pytorch_template(ctx):
    """In a sandbox from the ready cuda-pytorch template: torch imports with CUDA, the kernel module is the running
    kernel's and of the same version as libcuda and the firmware, and at least 20 GB of the disk is free."""
    code, rows, _ = ctx.req("GET", "/v1/templates")
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"template list -> HTTP {code}: {str(rows)[:200]}")
    ready = [t for t in rows if str(t.get("name", "")).startswith("cuda-pytorch") and t.get("state") == "ready"]
    ctx.metric("pytorch_template_seen", len(ready))
    if not ready:
        return ctx.note("no ready cuda-pytorch template on this target: nothing to boot")
    sid, _ = ctx.create(template=ready[0]["id"], shape=(4, 16384, 40))
    out = ctx.exec(sid, PROBE, timeout_ms=240000)[0]
    got = dict(line.split("=", 1) for line in out.splitlines() if "=" in line)
    if not got.get("module") or not got["module"] == got.get("user") == got.get("firmware"):
        raise Fail(f"the driver's parts differ: {out[:300]!r}")
    kernel, _, module = got.get("kernel", "").partition(" ")
    if f"/lib/modules/{kernel}/" not in module:
        raise Fail(f"the guest runs {kernel}, the driver was built for {module}")
    if "+cu" not in got.get("torch", "") or got.get("cuda") in (None, "", "None"):
        raise Fail(f"PyTorch is not a CUDA build: {out[:300]!r}")
    if int(got.get("free_mb", 0)) < 20000:
        raise Fail(f"{got.get('free_mb')} MB free of a 40 GB disk")
    ctx.metric("root_free_mb", int(got["free_mb"]))
    ctx.note(f"{ready[0]['name']}: torch {got['torch']}, driver {got['module']}, {got['free_mb']} MB free")


@check("gpu.builtin_template", "template", cost="light")
def gpu_builtin_template(ctx):
    """An org without GPU access is listed no global GPU template, and a create with GPUs that names none is refused for
    the access (403 gpu_not_enabled), not for the size of a template the org is not shown. An org with access is listed
    the published version once there is one; nothing is created for it, as that would take a GPU."""
    code, me, _ = ctx.req("GET", "/v1/auth/me")
    if code != 200:
        raise Fail(f"/v1/auth/me -> HTTP {code}")
    on = bool((me.get("features") or {}).get("gpuEnabled"))
    code, rows, _ = ctx.req("GET", "/v1/templates")
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"template list -> HTTP {code}: {str(rows)[:200]}")
    names = [str(t.get("name")) for t in rows if t.get("global")]
    gpu = [n for n in names if GPU_TEMPLATE.fullmatch(n)]
    ctx.metric("global_templates_seen", len(names))
    ctx.metric("global_gpu_templates_seen", len(gpu))
    if on:
        return ctx.note(f"the org has GPU access and is listed {gpu or 'no published GPU template: none on this target'}")
    if gpu:
        raise Fail(f"an org without GPU access is listed {gpu}")
    base = next((t for t in rows if t.get("name") == "pt-base" and t.get("state") == "ready"), None)
    if not base:   # such a create would build the default image first
        return ctx.note(f"no GPU access: {len(names)} global templates listed, none for GPUs; no pt-base here to create from")
    size = {"cpu": base["defaultCpu"], "ram_mb": base["defaultRamMb"], "disk_gb": base["defaultDiskGb"]}
    code, body, _ = ctx.req("POST", "/v1/sandboxes", {"gpus": 1, **size})
    if code != 403 or (body or {}).get("code") != "gpu_not_enabled":
        raise Fail(f"a create with GPUs and no template -> HTTP {code} {str(body)[:200]}, expected 403 gpu_not_enabled")
    ctx.note(f"no GPU access: {len(names)} global templates listed, none for GPUs; a create with GPUs -> 403 gpu_not_enabled")
