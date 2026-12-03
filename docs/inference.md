---
icon: Sparkles
title: Inference
description: Call large language models through an OpenAI-compatible API, billed per token from your credits.
---

Inference serves large language models behind an OpenAI-compatible API. Use any OpenAI client: set the base URL to `$PT_API_URL/v1/inference` and pass a Platinum API key.

See usage, models, a quickstart and a playground in the **Inference** tab of the [dashboard](https://www.platinum.dev/dashboard#inference). If every `/v1/inference` call returns `404 not_found`, inference is switched off for your organization.

## Quickstart

Install the OpenAI client.

```ts
npm install openai
```
```python
pip install openai
```

Send one chat completion. `PT_TOKEN` must be a key with the `inference` scope.

```ts
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: `${process.env.PT_API_URL}/v1/inference`,
  apiKey: process.env.PT_TOKEN,
});

const completion = await client.chat.completions.create({
  model: "deepseek-v4.1-flash",
  messages: [{ role: "user", content: "What is 2 + 2? Answer with the number only." }],
});
console.log(completion.choices[0].message.content); // 4
console.log(completion.usage?.cost); // 0.000042
```
```python
import os
from openai import OpenAI

client = OpenAI(
    base_url=f"{os.environ['PT_API_URL']}/v1/inference",
    api_key=os.environ["PT_TOKEN"],
)

completion = client.chat.completions.create(
    model="deepseek-v4.1-flash",
    messages=[{"role": "user", "content": "What is 2 + 2? Answer with the number only."}],
)
print(completion.choices[0].message.content)  # 4
print(completion.usage.cost)  # 3.96e-05
```

The response is the OpenAI chat completion object. `usage.cost` is what the request cost, in USD.

## Pick a model

Pick a model from `GET /v1/inference/models`. It lists the models your organization can call, with their limits and prices. The list changes over time, so read it rather than hard-coding a model.

```ts
const models = await client.models.list();
for (const m of models.data) console.log(m.id);
```
```python
for m in client.models.list().data:
    print(m.id)
```
```bash
pt api /v1/inference/models
```
```curl
curl "$PT_API_URL/v1/inference/models" -H "Authorization: Bearer $PT_TOKEN"
```

Each entry looks like this:

```json
{
  "id": "deepseek-v4.1-flash",
  "object": "model",
  "owned_by": "platinum",
  "name": "DeepSeek V4.1 Flash",
  "context_length": 1000000,
  "max_output_tokens": 65536,
  "modalities": { "input": ["text", "image"], "output": ["text"] },
  "capabilities": { "tools": true, "reasoning": true },
  "reasoning_efforts": ["none", "low", "high", "max"],
  "zdr": true,
  "data_collection": "deny",
  "pricing": { "input": …, "cached_input": …, "output": … }
}
```

| Field | Meaning |
| --- | --- |
| `id` | Pass as `model`. |
| `context_length` | Maximum prompt plus output tokens. |
| `max_output_tokens` | Maximum output tokens per request. |
| `modalities.input` | `text`, plus `image` on models that accept images. |
| `reasoning_efforts` | The `reasoning_effort` values the model accepts. |
| `zdr` | `true`: the model is served with zero data retention. |
| `pricing` | USD per 1M tokens: `input`, `cached_input` and `output`. |

## Create an inference key

Create a key with the `inference` scope. `inference:read` lists models and usage. `inference:write` sends completions. `inference` grants both.

1. In **Inference**, click **Create an inference key**.
2. Copy the key. It is shown once.

```ts
// POST /v1/auth/api-keys with a key that may create keys (see the curl tab).
```
```python
# POST /v1/auth/api-keys with a key that may create keys (see the curl tab).
```
```bash
pt key create --name inference --scope inference
```
```curl
curl -X POST "$PT_API_URL/v1/auth/api-keys" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "inference", "scopes": ["inference"]}'
```

See [API keys](api-keys.md).

## Stream a response

Stream a response by setting `stream: true`. Ask for `stream_options.include_usage` to get a final chunk with `usage`, `cost` included.

```ts
const stream = await client.chat.completions.create({
  model: "glm-5.3-flash",
  messages: [{ role: "user", content: "Count from 1 to 5." }],
  stream: true,
  stream_options: { include_usage: true },
});
for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta?.content ?? "");
  if (chunk.usage) console.log("\ncost:", (chunk.usage as any).cost);
}
```
```python
stream = client.chat.completions.create(
    model="glm-5.3-flash",
    messages=[{"role": "user", "content": "Count from 1 to 5."}],
    stream=True,
    stream_options={"include_usage": True},
)
for chunk in stream:
    if chunk.choices and chunk.choices[0].delta.content:
        print(chunk.choices[0].delta.content, end="")
    if chunk.usage:
        print("\ncost:", chunk.usage.cost)  # cost: 9.15e-05
```

The stream is server-sent events and ends with `data: [DONE]`. Lines that start with `:` are keepalive comments. OpenAI clients skip them.

## Call tools

Call tools by passing `tools` as in the OpenAI API. Send each result back as a `tool` message.

```ts
const tools = [{
  type: "function" as const,
  function: {
    name: "get_weather",
    description: "Weather for a city",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  },
}];
const messages: any[] = [{ role: "user", content: "What is the weather in Paris? Use the tool." }];

const first = await client.chat.completions.create({ model: "deepseek-v4.1-flash", messages, tools });
const call = first.choices[0].message.tool_calls![0];
messages.push(first.choices[0].message, { role: "tool", tool_call_id: call.id, content: '{"temp_c": 21, "sky": "sunny"}' });
const final = await client.chat.completions.create({ model: "deepseek-v4.1-flash", messages, tools });
console.log(final.choices[0].message.content);
```
```python
import json

tools = [{
    "type": "function",
    "function": {
        "name": "get_weather",
        "description": "Weather for a city",
        "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]},
    },
}]
messages = [{"role": "user", "content": "What is the weather in Paris? Use the tool."}]

first = client.chat.completions.create(model="deepseek-v4.1-flash", messages=messages, tools=tools)
call = first.choices[0].message.tool_calls[0]
print(call.function.name, json.loads(call.function.arguments))  # get_weather {'city': 'Paris'}

messages += [first.choices[0].message, {"role": "tool", "tool_call_id": call.id, "content": '{"temp_c": 21, "sky": "sunny"}'}]
final = client.chat.completions.create(model="deepseek-v4.1-flash", messages=messages, tools=tools)
print(final.choices[0].message.content)
```

## Send an image

Send an image to a model whose `modalities.input` includes `image`. Add an `image_url` content part with an `https://` URL or a `data:` URL.

```ts
const completion = await client.chat.completions.create({
  model: "deepseek-v4.1-flash",
  messages: [{
    role: "user",
    content: [
      { type: "text", text: "Describe this image in one sentence." },
      { type: "image_url", image_url: { url: "https://example.com/photo.png" } },
    ],
  }],
});
```
```python
completion = client.chat.completions.create(
    model="deepseek-v4.1-flash",
    messages=[{
        "role": "user",
        "content": [
            {"type": "text", "text": "Describe this image in one sentence."},
            {"type": "image_url", "image_url": {"url": "https://example.com/photo.png"}},
        ],
    }],
)
```

Set `reasoning_effort` to one of the model's `reasoning_efforts` in the same way. Reasoning tokens are billed as output tokens.

## Read your usage

Read your organization's usage with `GET /v1/inference/usage`. `hours` is 1 to 2160. The answer has totals, a row per model, and a series: hourly up to 48 hours, daily beyond.

```ts
// GET /v1/inference/usage (see the curl tab).
```
```python
# GET /v1/inference/usage (see the curl tab).
```
```bash
pt api /v1/inference/usage --query "hours=24"
```
```curl
curl "$PT_API_URL/v1/inference/usage?hours=24" -H "Authorization: Bearer $PT_TOKEN"
```

```json
{
  "hours": 24, "days": 1, "bucket": "hour",
  "totals": { "requests": 2, "input_tokens": 88, "cached_input_tokens": 0, "output_tokens": 46, "cost_usd": 0.0000816 },
  "models": [{ "model": "deepseek-v4.1-flash", "requests": 2, "input_tokens": 88, "cached_input_tokens": 0, "output_tokens": 46, "cost_usd": 0.0000816 }],
  "series": [{ "start": "2026-12-03T18:00:00.000Z", "requests": 2, "input_tokens": 88, "cached_input_tokens": 0, "output_tokens": 46, "cost_usd": 0.0000816 }]
}
```

The **Inference** tab shows the same usage for 24 hours, 7 days and 30 days.

### When a request fails

A request refused before it reaches a model gets `{"error": "<message>", "code": "<code>"}`. An error from the model request itself uses the OpenAI shape, `{"error": {"message", "type", "code"}}`.

| Status | Code | Meaning | What to do |
| --- | --- | --- | --- |
| 400, 413, 422 | | The request is invalid, such as a context that is too long. The message says why. | Fix the request. |
| 402 | `payment_required` | Your organization has never bought credits. Trial and promotion credit cover compute only. | Buy credits. Inference unlocks within seconds. |
| 402 | `insufficient_credits` | Your balance is empty. | Add credits. |
| 403 | `insufficient_scope` | The key lacks the `inference` scope. | Use a key with `inference`. |
| 403 | `inference_not_enabled` | This model is not enabled for your organization. | Pick another model from the list. |
| 404 | `not_found` | Inference is switched off for your organization. | Contact support. |
| 429 | | The model is busy. | Retry with backoff, starting at 1 second. |
| 503 | | The model is unavailable for now. | Retry with backoff. |

## Limits

| Limit | Value |
| --- | --- |
| Context and output per request | Per model, in `context_length` and `max_output_tokens` |
| Usage window | 1 to 2160 hours |

Inference requests do not count against your organization's write rate limit.

## Billing

Each request is billed per token at the model's price: input, cached input and output. Cached input is the part of the prompt the model served from its cache, at a lower price. A stream that you abort is billed for the tokens it produced. See [Billing](billing.md) for how credits are charged, and `GET /v1/inference/models` for each model's price.
