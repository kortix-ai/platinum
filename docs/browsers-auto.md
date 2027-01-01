---
icon: MagicWand
title: Auto mode
description: Let a browser without a saved profile choose its own network and CAPTCHA handling, move when a site blocks it, and come back when the block is behind it.
---

A browser created with `mode: "auto"` chooses its own network and CAPTCHA handling. It starts on the datacenter address, moves to a residential exit when a site blocks it, and moves back when the block is behind it. Your code opens pages and does its work.

Auto mode is off until your organization is granted it. Without the grant, a create with `mode` answers `403 auto_mode_not_enabled`.

## Turn it on

```ts
// Needs @platinum-dev/sdk after 0.13.5. Earlier versions drop `mode`: send the body over REST (see the curl tab).
const browser = await client.browsers.create({ mode: "auto" });
```
```python
browser = client.browsers.create(mode="auto")
```
```bash
pt api POST /v1/browsers -d '{"mode": "auto"}'
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"mode": "auto"}'
```

The exit country is `fingerprint.country`, or US when you give none. Add `"fingerprint": {"country": "DE"}` to the body for a German exit.

Anything you give beside `mode` is kept as given:

- With `proxy`, the network is fixed and auto never changes it.
- With `captcha`, even `{ "solve": "off" }`, CAPTCHAs are handled as you said.
- With `headful`, you get a window. Headless is the default either way.

### Use it only without a profile

Auto mode is for browsers **without** a saved profile. A [profile](browsers-profiles.md) is an identity, and a signed-in account that changes address mid-session looks like a stolen session to the site.

- A profile keeps the network it was created with, for life. Give it `proxy: { type: "managed", country }` for its own residential exit, or nothing for the datacenter address.
- `mode: "auto"` with `profile_id` answers `400 auto_mode_profile`.
- `mode: "auto"` with `credentials` answers `400 auto_mode_credentials`, because a browser with saved logins signs in.

## What the browser does

1. It starts on its datacenter address. That is the fastest route and adds no proxy bytes. Most pages load there: search, news, forms, most stores.
2. Each page it loads gets a verdict, read from what the site's bot manager puts in fixed places: the page's HTTP status and URL, its title, and the bot manager's own script, iframe or element ids. These count as a block:
   - an AWS WAF challenge;
   - a PerimeterX, DataDome, Akamai or Imperva block page;
   - Cloudflare's "you have been blocked" page;
   - Google's `/sorry/` page;
   - Amazon's captcha;
   - a page for another country ("Select your country");
   - a page with nothing in it.

   Each block needs both the bot manager's answer (the page's status, or the URL it answers on) and its own script or frame. Text in a page never counts, so a forum post quoting a block message is not a block. An element id alone never counts either: a docs page whose heading reads "PX Captcha" is not a block. A bare 403, such as a sign-in wall, is not one.
3. When a site blocks the datacenter address, the browser takes a residential exit the way a managed create does: fresh exits are checked from the control plane, and the first one that answers from the browser's country is used. Only then does the browser move to it and load the page again by itself. If the block page named the page it stood in for, that page is loaded instead.
   - If no exit answers from the country, the browser stays on the datacenter address. It never uses an exit outside the country.
   - Hosts that already loaded directly, and Google search (which blocks residential exits), stay on the datacenter address.
   - The blocked site's bot-management cookies are dropped, so the site judges the new address afresh. Sign-in cookies stay.
4. On the exit, a host that is blocked twice and never tried the datacenter address goes back to the datacenter address. A browser does this for at most 8 hosts, and 2 per site.
5. After 5 clean page loads on the exit, the browser goes back to the datacenter address. The site it moved for counts too, until that site blocks the datacenter address a second time. So one false block does not keep billing the session at the residential rate. Sites your organization already learned need the exit do not count.
6. A CAPTCHA inside a page that loaded is [solved](browsers-captcha.md) when your organization has CAPTCHA solving. A Cloudflare challenge page goes the same way: changing the network does not get past it.

A browser makes at most 6 network changes, failed attempts included. Hosts put back on the datacenter address never use the last 2, which stay for a move and the way back. One tab's pages cause at most 2 changes. A host blocked on both routes is left as it is, and your code sees the page.

## What it remembers

When a move worked, meaning the page after it passed, the browser remembers the host for your organization as needing the exit, for 7 days. Loads of a remembered host never count toward going back to the datacenter address. Memory is written only for a host the browser was actually moved for, and only as "needs the exit".

## Reads and events

`GET /v1/browsers/{id}` shows `mode: "auto"` and `auto`:

```json
{ "egress": "residential", "country": "US", "direct": ["google.com", "*.google.com", "www.amazon.com"], "changes": 1 }
```

- `egress` is `direct` (the datacenter address), `residential` (the checked exit; `proxy` then shows it with its `exit_ip`), or `fixed` (created with `proxy`).
- The webhook `browser.egress_changed` carries `host`, `signal` (what the verdict saw), `from`, `to` and `changes`.

## Billing

Auto mode adds no new charge:

- residential bytes are billed only for the connections that went through the exit;
- solves are billed per success;
- everything else is billed as for any browser.

On a site that needs nothing, an auto browser pays no residential bytes. An auto browser uses at most 200 MiB through the exit. Past that, it goes back to the datacenter address within about 30 seconds and moves no more. On a site that blocks the datacenter address, it pays about what a browser on the managed proxy would; the blocked first attempt goes out on the datacenter address.

## Limits

- **The IP changes when the browser moves.** That is why auto mode is never used for a profile.
- **The timezone is the country's.** After a move, the page keeps the timezone it started with, and the exit can be in another zone of the same country.
- **A move cuts the browser's open connections,** so the next request takes the new route. This happens at most once every 15 seconds. Chromium retries the requests that are safe to retry.
