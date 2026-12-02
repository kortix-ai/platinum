# Accuracy of ddddocr on a labelled synthetic set from the `captcha` package (BSD), N images per style.
# python -I bench/ocr/eval_text.py N
import sys, random, time, io, json
import ddddocr
from captcha.image import ImageCaptcha

N = int(sys.argv[1]) if len(sys.argv) > 1 else 100
rnd = random.Random(42)
alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
gen = ImageCaptcha(width=160, height=60)
models = {"default": ddddocr.DdddOcr(show_ad=False), "beta": ddddocr.DdddOcr(show_ad=False, beta=True)}
res = {}
for name, o in models.items():
    ok = 0; ms = []
    r2 = random.Random(42); random.seed(7)
    for i in range(N):
        label = "".join(r2.choice(alphabet) for _ in range(r2.choice([4, 5, 6])))
        buf = io.BytesIO(); gen.write(label, buf, format="png")
        t = time.perf_counter(); out = o.classification(buf.getvalue()); ms.append((time.perf_counter() - t) * 1000)
        if out.upper() == label: ok += 1
    ms.sort()
    res[name] = {"n": N, "exact_case_insensitive": ok, "rate": round(ok / N, 3), "p50_ms": round(ms[N // 2], 1)}
print(json.dumps(res))
