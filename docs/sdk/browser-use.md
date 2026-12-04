---
title: browser-use
description: Run a browser-use 1.0 agent on a Platinum browser. The adapter creates the browser, gives browser-use its CDP URL, and deletes or pauses the browser when the run ends.
---

Run a [browser-use](https://github.com/browser-use/browser-use) agent on a Platinum browser. browser-use and its model run in your process. The browser is a Chromium in its own Cloud Hypervisor microVM, and browser-use drives it over the browser's CDP URL. This page is written for browser-use 1.0.

## Install

The adapter ships in the Python SDK as an optional extra. It needs Python 3.11 or later and pins browser-use 1.0.9, the release it is tested with:

```bash
pip install 'platinum-sdk[browser-use]'
```

browser-use pins its own dependencies exactly, so install it in an environment apart from the `pydantic-ai` extra.

## Run an agent

`PlatinumBrowser` creates a browser and returns a `browser_use.Browser` connected to it. It reads `PT_TOKEN` and `PT_API_URL`:

```python
import asyncio
from browser_use import Agent
from platinum.browser_use import PlatinumBrowser

async def main():
    async with PlatinumBrowser(headful=True) as browser:
        agent = Agent("Find the opening hours of the Louvre.", llm="anthropic:claude-sonnet-5-5", browser=browser)
        result = await agent.run()
        print(result.final_result())

asyncio.run(main())
```
```bash
# The browser-use CLI runs Python with its browser helpers on the browser named by BU_CDP_WS.
B=$(pt browser create --headful -o json)
export BU_CDP_WS=$(jq -r .cdp_url <<<"$B")
trap 'BU_NAME=pt browser-use --reload; pt browser rm "$(jq -r .id <<<"$B")"' EXIT
BU_NAME=pt browser-use <<'PY'
goto_url("https://example.com")
wait_for_load()
print(page_info()["title"])
PY
```

When the block starts, the adapter waits until the browser's CDP URL answers, then prints the browser's id and a link to the **Browsers** tab of the dashboard to stderr. It never prints the CDP URL, which is a credential.

When the block ends, also when the agent raises or the task is cancelled, the adapter deletes the browser. Pass `on_exit="pause"` to pause it instead. Before it pauses the browser, the adapter rotates the browser's CDP URL, so no URL handed out during the run can wake the paused browser.

The API rotates the URL of a running browser only. If the browser was already paused during the run, by its idle timeout or its `max_duration_minutes`, the URLs handed out stay valid until they expire, the adapter's own `ttl_seconds` after it was minted. Connecting to one of them wakes the browser. The adapter logs a warning when this happens. To end those URLs sooner, resume the browser, rotate its URL with `browsers.cdp_url(id, rotate=True)` and pause it again, or delete it.

If the start fails or is cancelled, the browser is deleted whatever `on_exit` says. A Ctrl-C that comes while the browser is still being created waits for the create to finish, then deletes the browser. When the create's answer never arrives, as after a read timeout, the adapter finds the browser by its `platinum_browser_use` metadata tag and deletes it.

The browser also has a limit on the server. It is created with `max_duration_minutes`, by default the CDP URL's lifetime plus 10 minutes, so it is paused or deleted even when your process dies or a second Ctrl-C stops the cleanup.

The browser-use MCP server (`browser-use --cli-mcp`) reads the same `BU_CDP_WS`. A CDP URL expires, so start the server from a script that creates the browser and deletes it after. Platinum's own [MCP server](../agents.md#drive-a-browser) has browser tools that never show the agent a CDP URL.

## Choose the browser

`PlatinumBrowser` takes the options of [Create a browser](../browsers.md#create-a-browser) and passes them on as given:

| Option | Meaning |
|---|---|
| `name`, `region`, `fingerprint` | As for any browser. |
| `headful` | `True` runs a real Chromium window. See [Headful browsers](../browsers.md#headful-browsers). |
| `proxy` | Your own proxy, or `{"type": "managed", "country": "DE"}`. See [Use a proxy](../browsers.md#use-a-proxy). |
| `profile_id` | Start signed in from a [saved profile](../browsers.md#saved-profiles). |
| `cdp_access` | `"restricted"` or `"full"`. Default `"restricted"` when `profile_id` is set, else `"full"`. |
| `idle_timeout_minutes` | Pause after this many idle minutes. Default: your organization's, `0` (never) unless your operator set one. |
| `web_bot_auth` | `True` signs every request the browser sends. |
| `on_exit` | `"delete"` (default) or `"pause"`. A failed start always deletes. |
| `save_profile` | `True` saves the browser into `profile_id` before it is deleted or paused, only when the block ended without an exception. |
| `ttl_seconds` | Lifetime of the CDP URL, 60 to 86400. Default 3600. |
| `max_duration_minutes` | The server pauses or deletes the browser once it has run this long, 1 to 10080. Default `ttl_seconds` in minutes, rounded up, plus 10. See [Cap how long a browser runs](../browsers.md#cap-how-long-a-browser-runs). |
| `on_expire` | What the server does then: `"pause"` or `"delete"`. Default: the same as `on_exit`. |
| `browser_options` | More `browser_use.Browser` options, such as `allowed_domains` or `keep_alive`. |
| `client` | An `AsyncPlatinum` to use instead of `PT_TOKEN` and `PT_API_URL`. |

After the block starts, the `PlatinumBrowser`'s `id` holds the browser's id and `info` its create answer without the CDP URL. Its `tag` is the value of the browser's `platinum_browser_use` metadata, which `browsers.list(metadata=...)` filters on.

### Create the browser yourself

Without the adapter, create the browser and pass its `cdp_url` to `browser_use.Browser(cdp_url=...)`:

```ts
const browser = await client.browsers.create({ headful: true });
// browser.cdp_url goes to browser-use's Browser(cdp_url=...)
```
```python
browser = client.browsers.create(headful=True)
# browser["cdp_url"] goes to browser-use's Browser(cdp_url=...)
```
```bash
# Prints only the CDP URL, so you can pipe it.
pt browser create --headful
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"headful": true}'
```

Pass the `wss://` URL as it is. browser-use connects to it with no extra headers, which is all it needs.

## Clean up

browser-use never ends a browser it reached through `cdp_url`. The end of `Agent.run()` and `browser.stop()` close only browser-use's own connection. A browser you created yourself keeps running, and keeps being billed, until you delete or pause it:

```python
from browser_use import Agent, Browser
from platinum.aio import AsyncPlatinum

async with AsyncPlatinum() as client:
    made = await client.browsers.create(headful=True)
    try:
        agent = Agent("Find the opening hours of the Louvre.", llm="anthropic:claude-sonnet-5-5",
                      browser=Browser(cdp_url=made["cdp_url"]))
        await agent.run()
    finally:
        await client.browsers.delete(made["id"])  # or pause, to keep its disk
```

## Sign in with a saved profile

Start from a [saved profile](../browsers.md#saved-profiles) to begin signed in. With `profile_id` set, the adapter creates the browser with [restricted CDP](../browsers.md#restricted-cdp):

```python
async with PlatinumBrowser(profile_id="bpf_01...", save_profile=True, on_exit="pause") as browser:
    await Agent("Download last month's invoice.", llm="anthropic:claude-sonnet-5-5", browser=browser).run()
```

In browser-use 1.0 the model writes Python, raw CDP calls included. On a restricted browser the agent's page work runs as usual, and a call such as `cdp("Network.getAllCookies")` gets a CDP error instead of the session cookies. Pass `cdp_access="full"` only when the agent must read cookies itself.

Restricted CDP does not hide what the page's own script can read. `js("document.cookie")` returns the cookies that are not httpOnly, and `localStorage` is readable too. See [what restricted CDP cannot stop](../browsers.md#restricted-cdp).

A restricted agent can still write cookies, with `Network.setCookie`, `Network.deleteCookies` or `document.cookie`. With `save_profile=True`, the adapter writes the browser's cookies and localStorage back into the profile only when the block ended without an exception. A run that raised or was cancelled never saves. A cookie the agent set during a run that ended normally is saved with the rest.

Restricted CDP protects the cookies only while the agent cannot reach a Platinum API key, and with this adapter it usually can. browser-use runs the Python its model writes as your user, in a child of the process that runs `PlatinumBrowser`, and that process holds a key. The agent's code can read your files, your environment and `/proc/<parent pid>/environ`, so it can read `PT_TOKEN` from any of them. An API key gives full control of the browser. For a session the agent must not take, [create the browser yourself](#create-the-browser-yourself) in a process the agent cannot read, and run the agent where no API key is, such as a Platinum [sandbox](../sandboxes.md) given only the CDP URL. [Seal the profile](../browsers.md#saved-profiles) (`exportable=False`) too, so that no key can download it.

## Get past bot checks

For sites behind a Cloudflare challenge, create the browser with `headful=True`. It has the same size and price as a headless one.

```python
PlatinumBrowser(headful=True, proxy={"type": "managed", "country": "US"})
```

The managed residential proxy gives the browser an exit in the country you name. The browser's timezone and languages then follow that country.

## Plan long runs

Every new browser-use connection needs a CDP URL that has not expired. Set `ttl_seconds` to cover the whole `async with` block, not one run: each `Agent.run()` without `keep_alive` opens a new connection. `Agent.run()` stops after 1700 seconds by default, which the default 3600 covers.

The server ends the browser after `max_duration_minutes`, by default `ttl_seconds` plus 10 minutes. A block that runs longer than its CDP URL needs a larger `ttl_seconds`, which raises the default limit with it. Pass `max_duration_minutes` yourself to set it apart. With `on_exit="pause"`, the limit applies again each time you resume the browser.

The idle timeout is your organization's default unless you pass one, and that is `0`, never, unless your operator set it. If the browser has one, every message browser-use sends on its connection counts as activity, so an [idle timeout](../browsers.md#set-an-idle-timeout) does not pause a browser the agent is driving. Model turns send nothing, so set the timeout longer than your slowest turn.

## What browser-use options do not apply

browser-use refuses its options for its own hosted browsers on a `cdp_url` browser. Set the Platinum equivalent when the browser is created:

| browser-use 1.0 | On a Platinum browser |
|---|---|
| `headless` | Raises. Pass `headful` to `PlatinumBrowser`. |
| `cloud_profile_id` | Raises. Pass `profile_id`. |
| `cloud_proxy_country_code` | Raises. Pass `proxy={"type": "managed", "country": ...}`. |
| `cloud_timeout` | Raises. The adapter ends the browser on exit, and `max_duration_minutes` limits it on the server. |
| `live_view` | Raises. Watch the browser in the dashboard's **Browsers** tab. |
| `captcha_solver`, `solve_captcha()` | `captcha_solver` raises. `solve_captcha()` reports that no solver is available, and the agent handles a CAPTCHA itself. |
| `rotate_proxy()` | Not offered. The proxy is fixed at create; create a new browser for another exit. |
| Downloads | Stay inside the browser. browser-use does not copy them to the agent's workspace. |
| `window_size`, `viewport`, `user_agent`, `headers` | Removed in browser-use 1.0. A headful browser has a 1920x1080 screen, and the fingerprint sets the user agent. |

## Versions and telemetry

The extra pins browser-use 1.0.9. Newer 1.0 releases change `Browser` options, so upgrade the pin with the SDK. browser-use 0.x took the CDP URL as `BrowserSession(cdp_url=...)`, and the adapter does not support it.

browser-use sends usage telemetry by default. Set `ANONYMIZED_TELEMETRY=false` in the agent's environment to turn it off.

browser-use 1.0 runs the Python its model writes as your user, on your machine. To keep that code off your machine, run the agent in a Platinum [sandbox](../sandboxes.md).

## See also

- [Browsers](../browsers.md)
- [Python SDK](python.md)
- [MCP server](../agents.md#drive-a-browser)
