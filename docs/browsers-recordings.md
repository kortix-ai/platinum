---
icon: ClockCounterClockwise
title: Record sessions
description: Record the tab your agent is on as an H.264 MP4, without pages being able to tell, and watch it later.
---

A browser created with `record: true` records what its screen shows while it runs: the tab your agent is on, as an H.264 MP4. Watch a recording later to see what the agent did. Pages cannot tell they are recorded.

## Record a browser

Turn recording on when you create the browser. It is fixed for the browser's life.

1. In **Browsers**, click **New browser**.
2. Under **Recording**, tick **Record the session**.
3. Click **Create**.

```ts
const browser = await client.browsers.create({ record: true });
```
```python
browser = client.browsers.create(record=True)
```
```bash
pt browser create --record
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"record": true}'
```

`get` and `list` return `"record": true` for the browser.

## List and watch recordings

List a browser's recordings, newest first, then get one for its MP4 URL.

```ts
const { rows } = await client.browsers.recordings.list(browser.id);
const rec = await client.browsers.recordings.get(browser.id, rows[0].id);
// rec.url plays in a <video> element, or downloads, until rec.url_expires_at.
```
```python
rows = client.browsers.recordings.list(browser["id"])["rows"]
rec = client.browsers.recordings.get(browser["id"], rows[0]["id"])
# rec["url"] plays in a <video> element, or downloads, until rec["url_expires_at"].
```
```bash
pt browser recording list brw_01...
pt browser recording download brw_01... brec_01... --out session.mp4
```
```curl
curl "$PT_API_URL/v1/browsers/$BROWSER_ID/recordings" -H "Authorization: Bearer $PT_TOKEN"
curl "$PT_API_URL/v1/browsers/$BROWSER_ID/recordings/$RECORDING_ID" -H "Authorization: Bearer $PT_TOKEN"
```

| Field | Meaning |
| --- | --- |
| `status` | `recording` while the browser runs (the MP4 holds what is stored so far), then `ready`. |
| `end_reason` | `paused`, `deleted`, `handoff`, `limit`, or `error` if the recorder failed. `null` while recording. |
| `duration_ms`, `size_bytes`, `width`, `height` | The MP4's length, size and frame size. |
| `url` | The MP4, on `get` only. It works without a credential until `url_expires_at`, 6 hours later, and serves byte ranges, so players can seek. Add `&download=1` to download it as a file. `null` until anything is stored. |
| `expires_at` | When the recording is deleted: 7 days after it ended. |

While the browser runs, its video is stored within about a minute. When you pause or delete a browser, the rest is stored before it stops. A browser paused by its idle timeout or maximum run time may keep its last seconds in the browser. They are added to the recording the next time it runs.

## What is recorded

The recording shows the visible tab the agent last opened, navigated or retitled, and follows it to a new tab. A tab in the background is never recorded, and while no tab is visible nothing is. A window a page opens by itself, such as a popup, is recorded only while none of the tabs your agent opened is visible. Tabs in a browser context your CDP client creates, such as Playwright's `newContext()`, are recorded like any other. A private context the browser makes for itself, where your client cannot see it, is never recorded. It is the picture the [live view](browsers.md#watch-a-browser-in-the-dashboard) shows, scaled to fit 1280x800.

While the tab changes, the recorder takes up to 5 frames a second, and 2 a second once the tab has changed without pause for 3 seconds, such as a video. While the tab stays the same, the recorder looks every 2 seconds and stores nothing new. While the browser's CPU is busy, it takes one frame a second.

Recording costs CPU. On a browser's 2 vCPUs, a page that animates without pause used about 0.2 of a core more, and a still page full of text about 0.13. The video encoder runs at the lowest priority and yields to Chromium.

### Pages cannot tell

The recorder runs in the browser beside Chromium, outside every page. It takes screenshots of the visible tab as Chromium drew it, and reads whether a tab is visible in a separate script world of its own that the page cannot see. It runs no script in the page's own world, never starts a screencast (which slows a page that animates), never emulates a size (which a page can see) and never takes a background tab (Chromium would draw it while it is hidden).

With and without the recorder, a page sees the same events (visibility, focus, resize, its visual viewport), the same `visibilityState`, `hasFocus()`, size and globals, and it draws its animation frames at the same rate. Your CDP client may see the recorder's world as an extra execution context named `pt-recorder` if it enables `Runtime`.

## When a recording starts and ends

A recording starts when the browser starts running, and ends when:

- the browser is paused, by you, its idle timeout or its maximum run time. Resuming starts a new recording.
- a [handoff](browsers-manage.md#hand-off-to-a-person) with `block: "all"` starts. Nothing is recorded while the person types, even if the browser is paused and resumed during the handoff, and a new recording starts when the handoff ends. A handoff with `block: "input"` is recorded, like the screen the agent still sees.
- it reaches 240 minutes or 1 GiB. The next one starts at once.
- the browser is deleted. Its recordings are kept until they expire.

If the recording cannot be paused for a `block: "all"` handoff, the handoff is refused with `500 browser_recording_hold_failed`, so nothing the person types is recorded.

## Delete a recording

Delete a recording at once, before it expires. Each recording's video is encrypted under its own key, and deleting the recording erases the key first.

```ts
await client.browsers.recordings.delete(browser.id, rec.id);
```
```python
client.browsers.recordings.delete(browser["id"], rec["id"])
```
```bash
pt browser recording rm brw_01... brec_01...
```
```curl
curl -X DELETE "$PT_API_URL/v1/browsers/$BROWSER_ID/recordings/$RECORDING_ID" -H "Authorization: Bearer $PT_TOKEN"
```

## Keep recordings safe

A recording shows everything the agent's tab showed. Treat its URL like a password.

- Anyone who can read a browser (`browsers:read`) can list and watch its recordings. Deleting one needs `browsers:write`.
- A recording URL works for its 6 hours, and only deleting the recording revokes it. Share it only with people who may watch the session.
- Recordings hold the screen only, never cookies, storage or request bodies.
- A browser with [restricted CDP](browsers.md#restricted-cdp) records only the tabs its CDP clients may use: public `http(s)` pages, `about:blank` and `data:` URLs.

Recordings work with proxies and saved profiles.

## Limits

| Limit | Value |
| --- | --- |
| Frame rate | Up to 5 frames a second, 2 once a tab changes without pause, 1 while the CPU is busy |
| Frame size | Scaled to fit 1280x800 |
| One recording | 240 minutes or 1 GiB, then the next starts |
| Kept | 7 days after it ends |
| Stored per organization | 100 GiB. Past it, new video waits in the browser until older recordings are deleted or expire. |
| Recording URL lifetime | 6 hours |

## Errors

| Code | Status | Meaning |
| --- | --- | --- |
| `bad_request` | 400 | `record` is not a boolean, or `before` in `list` is not a time. |
| `not_found` | 404 | No such browser, or no such recording of it. |
| `browser_recording_failed` | 500 | `record: true`, and the recorder did not start in the new browser. No browser is left behind. |
| `browser_recording_hold_failed` | 500 | A handoff with `block: "all"` on a recorded browser, and the recording could not be paused. The handoff was not started. |
| `browser_recording_unavailable` | 503 | `record: true`, and the region cannot reach the object storage that recordings are kept in. |

## Billing

Recording uses the browser's own CPU, so it adds nothing to compute. Stored recordings are metered as storage and appear in your billing events, at $0 for now.
