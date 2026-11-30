---
icon: Sparkles
title: Inference
description: "OpenAI-compatible model inference at one fixed price per model, billed from your credits."
---

Inference serves large language models behind an OpenAI-compatible API. Point any OpenAI client at Platinum with a Platinum API key. Every model has one fixed price per token, and every response says what it cost in `usage.cost`.

Inference needs an organization that has added credits by card. Trial and promotion credit cover sandboxes only.

## Quickstart

Create a key with the `inference` scope (`pt key create --name inference --scope inference`, or in the dashboard), then:

```ts
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://api.platinum.dev/v1/inference",
  apiKey: process.env.PLATINUM_API_KEY,
});

const completion = await client.chat.completions.create({
  model: "deepseek-v4.1-flash",
  messages: [{ role: "user", content: "What is 2 + 2?" }],
});
console.log(completion.choices[0].message.content);
```
```python
import os
from openai import OpenAI

client = OpenAI(
    base_url="https://api.platinum.dev/v1/inference",
    api_key=os.environ["PLATINUM_API_KEY"],
)

completion = client.chat.completions.create(
    model="deepseek-v4.1-flash",
    messages=[{"role": "user", "content": "What is 2 + 2?"}],
)
print(completion.choices[0].message.content)
```
```curl
curl https://api.platinum.dev/v1/inference/chat/completions \
  -H "Authorization: Bearer $PLATINUM_API_KEY" -H "Content-Type: application/json" \
  -d '{"model": "deepseek-v4.1-flash", "messages": [{"role": "user", "content": "What is 2 + 2?"}]}'
```

`inference:read` can list models and usage; `inference:write` sends completions. See [API keys](api-keys.md).

## What works

Use the OpenAI request fields you already know:

- **Streaming.** Set `stream: true`. Add `stream_options: { include_usage: true }` and the last chunk carries `usage` with its `cost`.
- **Tools.** Pass `tools` and send each result back as a `tool` message.
- **Images**, on models whose `modalities.input` includes `image`. Pass an `https://` or `data:` URL in an `image_url` part.
- **`reasoning_effort`**, set to one of the model's `reasoning_efforts`. Lower answers faster.

## List models

```bash
curl https://api.platinum.dev/v1/inference/models -H "Authorization: Bearer $PLATINUM_API_KEY"
```

| Field | Meaning |
|---|---|
| `id` | Pass as `model`. |
| `context_length` · `max_output_tokens` | Token limits. |
| `pricing` | USD per 1M tokens: `input`, `cached_input`, `output`. |
| `modalities.input` | `text`, plus `image` on vision models. |
| `reasoning_efforts` | Accepted `reasoning_effort` values. |
| `zdr` | `true`: prompts are never stored or used for training. |

## Usage and billing

You pay per token at the model's price. Cached input, the part of the prompt the model already had, costs less, so keep a long stable prefix (system prompt, tool definitions) first. An aborted stream is billed for what it produced.

```bash
curl "https://api.platinum.dev/v1/inference/usage?hours=24" -H "Authorization: Bearer $PLATINUM_API_KEY"
```

Returns totals, per model and over time, for up to 2160 hours (90 days). The dashboard **Inference** tab shows the same, plus a playground. [Spend limits](billing.md#spend-limits) apply.

## Errors

| Status | Code | Meaning |
|---|---|---|
| 400 · 413 · 422 | | The request is invalid or too long. Fix it, don't retry. |
| 402 | `payment_required` | Your organization has never added credits by card. |
| 402 | `insufficient_credits` | Your balance is zero. Nothing was charged. |
| 402 | `usage_limit_exceeded` | A spend limit is reached. |
| 403 | `inference_not_enabled` | Named models are off for your organization. |
| 404 | `model_not_found` | Your organization can't use that model. |
| 429 · 503 | | The model is busy or down. Retry with backoff from 1 s. |

Platinum already tries other providers before it returns `429` or `503`. A `404 not_found` on every path means inference is off for you.

## See also

- **[Billing](billing.md)**: credits, spend limits and usage
- **[AI agents](agents.md)**: run what the model writes in a sandbox
