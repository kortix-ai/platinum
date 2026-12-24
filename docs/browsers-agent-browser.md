---
icon: Laptop
title: agent-browser
sidebarTitle: agent-browser
description: Drive a Platinum browser with the agent-browser CLI, as a provider plugin or over CDP, and pick full or restricted CDP for an AI agent.
---

[agent-browser](https://www.npmjs.com/package/agent-browser) is a command-line browser for AI agents. Give it a browser's CDP URL and every command runs in the Platinum browser: navigation, snapshots with element refs, clicks and typing, screenshots, PDFs, tabs, frames, network routes, cookies, storage and dialogs. This page was checked with agent-browser 0.45.0.

## Use the provider plugin

The open-source [agent-browser-plugin-platinum](https://github.com/kortix-ai/agent-browser-plugin-platinum) makes Platinum an agent-browser provider. Each session gets its own Platinum browser, and `close` deletes it.

```bash
npm install -g agent-browser
agent-browser plugin add kortix-ai/agent-browser-plugin-platinum

export PLATINUM_API_KEY=pt_live_...
agent-browser --provider platinum open https://example.com
agent-browser snapshot -i
agent-browser close        # deletes the Platinum browser
```

A key with the `browsers:write` scope covers every call the plugin makes. A browser whose agent-browser process died is deleted at its maximum duration, 60 minutes by default. `agent-browser plugin run platinum platinum.check` checks the key and options without creating a browser. Options such as the region, a managed proxy and captcha solving are in the plugin's README; captcha solving and paid proxies are off unless you set them.

To attach agent-browser to a browser you created yourself, connect to its CDP URL instead.

## Connect

Create a browser, then attach agent-browser to its CDP URL.

```bash
npm install -g agent-browser
CDP_URL=$(pt browser create --cdp-access restricted)

agent-browser connect "$CDP_URL"
agent-browser tab new
agent-browser open https://example.com
agent-browser snapshot -i
agent-browser click @e2
```

`connect` attaches the session for every later command. You can also pass `--cdp "$CDP_URL"` to each command instead. Both the `wss://` URL and its `https://` form work.

`agent-browser close` detaches the session. The browser keeps running, with its tabs. [Delete](browsers-manage.md) the browser when you are done.

A CDP URL lasts one hour by default. A session that is already attached keeps working after that. To attach again later, [mint a fresh URL](browsers-manage.md#mint-a-fresh-cdp-url).

## Pick full or restricted CDP

Give an AI agent a browser with [restricted CDP](browsers.md#restricted-cdp). The agent drives every page, and cannot read the browser's cookies or stored data. Every core command works the same in both modes. Only these differ:

| Command | Full | Restricted |
| --- | --- | --- |
| `cookies get`, `state save` | Work | Refused: they read the cookie jar |
| `upload` | Works with a file on the browser's machine | Refused: uploads by path |
| `trace start` | Works | Refused |
| `cookies set`, `cookies clear`, `state load` | Work | Work |
| Everything else | Works | Works |

A refused command fails with a CDP error that names the method and `cdp_access "restricted"`. The session stays attached.

To sign in without showing the password to the agent, use `agent-browser auth login` with a credential provider plugin. agent-browser types the login into the page. In a restricted browser, the agent cannot read the session cookie that the login sets.

## What works

Checked on Platinum with a managed US proxy, headless and headful, with and without a [saved profile](browsers-profiles.md):

| Commands | Result |
| --- | --- |
| `open`, `reload`, `wait`, `get title`, `get url` | Work |
| `snapshot -i` and `@ref` targets | Work |
| `click`, `dblclick`, `fill`, `type`, `press`, `keyboard type`, `select`, `check`, `uncheck`, `focus`, `hover` | Work |
| `scroll`, `scrollintoview`, `set viewport` | Work |
| `screenshot`, `screenshot --full`, `pdf` | Work. The file is written on your machine. |
| `get text`, `get html`, `get value`, `get attr`, `get count`, `get box`, `is checked`, `eval` | Work |
| `tab new`, `tab list`, `tab <id>`, `tab close`, `frame`, `frame main` | Work |
| `network route`, `network unroute`, `network requests` | Work |
| `dialog accept`, alerts | Work |
| `cookies set`, `cookies clear`, `storage local`, `storage session`, `state load` | Work |
| `auth login` with a credential provider | Works |
| `close`, then `connect` again | Works. The tabs are still there. |
| `console`, `errors` | Empty unless the browser has [console events](browsers.md#console-events) |
| `download` | Refused by agent-browser for any browser it did not launch |

## Limits

### Uploads

`upload` passes a file path to the browser. The browser runs on its own machine, so the file must be there. Write it first through the [files API](filesystem.md), at the same path as your local copy, then upload:

```bash
curl -X PUT "$PT_API_URL/v1/sandboxes/$SANDBOX_ID/files?path=/tmp/report.pdf" \
  -H "Authorization: Bearer $PT_TOKEN" --data-binary @/tmp/report.pdf
agent-browser upload "#file" /tmp/report.pdf
```

`$SANDBOX_ID` is the browser's `sandbox_id`. agent-browser checks that the path exists on your machine too.

A restricted browser refuses uploads by path.

### Downloads

agent-browser refuses `download` for a browser it did not launch. To read a file the page links to, fetch it in the page:

```bash
agent-browser eval "fetch('/report.csv').then(r => r.text())"
```

### Several sessions on one browser

A tab one agent-browser session opens becomes the current tab of every other session attached to the browser. Attach with `--pin-tab` to keep a session on its own tab.

### A tab that is not in front

Chromium delays input to a tab that is not in front, about 5 seconds per click. This happens when someone opens another tab in the [live view](browsers.md#watch-a-browser-in-the-dashboard), or another session brings its tab to the front. Switch to the tab with `agent-browser tab <id>`, or keep it running with `agent-browser tab keep live`.

### Connect timeout

agent-browser gives up on a connect after about 5 seconds. Right after a create, the first connect can take a few seconds while Chromium finishes starting. If `connect` times out, run it again.
