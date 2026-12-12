"""Run the solver N times against a demo page and append one JSON line per attempt.

  python bench/run.py --mode ours|hardened --site recaptcha|hcaptcha|hcaptcha-test|2captcha \
      --prefer audio|image --n 5 --out results.jsonl

Each attempt starts a fresh browser (fresh profile), connects over CDP like a Platinum client,
and records the outcome, wall time, and the solver process's CPU seconds and peak RSS."""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
import time
from pathlib import Path

import psutil

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from launch import Browser  # noqa: E402
from platinum_captcha import solve_page  # noqa: E402
from platinum_captcha.models import load_scorer, load_stt  # noqa: E402

SITES = {
    "recaptcha": "https://www.google.com/recaptcha/api2/demo",
    "hcaptcha": "https://accounts.hcaptcha.com/demo",
    "hcaptcha-test": "https://accounts.hcaptcha.com/demo?sitekey=10000000-ffff-ffff-ffff-000000000001",
    "2captcha": "https://2captcha.com/demo/recaptcha-v2",
}


def tree_cpu_rss(pid: int) -> tuple[float, int]:
    if pid < 0:
        return 0.0, 0
    try:
        p = psutil.Process(pid)
        ps = [p, *p.children(recursive=True)]
    except psutil.NoSuchProcess:
        return 0.0, 0
    cpu = rss = 0
    for q in ps:
        try:
            t = q.cpu_times()
            cpu += t.user + t.system
            rss += q.memory_info().rss
        except psutil.NoSuchProcess:
            pass
    return cpu, rss


async def attempt(args, stt, scorer) -> dict:
    from playwright.async_api import async_playwright

    if args.mode == "platinum":
        from platinum_browser import PlatinumBrowser

        b = PlatinumBrowser(f"stealth-captcha-image-{int(time.time())}")
    else:
        b = Browser(args.mode)
    me = psutil.Process()
    rec: dict = {"mode": args.mode, "site": args.site, "prefer": args.prefer, "ts": time.time()}
    try:
        ws = b.start()
        async with async_playwright() as pw:
            br = await pw.chromium.connect_over_cdp(ws, timeout=60000)
            ctx = br.contexts[0]
            page = ctx.pages[0] if ctx.pages else await ctx.new_page()
            await page.goto(SITES[args.site], wait_until="load", timeout=45000)
            await asyncio.sleep(2.0)
            c0, (bc0, _) = me.cpu_times(), tree_cpu_rss(b.pid())
            peak = [me.memory_info().rss, 0]

            async def sample():
                while True:
                    peak[0] = max(peak[0], me.memory_info().rss)
                    peak[1] = max(peak[1], tree_cpu_rss(b.pid())[1])
                    await asyncio.sleep(0.5)

            s = asyncio.create_task(sample())
            out = await solve_page(page, stt=stt, scorer=scorer, prefer=args.prefer, max_rounds=args.rounds)
            s.cancel()
            c1, (bc1, _) = me.cpu_times(), tree_cpu_rss(b.pid())
            rec.update(out.as_dict())
            rec["solver_cpu_s"] = round(c1.user + c1.system - c0.user - c0.system, 2)
            rec["solver_peak_rss_mb"] = round(peak[0] / 2**20)
            rec["browser_cpu_s"] = round(bc1 - bc0, 2)
            rec["browser_peak_rss_mb"] = round(peak[1] / 2**20)
            if args.shot:
                await page.screenshot(path=f"{args.shot}-{int(rec['ts'])}.png")
            await br.close()
    except Exception as e:  # noqa: BLE001
        rec.update(solved=False, how="error", notes=[repr(e)[:400]])
    finally:
        b.stop()
    return rec


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", default="ours")
    ap.add_argument("--site", default="recaptcha", choices=SITES)
    ap.add_argument("--prefer", default="audio")
    ap.add_argument("--stt", default="base.en")
    ap.add_argument("--clip", default=os.environ.get("PT_CLIP_DIR"))
    ap.add_argument("--n", type=int, default=1)
    ap.add_argument("--rounds", type=int, default=5)
    ap.add_argument("--gap", type=float, default=20.0, help="seconds between attempts")
    ap.add_argument("--out", default="results.jsonl")
    ap.add_argument("--shot", default=None)
    args = ap.parse_args()
    me = psutil.Process()
    r0 = me.memory_info().rss
    t = time.monotonic()
    stt = load_stt(args.stt) if args.stt != "none" else None
    scorer = load_scorer(clip_dir=args.clip) if args.clip else None
    load = {"model_load_s": round(time.monotonic() - t, 2), "model_rss_mb": round((me.memory_info().rss - r0) / 2**20)}
    print(json.dumps(load), flush=True)
    for i in range(args.n):
        if i:
            await asyncio.sleep(args.gap)
        rec = await attempt(args, stt, scorer)
        rec.update(load, stt=args.stt, clip=bool(args.clip))
        line = json.dumps(rec)
        print(line, flush=True)
        with open(args.out, "a") as f:
            f.write(line + "\n")


if __name__ == "__main__":
    asyncio.run(main())
