---
icon: PaperPlaneTilt
title: Send app logs to your own service
sidebarTitle: Send app logs
description: Send the log lines of your apps to a log service outside Platinum, as OpenTelemetry or as JSON lines, and see whether they arrive.
---

A log target is an address outside Platinum that the log lines of your apps are sent to as they are printed. Set one for every app of your organization, or for one app.

This page is internal. It is not published on the docs site, because apps are granted org by org.

## Add a log target

Give the address, and a header with the token of your service. Owners and admins can do this, with an API key that has the `*` scope.

```ts
const target = await client.apps.logTargets.create({
  format: "otlp",
  url: "https://logs.example.com/v1/logs",
  headers: { authorization: `Bearer ${process.env.LOGS_TOKEN}` },
});
```

```python
import os
# the Python SDK has no apps: use client.request()
target = client.request("POST", "/v1/apps/log-targets", json={
    "format": "otlp",
    "url": "https://logs.example.com/v1/logs",
    "headers": {"authorization": f"Bearer {os.environ['LOGS_TOKEN']}"},
})
```

```bash
# the value of the header is read from the pipe, or asked for without one
printf '%s\n' "Bearer $LOGS_TOKEN" | pt app log-target add \
  --url https://logs.example.com/v1/logs --header authorization
```

```curl
curl -sS -X POST "$PT_API_URL/v1/apps/log-targets" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" \
  -d "{\"format\":\"otlp\",\"url\":\"https://logs.example.com/v1/logs\",\"headers\":{\"authorization\":\"Bearer $LOGS_TOKEN\"}}"
```

| Field | Required | What it does |
| --- | --- | --- |
| `format` | Yes | `otlp` is OpenTelemetry over HTTP, as protobuf. `jsonl` is one JSON object per line. The CLI takes `otlp` when you leave out `--format`. |
| `url` | Yes | An `https` address on port 443. An `otlp` address without a path gets `/v1/logs`. |
| `headers` | No | At most 5, sent with every request. |
| `app_id` | No | Send only the lines of this app. Without it, the lines of every app are sent, also of apps you create later. |

An organization can have 3 log targets. The format and the app of a target cannot be changed: delete it and add another.

The address and the values of the headers are stored encrypted and never shown again. An answer has only the host and the names of the headers.

<Note>
An app or a sandbox on Platinum cannot receive logs yet. An address that leads to one is refused with `400 bad_url`.
</Note>

## Send a test line

The answer says what your service replied. `ok` is `false` when it did not take the line.

```ts
const { ok, http_status, error } = await client.apps.logTargets.test(target.id);
```

```python
answer = client.request("POST", f"/v1/apps/log-targets/{target['id']}/test")
```

```bash
pt app log-target test alt_...
```

```curl
curl -sS -X POST "$PT_API_URL/v1/apps/log-targets/$TARGET_ID/test" -H "Authorization: Bearer $PT_TOKEN"
```

When there was no reply, `http_status` is `null` and `error` says why:

| `error` | What it means |
| --- | --- |
| `name` | The name of the host was not found. |
| `address` | The host leads to an address that is not public, or to Platinum itself. |
| `timeout` | No reply within 10 seconds. |
| `certificate` | The TLS certificate is not valid. |
| `unreachable` | No connection. |
| `key` | Platinum cannot read the stored address any more. Send `url` and `headers` again. |

## Check that lines arrive

```ts
const { log_targets } = await client.apps.logTargets.list();
for (const t of log_targets) console.log(t.host, t.status, t.last_sent_at, t.dropped_lines);
```

```python
for t in client.request("GET", "/v1/apps/log-targets")["log_targets"]:
    print(t["host"], t["status"], t["last_sent_at"], t["dropped_lines"])
```

```bash
pt app log-target ls
```

```curl
curl -sS "$PT_API_URL/v1/apps/log-targets" -H "Authorization: Bearer $PT_TOKEN"
```

| `status` | What it means |
| --- | --- |
| `no_data` | Nothing was sent since the target was added or changed. |
| `ok` | Lines arrive. |
| `failing` | The last request failed. Lines wait, and are sent again. |
| `off` | It took nothing for 3 days and is not tried any more. |

`since`, `http_status` and `error` say since when, and what came back last. `waiting_bytes` is what waits, and `dropped_lines` counts the lines that did not get there. The numbers can be a minute old, and are those of the region you ask.

## Change or delete a log target

Send a new token, a new address, or both. Lines that wait go to where the target is after the change.

```ts
await client.apps.logTargets.update(target.id, { headers: { authorization: `Bearer ${process.env.LOGS_TOKEN}` } });
await client.apps.logTargets.update(target.id, { resume: true }); // turn on one that is off
await client.apps.logTargets.delete(target.id);
```

```python
path = f"/v1/apps/log-targets/{target['id']}"
client.request("PATCH", path, json={"headers": {"authorization": f"Bearer {os.environ['LOGS_TOKEN']}"}})
client.request("PATCH", path, json={"resume": True})  # turn on one that is off
client.request("DELETE", path)
```

```bash
printf '%s\n' "Bearer $LOGS_TOKEN" | pt app log-target set alt_... --header authorization
pt app log-target set alt_... --resume   # turn on one that is off
pt app log-target rm alt_...
```

```curl
curl -sS -X PATCH "$PT_API_URL/v1/apps/log-targets/$TARGET_ID" \
  -H "Authorization: Bearer $PT_TOKEN" -H "Content-Type: application/json" -d '{"resume":true}'
curl -sS -X DELETE "$PT_API_URL/v1/apps/log-targets/$TARGET_ID" -H "Authorization: Bearer $PT_TOKEN"
```

`headers` takes the place of all headers the target has. A new `url` needs the headers again, or `{}` for none. So nobody can send a token they never saw to an address of their own.

Deleting a target drops the lines that wait for it. Deleting an app deletes the targets of that app.

## Read what arrives

Each request is a gzipped `POST`. With `jsonl` the body has one object per line:

```json
{"timestamp":"2026-12-28T20:04:37.120000000Z","level":"error","message":"payment failed","app":"shop","app_id":"app_01KDJ3","release":12,"vm":"sbx_01KDJ4","source":"app","id":"sbx_01KDJ4/b1/18432"}
```

| JSON lines | OpenTelemetry | What it is |
| --- | --- | --- |
| `timestamp` | `time_unix_nano` | When the line was read. Lines that were read together are one nanosecond apart, in their order. |
| `level` | `severity_text`, `severity_number` | `debug`, `info`, `warn` or `error`. Left out when the line does not say. |
| `message` | `body` | The line, at most 16 KiB. |
| `app` | `service.name` | The app's name in its address. |
| `app_id` | `platinum.app.id` | The app's id. |
| `release` | `service.version` | The number of the release that printed it. |
| `vm` | `service.instance.id` | The VM that printed it. |
| `source` | `platinum.source` | `app` for what the app printed, `platform` for what Platinum says about it. |
| `trace_id` | `trace_id` | The trace the line belongs to, when it names one. |
| `cut_bytes` | `platinum.cut_bytes` | How many bytes were cut off a longer line. |
| `id` | `log.record.uid` | The same when a line is sent again. |

A line can arrive twice when the reply to a request is lost. Use `id` to keep one of them.

The values of the app's secret variables are replaced by `[REDACTED]` before a line is sent. A secret that the app prints in another form, such as base64, is not found, and one of 1 to 3 characters only where it stands alone.

The output of builds, the visits and the traces of an app are not sent. Neither is what goes over the daily limit of 2 GiB of log lines for an app and 6 GiB for an organization.

## When your service is down

Lines wait for up to 24 hours, at most 64 MiB gzipped for a target. After that the oldest are dropped. Your service gets one line that says how many are missing, once it takes lines again.

| Reply | What happens |
| --- | --- |
| None in 10 seconds, `408`, `429`, `501` and above | Sent again after 5 seconds, then less often, up to every 5 minutes. `Retry-After` is followed. |
| `401`, `403`, `404`, `500`, a redirect | Sent again every 5 minutes. |
| `413` | Sent again in halves. |
| `400`, `422` | These lines are dropped and counted. The next ones are sent. |

After 3 days without one request that was taken, the target is `off`. The lines that waited are dropped, and new ones are not kept. Change the target, or resume it, to start again.

## Errors

| Code | Status | Why |
| --- | --- | --- |
| `bad_url` | 400 | The address is not `https` on port 443, has a user name or a password in it, or does not lead to a public service outside Platinum. |
| `headers_required` | 400 | A new `url` came without `headers`. |
| `forbidden` | 403 | Only owners and admins can add, change, test or delete a target. |
| `log_target_limit` | 409 | The organization has 3 targets. |
| `rate_limited` | 429 | Too many test lines. |
| `telemetry_off` | 404 | This install does not read the logs of apps. |
