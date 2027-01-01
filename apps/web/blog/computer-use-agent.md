---
title: "Computer use agents: give each browser its own microVM"
description: "What a computer use agent is, and how to run its Chromium in an isolated microVM with restricted CDP, saved profiles and live handoff."
date: 2026-12-24
author: "Platinum team"
tags: ["browsers", "computer-use", "agents"]
cover: "isolate"
---

A computer use agent is an AI agent that operates a computer the way a person does: it reads the screen, then clicks, types and navigates. For an agent that works through web pages, run its browser in its own microVM — a Platinum (platinum.dev) browser — so the pages it visits and the logins it carries sit apart from your server.

A browser is a 2 vCPU, 2 GiB sandbox: $0.0864 per running hour for compute and memory, plus 10 GB of disk ([rates](/docs/billing)); paused, it bills only its disk.

![The agent loop stays on your server while Chromium runs in a Platinum microVM, driven over CDP; a person can take over through a live link.](/blog/computer-use-agent/loop.svg)

## What a computer use agent needs from its computer

A browser session is a credential store. Every page the agent opens runs JavaScript, and a prompt injection on one page can steer the next click into a signed-in account. A browser on your server uses that server's network and disk, and any code that can read its profile can copy its cookies.

Platinum gives each browser its own [sandbox](/docs/sandboxes): a Cloud Hypervisor microVM with its own kernel. Your agent stays on your server and drives Chromium over a CDP URL, so the profile stays on the VM's disk ([Browsers](/docs/browsers)).

## Keep cookies off the agent's CDP connection

Create the browser with `cdp_access: "restricted"` before you hand the CDP URL to the agent. The agent still drives every page and acts as the signed-in user, but it cannot read cookies, stored site data or `Authorization` headers over CDP; Playwright's `context.cookies()` and `storageState()` fail. A page's own script can still read cookies that are not `httpOnly` with `document.cookie`. The mode is fixed at create ([Restricted CDP](/docs/browsers#restricted-cdp)).

Sign in once by hand, save the profile, and start later browsers signed in ([Saved profiles](/docs/browsers-profiles)). Create from that profile with `profile_id` and `persist: true`, and every stop the API makes saves the browser into its profile first, whether you paused it, deleted it, or its idle or maximum run time expired.

## Hand the screen to a person

A page that asks for a one-time code, a password or a CAPTCHA stops an autonomous agent. Start a [handoff](/docs/browsers-manage#hand-off-to-a-person): the person gets a control link with your instructions, while the agent's input, navigation and tab changes are refused until Done. With `block: "all"`, the agent gets no page content during the handoff, and a recorded browser stops recording until it ends.

## Choose what each browser keeps

| Setting | What it gives | Worth knowing |
|---|---|---|
| Headless (default) | Page view for the agent and live view | No window; viewport 500 to 1920 wide |
| Headful | Chromium window on a virtual 1920×1080 screen | `file://`, `chrome://` and the browser's own UI are blocked |
| Restricted CDP | Agent drives pages; cannot read cookies or storage over CDP | Fixed at create; `localhost` and private addresses refused |
| Saved profile | Cookies, plus `localStorage` for up to 400 sites, or the whole profile directory | Loaded once at create; changes stay in that browser unless saved again |
| [`record: true`](/docs/browsers-recordings) | The visible tab as an H.264 MP4, without pages knowing | Up to 240 minutes or 1 GiB per file; kept 7 days |

## Connect Playwright and start

Install `platinum-sdk` and Playwright, then create a browser and connect ([quickstart](/docs/browsers#quickstart)):

```python
import os
from platinum import Platinum
from playwright.sync_api import sync_playwright

client = Platinum(token=os.environ["PT_TOKEN"], api_url=os.environ["PT_API_URL"])
browser = client.browsers.create(name="computer-use", cdp_access="restricted")

with sync_playwright() as p:
    pw = p.chromium.connect_over_cdp(browser["cdp_url"])
    context = pw.contexts[0] if pw.contexts else pw.new_context()
    page = context.new_page()
    page.goto("https://example.com")
    print(page.title())  # Example Domain
    pw.close()

client.browsers.delete(browser["id"])
```

`pw.close()` only disconnects Playwright. The browser keeps running, and is billed, until you pause or delete it. Pause bills only disk; the profile survives, while memory, open tabs and session cookies not yet written may not ([Manage browsers](/docs/browsers-manage#pause-and-resume-a-browser)). A CDP URL lasts an hour by default; mint a shorter one with `ttl_seconds` for the next connection, or rotate it to cut off every URL you already handed out.

## When a Platinum browser fits

Pick a Platinum browser for computer use agents that work through web pages: cloud Chromium over CDP, headless or headful, with saved profiles, live handoff and recording on one API. It is not a Windows or macOS desktop, and a headful browser blocks `file://` and its own browser UI, so an agent that drives native desktop applications needs another machine.

A CDP URL lasts 60 to 86400 seconds, and a browser can run for up to 10080 minutes in one go ([limits](/docs/browsers#limits)). Delete a browser when its task ends.

Sources checked December 2026: the linked Platinum docs on browsers, browser management, profiles, recordings, sandboxes and billing.
