"""Named-model inference, live: a model the catalog lists answers under its public id.

  inference.kimi_k31_pro_served    with the run's key: /v1/inference/models lists kimi-k3.1-pro
                                   (1,048,576 context, image input, efforts low/high/max, $2.50 /
                                   $0.29 / $14 per 1M), and one tiny completion answers 200 under
                                   the public id with a positive usage.cost, whichever vendor
                                   served it (Morph first, Zen's Kimi K3 behind it)

One completion of at most 64 output tokens: under $0.01 a run.
"""
from __future__ import annotations

import json
import urllib.error
import urllib.request

from core import Fail, Skip, check, clock

KIMI = "kimi-k3.1-pro"


def _req(ctx, method, path, body=None, timeout=120):
    """(status, JSON or None) with the run's key; never prints the key."""
    h = {"User-Agent": "giga-eval/1", "Authorization": f"Bearer {ctx.t.key}"}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        h["Content-Type"] = "application/json"
    req = urllib.request.Request(ctx.t.api + path, data=data, method=method, headers=h)
    t0 = clock()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            code, raw = r.status, r.read()
    except urllib.error.HTTPError as e:
        code, raw = e.code, e.read()
    ctx.time("inference_req", (clock() - t0) * 1000)
    try:
        return code, json.loads(raw or b"null")
    except ValueError:
        return code, None


@check("inference.kimi_k31_pro_served", "inference", kind="correctness", cost="light")
def kimi_k31_pro_served(ctx):
    """Kimi K3.1 Pro is listed with its limits and price, and a completion answers under its public id."""
    status, m = _req(ctx, "GET", "/v1/inference/models")
    if status in (403, 404):
        raise Skip(f"inference is not enabled for this key on this target ({status})")
    if status != 200:
        raise Fail(f"GET /v1/inference/models -> {status} {m!r}")
    entry = next((x for x in (m or {}).get("data") or [] if isinstance(x, dict) and x.get("id") == KIMI), None)
    if entry is None:
        raise Fail(f"{KIMI} is not in /v1/inference/models")
    want = {"context_length": 1_048_576, "reasoning_efforts": ["low", "high", "max"],
            "pricing": {"input": 2.5, "cached_input": 0.29, "output": 14}}
    got = {k: entry.get(k) for k in want}
    if got["pricing"]:
        got["pricing"] = {k: got["pricing"].get(k) for k in want["pricing"]}
    if got != want or "image" not in ((entry.get("modalities") or {}).get("input") or []):
        raise Fail(f"{KIMI} listed as {entry!r}, wanted {want} with image input")

    status, b = _req(ctx, "POST", "/v1/inference/chat/completions", {
        "model": KIMI, "max_tokens": 64, "reasoning_effort": "low",
        "messages": [{"role": "user", "content": "Reply with OK."}]})
    if status == 402:
        raise Skip(f"this target's org cannot pay for inference: {b!r}")
    if status != 200:
        raise Fail(f"{KIMI} completion -> {status} {b!r}")
    cost = ((b or {}).get("usage") or {}).get("cost")
    if (b or {}).get("model") != KIMI or not isinstance(cost, (int, float)) or cost <= 0:
        raise Fail(f"{KIMI} completion answered model={b.get('model')!r} usage={b.get('usage')!r}")
