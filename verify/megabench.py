"""Single-process GPU bench: matmul TFLOPS sweep + memcpy + ResNet50 inference + attention.
Runs everything in ONE CUDA context so we only init once — multi-process runs can wedge
the device on T4-class passthrough by leaving CUDA contexts unclaimed across forks.

Reproduce inside a sandbox of the cuda template (infra/templates/cuda) spawned with `gpus: 1`:

    pip3 install --break-system-packages --no-cache-dir torchvision \\
        --index-url https://download.pytorch.org/whl/cu121
    python3 verify/megabench.py | tee bench.json

The output is one JSON document with `gpu`, `matmul`, `memcopy_GBps`,
`resnet50_fp16`, `attention_seq1024`, and `vram_after_mib` sections.
"""
import torch, time, json, sys
out = {"timings_ms": {}}

t0 = time.perf_counter()
warm = torch.randn(8, 8, device="cuda")
torch.cuda.synchronize()
out["timings_ms"]["cuda_init"] = round((time.perf_counter() - t0) * 1000, 1)

out["gpu"] = {
    "name": torch.cuda.get_device_name(0),
    "compute_cap": torch.cuda.get_device_capability(0),
    "vram_mib": torch.cuda.get_device_properties(0).total_memory // 1024**2,
    "sm_count": torch.cuda.get_device_properties(0).multi_processor_count,
}

matmul = []
for dt, name in [(torch.float16, "fp16"), (torch.float32, "fp32")]:
    for N in (1024, 2048, 4096):
        a = torch.randn(N, N, dtype=dt, device="cuda"); b = torch.randn(N, N, dtype=dt, device="cuda")
        for _ in range(3): c = a @ b
        torch.cuda.synchronize()
        I = 30 if N <= 2048 else 8
        t0 = time.perf_counter()
        for _ in range(I): c = a @ b
        torch.cuda.synchronize()
        T = (time.perf_counter() - t0) / I
        matmul.append({"dt": name, "N": N, "ms": round(T * 1000, 3), "tflops": round((2 * N**3 / T) / 1e12, 2)})
        del a, b, c; torch.cuda.empty_cache()
out["matmul"] = matmul

memcopy = {}
for sz_mib in (256, 1024):
    n = sz_mib * 1024 * 1024 // 4
    x = torch.empty(n, dtype=torch.float32, device="cuda")
    y = torch.empty_like(x)
    for _ in range(3): y.copy_(x)
    torch.cuda.synchronize()
    I = 50
    t0 = time.perf_counter()
    for _ in range(I): y.copy_(x)
    torch.cuda.synchronize()
    dt = time.perf_counter() - t0
    memcopy[f"{sz_mib}MiB_d2d"] = round((sz_mib * 1024 * 1024 * I * 2) / dt / 1e9, 1)
    del x, y; torch.cuda.empty_cache()
out["memcopy_GBps"] = memcopy

from torchvision.models import resnet50
print("Loading ResNet50…", file=sys.stderr, flush=True)
model = resnet50(weights=None).half().cuda().eval()
inf = []
for bs in (1, 8, 32, 64):
    x = torch.randn(bs, 3, 224, 224, dtype=torch.float16, device="cuda")
    with torch.no_grad():
        for _ in range(5): _ = model(x)
        torch.cuda.synchronize()
        I = 30
        t0 = time.perf_counter()
        for _ in range(I): _ = model(x)
        torch.cuda.synchronize()
        dt = (time.perf_counter() - t0) / I
    inf.append({"batch": bs, "ms_per_batch": round(dt * 1000, 2), "imgs_per_s": round(bs / dt, 1)})
    del x
out["resnet50_fp16"] = inf
del model; torch.cuda.empty_cache()

H, D, S = 16, 64, 1024
attn = []
for bs in (1, 4):
    q = torch.randn(bs, H, S, D, dtype=torch.float16, device="cuda")
    k = torch.randn(bs, H, S, D, dtype=torch.float16, device="cuda")
    v = torch.randn(bs, H, S, D, dtype=torch.float16, device="cuda")
    for _ in range(3):
        sc = (q @ k.transpose(-2, -1)) / (D ** 0.5)
        p = torch.softmax(sc, dim=-1)
        o = p @ v
    torch.cuda.synchronize()
    I = 50
    t0 = time.perf_counter()
    for _ in range(I):
        sc = (q @ k.transpose(-2, -1)) / (D ** 0.5)
        p = torch.softmax(sc, dim=-1)
        o = p @ v
    torch.cuda.synchronize()
    T = (time.perf_counter() - t0) / I
    attn.append({"batch": bs, "seq": S, "ms": round(T * 1000, 2)})
    del q, k, v, sc, p, o; torch.cuda.empty_cache()
out["attention_seq1024"] = attn

free, total = torch.cuda.mem_get_info()
out["vram_after_mib"] = {"free": free // 1024**2, "total": total // 1024**2}
print(json.dumps(out, indent=2))
