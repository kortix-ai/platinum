---
icon: Wall
title: Solve CAPTCHAs
description: Let a browser get past the CAPTCHAs it meets, automatically or on request. Billed per solve that works, free when it does not.
---

A browser created with `captcha: { solve: "auto" }` gets past the CAPTCHAs it meets by itself. Your code opens a page and carries on: it makes no CAPTCHA call, and it does not need to know a CAPTCHA was there. You pay for each solve that works. A solve that fails costs nothing.

Solving is off until your organization is granted it. Without the grant, a create with `captcha` answers `403 captcha_solving_not_enabled`. Ask for the grant, then set the mode per browser.

Use it only where the site allows automated access. Many sites' terms forbid solving their CAPTCHAs, and you are responsible for using it where it is allowed.

## Turn it on

```ts
const b = await pt.browsers.create({
  proxy: { type: 'managed', country: 'US' },
  captcha: { solve: 'auto', max_solves: 20, max_spend_usd: 0.05 },
});
```

```python
b = pt.browsers.create(proxy={"type": "managed", "country": "US"},
                       captcha={"solve": "auto", "max_solves": 20, "max_spend_usd": 0.05})
```

```bash
pt browser create --captcha auto --captcha-max-solves 20 --captcha-max-spend 0.05
```

| Field | Meaning |
| --- | --- |
| `solve` | `auto` (recommended), `manual` or `off`. |
| `max_solves` | At most this many solves in the browser's life. |
| `max_spend_usd` | At most this much spent on solves in the browser's life. |
| `share_custom_proxy` | With a [proxy of your own](browsers-identity.md): let CAPTCHAs bound to the browser's address be solved through it. The solver then receives that proxy's address and credentials. Default `false`. A managed proxy is never shared with the solver. |

`captcha` cannot be combined with `web_bot_auth`: a browser that tells sites it is an agent should not solve the challenges they put up for agents. It is fixed when the browser is created.

## What `auto` does

The browser's own agent watches every page. For each CAPTCHA it finds, it climbs a ladder and stops at the first rung that works:

1. **The browser's identity alone.** Many widgets pass without being asked anything. The fingerprint is on by default, and a [managed proxy](browsers-identity.md) gives the browser a residential address.
2. **A short wait for that pass.** Per type, at most: Cloudflare's challenge page 10 s, AWS WAF 3 s, GeeTest 1.5 s. reCAPTCHA v2 never passes by itself, so it gets no wait. Turnstile gets none either: where it passes on the browser's identity, it takes 6.5 to 13 s after its sitekey is in the page, and the solver answers in about 1.5 s, so the solve is asked for as soon as the agent finds the widget. That is faster (on a demo sign-in page, the token is accepted about 2 s after the widget shows instead of about 7 s), and it is billed where a wait would sometimes have passed for free (4 of 20 times on that page). A solve the agent asked for is billed even if you leave the page before it answers. Where Platinum turns it on for an organization, a page that loads itself again while its widget is solved (a reload, or the site sending you back to the same form) gets that solve on the new page: one solve, not two. A Turnstile or reCAPTCHA v2 token is bound to the widget's sitekey and the site's host, not to the page, and it was never used; it goes only into the same widget on a page of the exact same host, within 8 s. Where Platinum turns the click on for an organization (step 3), a Turnstile widget is waited on up to 6 s for that free click first. A challenge page that shows its checkbox will not pass by itself, so its wait ends as soon as the checkbox shows. Nothing is solved before the wait ends. A pass here costs nothing.
3. **A click on a checkbox.** Where Platinum turns it on for an organization, the browser clicks a checkbox the CAPTCHA shows, as a person would. It clicks Cloudflare's challenge page ("Just a moment...") once it shows its checkbox, and a Turnstile widget whose checkbox shows within 6 s of the agent finding it; a field you were typing into keeps the focus. A headful browser clicks with its display's pointer, a headless one with Chromium's input. A pass this way is free, as the wait is. At most 2 clicks a page, 10 an hour per browser and 5 per site, and none while a person has the browser.
4. **DataDome's slider, dragged in the browser.** Where Platinum turns it on for an organization, the browser drags DataDome's "slide right" CAPTCHA itself, as a person drags it. DataDome sends it when it doubts a visitor: a page answered 403, its device check, then a slider with no picture ("Slide right to secure your access"). DataDome's clearance only holds from the address it was earned from, so no solver elsewhere can earn it for your browser; the browser earns it through its own exit, and nothing about it leaves the browser. A pass is free (`browser.captcha_solved`, `type` `datadome`, `rung` `slide`). A slide the site does not take reports `browser.captcha_failed` with `slide_rejected`. One slide a page, at most 6 an hour per browser and 3 per site, none while a person has the browser. A picture puzzle, or a visitor DataDome has banned outright (no slider), is left to the next rung.
5. **The solver.** The agent sends what it found to the control plane, which asks the solver, keeps the caps and bills. The solver's key never enters the browser. The token goes into the page's response field and the callback the site registered runs. reCAPTCHA's script draws a widget's response field a moment after the widget's markup is in the page; a token that comes back before that field exists waits for it on the same page instead of being lost (up to 20 s; 8 s where Platinum turns on the carry above).
6. **A new exit.** A site that keeps challenging the browser is rejecting its address, and more solves there only cost. After three hard challenges (ones the wait did not pass) on one site within 10 minutes, or one Cloudflare or AWS WAF clearance the site rejected, the browser reports `browser.captcha_failed` with `captcha_repeats`: start a new browser on another exit. A widget already on the page is still solved; a challenge page the site keeps rejecting is left alone for 10 minutes. The browser does not switch its own exit: automatic exit moves are off by default. Where Platinum turns them on for an organization, a managed browser may instead be moved to another residential exit in the same country and timezone offset, once per site (`browser.captcha_exit_moved` reports it); a browser created from a saved profile is never moved.

Your client sees none of it. A reCAPTCHA v3 score has no widget to find and needs the site's action name, so `auto` leaves it to `manual`. In our runs the browser's identity alone scored 0.9, so asking is rarely needed.

The agent reads the page through the browser's DevTools port from a separate session and an isolated world. It never enables `Runtime` on a client's session, clicks nothing but a CAPTCHA's checkbox (where that click is on), drags nothing but DataDome's slider (where the slide is on), and never changes a page that has no CAPTCHA. A page without a CAPTCHA costs no network request: the agent calls the control plane only when it finds a widget.

### What it measured

Without a solver, on Dev through the managed US proxy:

| CAPTCHA | Passed with no solver | Sample |
| --- | --- | --- |
| reCAPTCHA v2 on a form | 0 of 36: the image challenge every time | 12 browser configurations (headless or headful, fresh or saved profile), 3 visits each |
| Cloudflare's challenge page on a site that uses it | 0 of 36 | the same 12 configurations, 3 visits each |
| reCAPTCHA v3 | scored 0.9 every time | 4 configurations (Linux or Windows, headless or headful), each identity version |
| Turnstile, no click and one click | 4 of 4 and 4 of 4 with the newest identity hardening; 2 of 4 and 1 of 4 before it | the same 4 configurations, one visit each |

So reCAPTCHA v2 and a real site's challenge page need the solver, while Turnstile and reCAPTCHA v3 mostly pass on the browser's identity. A Turnstile pass takes its time, though: with no agent at all, 13 passes on three sites came 6.5 to 13 s after the sitekey was in the page. The solver answers sooner, so `auto` asks it at once for Turnstile, and waits first only for the types where a free pass comes early.

With `auto`, on Dev, through the managed proxy, with pages that always show a CAPTCHA (a demo of each type). "Free" is a pass in the wait rung with no solver. "Solved" is a solver success; "Site accepted" is the site's own check where the page has one.

| Type | Runs | Passed free | Solved | Median solve time | Site accepted |
| --- | --- | --- | --- | --- | --- |
| Turnstile (3 demo pages) | 48 | 0 | 32 of 32 asked (16 runs on a demo key the solver rejects) | 2 s | 16 of 16 where the page checks |
| reCAPTCHA v2 (checkbox and invisible) | 45 | 0 | 35 of 45 | 12 s | 20 of 35 where the page checks |
| reCAPTCHA v3 | 15 | 0 | 15 of 15 | 3 s | 15 of 15 |
| GeeTest v4 | 16 | 0 | 16 of 16 | 3 s | not checked (no verifying page) |
| Cloudflare challenge page | 32 | 13 | 0 of 14 asked | 10 to 13 s to pass free | n/a |

On the demo challenge page, a headless browser with the fingerprint off passed free 0 of 8 times, with the fingerprint on 5 of 8, and a headful browser 8 of 16 either way. A real site's challenge page passed 0 of 36 times (above), so the demo is the easy case. The solver did not solve that page in our runs (it refuses a browser that does not present Windows Chrome), so treat solving it as best effort, prefer a headful browser or the fingerprint, and start a new browser on another exit when the page keeps coming back. Widgets that always ask (demo keys) never pass free. Real sites often do, which is why the wait comes first.

## Ask on request: `manual`

With `solve: "manual"` the browser solves nothing by itself. Ask for a pass over the pages it has open:

```ts
const r = await pt.browsers.captcha.solve(b.id, { type: 'recaptcha_v3', action: 'login' });
// { captchas: [{ type, outcome: 'solved' | 'passed' | 'failed', code?, ms, solve_id, token? }] }
const report = await pt.browsers.captcha.get(b.id);   // what it solved, passed and spent
```

```python
pt.browsers.captcha_solve(b["id"], type="recaptcha_v3", action="login")
pt.browsers.captcha(b["id"])
```

```bash
pt browser captcha solve brw_… --type recaptcha_v3 --action login
pt browser captcha show brw_…
```

`POST /v1/browsers/{id}/captcha/solve` takes `type` (one kind only) and `action` (reCAPTCHA v3). A reCAPTCHA v3 pass returns the token, for the site's own call. MCP agents have `browser_captcha_solve_billed` in the opt-in `solve` group, and `captcha` on `browser_create`.

The older `solve_captchas: true` option, which clicks Cloudflare Turnstile checkboxes with no solver and no charge, still works and is independent. Both can be on. Its click can pass Cloudflare's challenge page during that page's wait; a Turnstile widget goes to the solver as soon as `auto` finds it, without waiting for that click. With `solve_captchas` on, the agent's own click is off: that option's click does it.

## Addresses and tokens

Most tokens (reCAPTCHA, Turnstile widgets, GeeTest) are not bound to an address, so they are solved without a proxy and the solver never sees your browser's address.

Cloudflare's challenge page and AWS WAF issue a clearance cookie that holds only from the address and User-Agent it was earned with. With a [proxy of your own](browsers-identity.md) and `share_custom_proxy: true`, they are solved through that proxy, so the cookie works in the browser; the trade-off is that the solver receives that proxy's address and credentials, which is why it is off by default. A managed proxy's exit is never given to the solver. On a managed browser, AWS WAF is solved without a proxy (the cookie may not hold), and Cloudflare's challenge page is left to the browser's identity, the wait and, where it is on, the click (`needs_own_exit` if a solve is asked; then start a new browser on another exit). Without any proxy, the same applies.

By default a browser never changes its own exit for a CAPTCHA, so a sign-in keeps the address it was made from. A browser from a [saved profile](browsers-profiles.md) keeps the profile's exit in every case, even where automatic exit moves are turned on.

## Events and what you can read

Webhook events (subscribe like any other):

| Event | When |
| --- | --- |
| `browser.captcha_detected` | A browser found a CAPTCHA. |
| `browser.captcha_solved` | It passed. `method` is `waited` (free: the wait, a click on a CAPTCHA's checkbox, and then `clicks` says how many, or DataDome's slider dragged in the browser, and then `rung` is `slide`) or `solver` (billed). Carries `browser_id`, `type`, `host`, `price_usd`. |
| `browser.captcha_failed` | It did not pass. Carries `code`: `captcha_unsolvable`, `captcha_repeats`, `clearance_rejected` (the site did not take a solved clearance), `page_navigated` (the page moved on while it was solved: the token was not used, the solve is still billed, and `GET /v1/browsers/{id}/captcha` shows the code on that solve), `slide_rejected` (DataDome did not take the browser's slide: start a new browser on another exit), `solver_unavailable`, `solver_out_of_balance`, `needs_own_exit` (a challenge page bound to the browser's address, on a browser without a shared proxy of its own), `captcha_unsupported`. Free unless noted. |
| `browser.captcha_limit_reached` | A cap refused a solve. Carries `scope` (`browser` or `org`) and `limit` (`solves`, `spend` or `attempts`). |

`GET /v1/browsers/{id}` shows `captcha` (the mode and the caps in force). `GET /v1/browsers/{id}/captcha` lists the solves and their prices and totals them, for a deleted browser too. A solved, billed solve whose token was not used carries `code`: `page_navigated` (the page moved on), or `passed_meanwhile` (where the carry is on: the widget passed by itself while the solve was carried to it, reported as a free pass).

## What it costs

You are charged for each solve that works, at the price of its type. A failed solve, a timeout, a CAPTCHA that passed on its own and a solver that is down all cost nothing.

| Type | Price per solve |
| --- | --- |
| reCAPTCHA v2 | $0.0008 |
| reCAPTCHA v2 Enterprise | $0.0010 |
| reCAPTCHA v3 | $0.0010 |
| reCAPTCHA v3 Enterprise | $0.0030 |
| Turnstile | $0.0012 |
| Cloudflare challenge | $0.0012 |
| AWS WAF | $0.0020 |
| GeeTest | $0.0012 |

Each solve is one billing event, `browser.captcha_solve`, with the type as `size_class`, quantity 1 and the price above. Its `sandbox_id` is the browser's. List them in `GET /v1/billing/events?event_type=browser.captcha_solve` and match the `sandbox_id` to `sandbox_id` on the browser. A solve settles once however many times it is retried.

Cost per 1000 pages is `1000 × share of pages that ask × share the solver has to do × price`, and pages that pass on their own are free. We measured the first factor with the agent's detector (nothing solved, nothing billed) on 48 public pages through the managed proxy: 30 home pages and 18 sign-in or sign-up pages.

| Traffic | Pages that show one | Of which a wall (reCAPTCHA v2, Cloudflare challenge, AWS WAF) | Upper bound per 1000 pages, every wall solved and none passing free |
| --- | --- | --- | --- |
| Home pages of well-known sites (30) | 7 of 30 | 4 of 30 | $0.24 with `auto`; $0.34 if reCAPTCHA v3 is also asked for with `manual` |
| Sign-in and sign-up pages (18) | 3 of 18 | 0 of 18 | $0 with `auto`; $0.17 if reCAPTCHA v3 is asked for with `manual` |
| A page that always asks | all | all | $1.20 (Turnstile) or $0.80 (reCAPTCHA v2) |

Five of the ten pages that showed one only load reCAPTCHA v3, which is invisible and scores a visit without asking anything. `auto` does not solve it, so it costs nothing unless your code asks. These are encounter rates on a small sample, not a promise for your traffic: read `GET /v1/browsers/{id}/captcha` after a trial and scale it.

## Limits

A solve is asked only after both caps allow it, counting solves still in progress at their price. The per-browser caps are yours (`max_solves`, `max_spend_usd`) up to a platform default of 100 solves and $0.50 per browser. Each organization has a per-day cap of 10,000 solves and $20. A browser asks for at most 200 solves, failed ones included. When one is reached the page is left alone, `browser.captcha_limit_reached` fires and the browser carries on.

If the solver is down or out of balance, the page is left untouched, a `browser.captcha_failed` event says why and your code is not blocked. Nothing is charged.

## Which mode to use

| Use case | Mode | Why |
| --- | --- | --- |
| Signed-in accounts (an agent working in a customer's account) | `auto` | The CAPTCHA arrives mid-task and the agent should not stall or know. Use a saved profile: its browser's exit is never moved, so the account keeps its address. A [managed proxy](browsers-identity.md) and a saved profile keep the identity steady, which also keeps CAPTCHAs rare. Set `max_spend_usd`. |
| One-off tasks (book, buy, fill a form) | `auto` with a cap | Set `max_solves` to a handful. A solve costs a fraction of a cent and a stuck task costs a person. |
| High-volume crawling | `manual` with a budget | Most pages have no CAPTCHA. Solve only where your code sees the block, and keep the org's daily budget in your own code. Fewer than 1% of pages should ever call it. |
| [Sealed profiles](browsers-profiles.md#seal-a-profile) | `auto` | The sealed login is never exposed to the client, so the client could not solve a CAPTCHA that appears in it. The browser's own agent can. |
| Sites whose terms forbid it | `off` | Do not solve where it is not allowed. |

Start a new browser on another exit (or another profile) when you get `captcha_repeats`: more solves from one blocked address do not help.
