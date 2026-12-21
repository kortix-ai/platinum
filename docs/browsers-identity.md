---
icon: ShieldCheck
title: Fingerprint and proxies
sidebarTitle: Fingerprint & proxies
description: Set the desktop a browser presents, route its traffic through a proxy, and sign its requests.
---

Every browser presents one consistent desktop Chrome, and you choose where its traffic leaves from. Set the fingerprint, the proxy and request signing at create. They cannot change later.

| To | Use |
| --- | --- |
| Present a desktop that matches the exit address | [`fingerprint`](#set-the-fingerprint) |
| Send traffic through your own proxy | [`proxy: { server }`](#route-through-your-own-proxy) |
| Leave from a residential address | [`proxy: { type: "managed" }`](#use-the-managed-residential-proxy) |
| Tell sites the browser is a signed agent | [`web_bot_auth`](#sign-requests-with-web-bot-auth) |
| Click Cloudflare Turnstile checkboxes, at no charge | [`solve_captchas`](#let-the-browser-click-turnstile) |
| Keep pages from telling a CDP client is attached | [Console events off](#hide-the-cdp-client), the default |

To solve every kind of CAPTCHA, see [Solve CAPTCHAs](browsers-captcha.md). To let the browser choose its network by itself, see [Auto mode](browsers-auto.md).

## Set the fingerprint

Pass `fingerprint` at create. Without it, the browser presents a US desktop on Linux.

The user agent and client hints agree with the platform and never say `HeadlessChrome`. The browser also reports a screen and window size, core and memory counts, a WebGL GPU, languages, a locale and a timezone. The same values hold in every page, frame and worker.

```ts
const browser = await client.browsers.create({
  profile_id: "bpf_01...",
  fingerprint: { country: "DE", platform: "windows" },
});
```
```python
browser = client.browsers.create(profile_id="bpf_01...", fingerprint={"country": "DE", "platform": "windows"})
```
```bash
# pt browser create has no --fingerprint flag. Send the body with pt api.
pt api POST /v1/browsers -d '{"profile_id": "bpf_01...", "fingerprint": {"country": "DE", "platform": "windows"}}'
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"profile_id": "'$PROFILE_ID'", "fingerprint": {"country": "DE", "platform": "windows"}}'
```

| Field | Default | Meaning |
| --- | --- | --- |
| `country` | [where the address is](#match-the-place-to-the-address), else `US` | ISO 3166-1 alpha-2. Picks the languages and the timezone. One of `US`, `CA`, `GB`, `IE`, `AU`, `NZ`, `IN`, `SG`, `DE`, `AT`, `CH`, `FR`, `BE`, `NL`, `ES`, `PT`, `IT`, `PL`, `SE`, `NO`, `DK`, `FI`, `BR`, `MX`, `AR`, `JP`, `KR`, `TW`, `HK`, `ZA`, `AE`, `IL`, `TR`. |
| `timezone` | the country's | IANA timezone, such as `Europe/Berlin`. |
| `locale` | the country's first language | BCP 47 locale, such as `de-DE`. |
| `platform` | the profile's pinned platform, else `linux` | `linux` (the browser's real OS), `windows` or `mac`. See [Pick a platform](#pick-a-platform). |

The fingerprint is drawn from the [saved profile](browsers-profiles.md) when you pass `profile_id`, and from the browser otherwise. So every browser you start from one profile is the same machine. A profile also keeps the platform it was saved on (see [Keep a profile on one machine](browsers-profiles.md#keep-a-profile-on-one-machine)). A [headful](browsers.md#choose-headless-or-headful) browser presents its 1920x1080 screen, with its window maximized clear of the platform's bars: a 48 px taskbar at the bottom for `windows`, a top bar for `linux` and `mac`. The rest of the fingerprint applies. A page your client opens with its URL in one step (CDP's `Target.createTarget` with a `url`) whose first document has no request of its own, a `data:` URL or one a service worker answers, can run that document before the fingerprint is in place.

With `windows`, a page that looks up a font by family name (CSS `font-family`, `system-ui`) finds the families of a Windows 10 or 11 desktop and not the browser's Linux ones. A Linux font stands in for each. A page that loads a font with CSS `local()` still finds the Linux fonts and no Windows ones. The text, emoji and WebGL rendering stay Linux's, so checkers that compare them with the OS can still flag the browser: Fingerprint's demo calls it an anti-detect browser, and iphey calls it unreliable. With `mac`, the fonts are Linux's.

Human-like input is off by default; Platinum turns it on one organization at a time. With it on, a page your client loads in the browser's first tab has the keyboard focus, as a page does once a person has typed its address: `document.hasFocus()` is `true`. A tab your client opens has it either way. A mouse event your client sends with `Input.dispatchMouseEvent` and no `force` presses like a mouse: `pointerdown` reads `pressure` 0.5, and an event with no button held reads 0. A `force` you send, and a pen or touch event, go to the page as sent. It applies to headless and headful browsers created after it is turned on.

Pass `"fingerprint": false` if your client applies a fingerprint of its own. The first tab of such a browser starts as Chromium starts it, with the keyboard focus in its address bar.

### Pick a platform

Keep the default, `linux`, unless a site refuses it. Some sites refuse or challenge a Linux desktop on the first request. For those sites only, create the browser as `windows`, the most common desktop.

Never use `windows` or `mac` for a site behind DataDome (its block page is answered by `server: DataDome`, with a frame from `captcha-delivery.com`). DataDome's device check, the script it runs before it decides, tells a `windows` or `mac` browser from a real one, and bans it: no CAPTCHA, nothing to solve. On Dev (2026-12-07, Yelp, managed US exits) it banned 18 of 19 `windows` browsers, every one that ran its device check, whether the GPU was reported as Direct3D or as the browser's own and whether the fonts were Windows' or Linux's, and 2 of 2 `mac` browsers. A `linux` browser on the same exits got DataDome's slider instead, 12 of 15 times (two of the other three were banned at the first request, before any script ran: the exit's own standing), and [CAPTCHA solving](browsers-captcha.md) passes that slider.

Where Platinum turns it on for an organization, a browser with `captcha` set switches its platform by itself for a site that refuses the one it presents, and loads the page again: to `linux` when DataDome's device check bans a `windows` or `mac` browser, and to `windows` when a site refuses a Linux desktop's user agent ("your browser looks like an automated program"). The user agent and its client hints, `navigator.platform`, the WebGL GPU and the speech voices change; the window, screen and fonts the browser started with stay, and your client keeps its connection and its tabs. It switches once per site and at most twice per browser, never while a person has the browser, and never for a browser from a [saved profile](browsers-profiles.md) or one given saved logins. Your organization's later browsers start each site on the platform that passed there, for 24 hours.

```ts
const browser = await client.browsers.create({ fingerprint: { platform: "windows" } });
```
```python
browser = client.browsers.create(fingerprint={"platform": "windows"})
```
```bash
pt api POST /v1/browsers -d '{"fingerprint": {"platform": "windows"}}'
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"fingerprint": {"platform": "windows"}}'
```

The user agent, client hints, screen, GPU and speech voices match the platform you pick. The fonts and text rendering stay Linux's, so a fingerprint checker that compares them with the OS flags a `windows` or `mac` browser.

A create without `platform` presents the profile's pinned platform, else the default. `GET /v1/browsers/limits` returns the default as `default_platform`.

### Match the place to the address

Sites compare the browser's timezone and languages with where its IP address is. Unless you name a `country`, `timezone` or `locale`, the fingerprint is placed where the address is.

- Behind a proxy, the country is the proxy's `country`, else the exit IP's. The timezone is the exit's zone in that country, as the exit-IP lookup finds it: a `US` exit in New York presents `America/New_York`. The create answer's `proxy.timezone` is the zone the page runs in.
- When the lookup finds no zone in that country, the timezone does not move. A browser from a saved profile keeps the zone that proxy's exit last had for the profile. Any other browser keeps the zone it was drawn in.
- With no proxy, only the timezone moves, to the main zone of the country the region's hosts are in, such as `America/New_York` for `us-east`. The languages stay US English. Hosts in more than one country leave a US desktop.
- A browser from a saved profile with no proxy is a US desktop in every region, so the profile is the same machine wherever it runs.

A fingerprint that names a place keeps it. With `"fingerprint": false`, the timezone and languages follow the proxy's exit.

## Route through your own proxy

Route a browser through your own HTTP, HTTPS or SOCKS5 proxy by passing `proxy` with a `server`.

1. In **Browsers**, click **New browser**.
2. Under **Network**, pick **Your own proxy**.
3. Fill in **Server**, and the username and password if it needs them.
4. Click **Create**.

```ts
const browser = await client.browsers.create({
  proxy: { server: "socks5://proxy.example.com:1080", username: "me", password: process.env.PROXY_PASSWORD, country: "DE" },
});
```
```python
import os

browser = client.browsers.create(proxy={
    "server": "socks5://proxy.example.com:1080", "username": "me",
    "password": os.environ["PROXY_PASSWORD"], "country": "DE",
})
```
```bash
# create.json holds the same body as the curl tab. pt browser create has no --proxy flag.
pt api POST /v1/browsers -d @create.json
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"proxy": {"server": "socks5://proxy.example.com:1080", "username": "me", "password": "'$PROXY_PASSWORD'", "country": "DE"}}'
```

| Field | Meaning |
| --- | --- |
| `server` | `http://`, `https://` or `socks5://` with host and port. Credentials can go in it (`http://user:pass@host:port`) instead of `username` and `password`. |
| `username`, `password` | At most 255 bytes each. |
| `country` | ISO 3166-1 alpha-2. Sets only the languages and the country the timezone is in; your proxy picks the exit. Without it, they follow the country of the exit IP. The timezone is the exit's zone in that country. |

- Your proxy is reached from inside the browser's sandbox, so it must be reachable from the internet.
- The proxy resolves hostnames. Chromium resolves none itself.
- WebRTC sends no UDP around the proxy, so a page cannot read the browser's real address. HTTP/3 is off, because it is UDP.
- Platinum stores the username and password encrypted and never returns them.

## Use the managed residential proxy

Use Platinum's residential proxy by passing `proxy` with `type: "managed"`. It is the same proxy that sandboxes use with [`network.residential_proxy`](residential-proxy.md). `country` picks the exit country.

```ts
const browser = await client.browsers.create({ proxy: { type: "managed", country: "US" } });
```
```python
browser = client.browsers.create(proxy={"type": "managed", "country": "US"})
```
```bash
pt api POST /v1/browsers -d '{"proxy": {"type": "managed", "country": "US"}}'
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"proxy": {"type": "managed", "country": "US"}}'
```

In the dashboard's **New browser**, pick a country under **Location**, or **Any country**.

With a `country`, the browser starts only on an exit that is in that country:

- Before `create` returns, the browser looks up its exit's country through the proxy, at `ipinfo.io`, and at `get.geojs.io` when the first names none.
- An exit in another country is dropped. The browser moves to a new exit and checks again, up to three exits. If none is in the country, the create fails with `proxy_exit_country_mismatch`.
- An exit no lookup can place is asked once more. If it is still unplaced, the create fails with `proxy_exit_unverified`. Retry after the `Retry-After` seconds.
- An exit that answers no request fails the create with `proxy_exit_unreachable`. Create the browser again to get a new exit.
- Each new exit adds about a second. The whole check, DNS over HTTPS included, takes at most 10 seconds; past that the create fails with `proxy_exit_unreachable`.

Without a `country`, any exit is accepted.

Browsers started from one [saved profile](browsers-profiles.md) share one exit in each country, so sites see the same machine arrive from the same address. They keep it while the provider does and while it is in the `country`. A browser that finds the profile's exit elsewhere moves to a new one, and the profile's next browsers start on that new exit. If it finds none in the country, the profile's next browser starts on exits it did not try. An exit the lookups cannot place is kept once, so a short lookup outage does not move the profile's address.

The managed proxy is billed per GiB, like [the residential proxy for sandboxes](billing.md). It needs an organization that has bought credits.

- It carries ports 80 and 443. The browser's sandbox sends nothing else but DNS queries to `1.1.1.1` and `8.8.8.8`, so a page on another port, such as `http://example.com:8080`, does not load.
- It has no bypass list: `github.com` and `*.platinum.dev` go through the exit too. Only requests to the Platinum API connect directly.
- Chromium resolves hostnames over DNS over HTTPS through the exit, with Cloudflare's and Google's resolvers. It works while the exit reaches either one. A DNS leak test sees those resolvers at the exit's address.
- Platinum is rolling the port and DNS rules out host by host. A browser on a host that runs an older host agent can still reach other ports and resolvers from the sandbox's own address.

> **Tip:** Name the [region](regions.md) nearest your proxy's exit country with `region`, if your organization has one. Every page request travels from the browser to the exit and back, so a browser far from its exit pays the distance on each round trip. Measured on Dev: from eu-west, the first navigation took 1.9 s through a US exit and 0.55 s through a French one.

### Target a state, city or network

Narrow the exit beyond its country by adding `state`, `city`, `asn` or `network` to the managed proxy.

```ts
const browser = await client.browsers.create({
  proxy: { type: "managed", state: "US-CA", city: "Los Angeles" },
});
console.log(browser.proxy?.exit_city, browser.proxy?.exit_in_target); // Los Angeles true
```
```python
browser = client.browsers.create(proxy={"type": "managed", "country": "US", "asn": 7922})
print(browser["proxy"]["exit_asn"], browser["proxy"]["exit_in_target"])  # 7922 True
```
```bash
pt api POST /v1/browsers -d '{"proxy": {"type": "managed", "state": "US-CA", "city": "Los Angeles"}}'
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"proxy": {"type": "managed", "state": "US-CA", "city": "Los Angeles"}}'
```

In the dashboard, the **State**, **City**, **ASN** and **Exit pool** fields appear under **Residential** once targeting is on for your organization.

| Field | Meaning |
| --- | --- |
| `state` | ISO 3166-2 state or region, such as `US-CA`, or `CA` with `country: "US"`. Without `country`, the state gives it. US, Canadian and Australian codes are checked against the full list. |
| `city` | The city as commonly spelled in English, such as `New York`. Needs a `country` or a `state`. Letters, digits, spaces, `'`, `-` and `.`, in one script. A name in another script, such as Moscow in Cyrillic, is refused: write `Moscow`. |
| `asn` | Autonomous system number of the exit's network, such as `7922` or `"AS7922"`. |
| `network` | `residential` (the default) or `mobile`, for exits on mobile carriers. |
| `strict_target` | `true` fails the create when the exit lands outside the `state` or `city`, instead of reporting it. Needs a `state` or a `city`. |

- Targeting is off until the deployment turns it on, for everyone or for your organization. Until then, a `state`, `city`, `asn` or `network: "mobile"` is refused with `residential_targeting_unsupported`. A `country` alone, and `network: "residential"`, always work.
- Which combinations work depends on the deployment's residential providers. One that none of them serves is refused with `residential_targeting_unsupported`, and the message says what each provider lacks. A filter you asked for is never dropped on the way to a provider.
- Each combination is its own exit. A [saved profile](browsers-profiles.md) used with two cities has two exit addresses.

**Check where the exit landed.** At create, the browser looks its exit up through the proxy. The `asn` is enforced: an exit in another network is replaced by another exit, up to three, and the create fails with `proxy_exit_asn_mismatch` when none is in it. A `state` and a `city` are best effort, because the provider and the lookup place addresses with different geo databases. A miss is reported, and with `strict_target` the exit is replaced the same way, then the create fails with `proxy_exit_outside_target`. The check is the one lookup the country already needs, and the whole exit check, the replacements included, ends within 10 seconds. The mobile pool is not checked.

The browser records the exit it ended on: `proxy.exit_ip`, and with it `exit_city`, `exit_region` and `exit_asn` when the lookup said. A saved profile keeps one exit per country, state, city, ASN and pool, so a browser asking for Los Angeles never moves the exit a Chicago browser of the same profile starts on.

| Read field | Meaning |
| --- | --- |
| `exit_city`, `exit_region`, `exit_asn` | Where the lookup placed the exit. `null` when it did not say. |
| `exit_in_target` | `true` when the exit is in the `state`, `city` and `asn` you asked for, `false` when it is not, `null` when the lookup did not say. |

**Timezone.** A `state` alone in the US, Canada or Australia sets the browser's timezone from the start, such as `America/Los_Angeles` for `US-CA`. With a `city`, the [fingerprint](#set-the-fingerprint) follows the exit's timezone. The state's zone is only the fallback.

## Sign requests with Web Bot Auth

Sign every http(s) request a browser sends by passing `web_bot_auth` at create. The signatures follow [Web Bot Auth](https://datatracker.ietf.org/doc/draft-ietf-webbotauth-httpsig-protocol/), an [HTTP Message Signature](https://www.rfc-editor.org/rfc/rfc9421) profile. Sites whose bot manager verifies signed agents, such as Cloudflare, then recognise the browser.

- `web_bot_auth: true` signs under the platform's key. Its public keys are at `/.well-known/http-message-signatures-directory` on the API host.
- `web_bot_auth: { "key_id": "..." }` signs under one of your organization's own [signing keys](#create-a-signing-key).

Use your own key to keep your own reputation. The platform's key gives every customer one identity.

```ts
const browser = await client.browsers.create({ web_bot_auth: true });
```
```python
browser = client.browsers.create(web_bot_auth=True)
```
```bash
pt browser create --web-bot-auth
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"web_bot_auth": true}'
```

In the dashboard's **New browser**, turn on **Web Bot Auth**.

### Create a signing key

Platinum generates an Ed25519 key for your organization. The private key is stored encrypted and is never returned.

```ts
const key = await client.browsers.signingKeys.create({ name: "checkout-agent" });
console.log(key.id, key.signature_agent);
```
```python
key = client.browsers.signing_keys.create(name="checkout-agent")
print(key["id"], key["signature_agent"])
```
```bash
pt browser signing-key create --name checkout-agent
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/signing-keys" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "checkout-agent"}'
```

To bring your own key, pass its private key as `private_key`, in PKCS#8 PEM or as a JWK (`--private-key-file key.pem` in the CLI). Only Ed25519 keys are accepted.

| Field | Meaning |
| --- | --- |
| `id` | The key's JWK thumbprint ([RFC 7638](https://www.rfc-editor.org/rfc/rfc7638)). Sites see it as `keyid`. |
| `public_key` | The public key as a JWK. |
| `source` | `generated` or `uploaded`. |
| `signature_agent` | The URL each signature names in its `Signature-Agent` header. |
| `directory_url` | Where Platinum serves this key's signed key directory. |
| `status` | `active`, then `retiring` after a rotation, then `retired` when the overlap ends. |

List keys with `signingKeys.list` and read one with `signingKeys.get`. Reads need `browsers:read`. Creating, rotating and deleting need `browsers:write`, and each is recorded in the [audit log](audit.md).

### Sign with your key

Pass the key's `id` as `web_bot_auth.key_id`.

```ts
const browser = await client.browsers.create({ web_bot_auth: { key_id: key.id } });
```
```python
browser = client.browsers.create(web_bot_auth={"key_id": key["id"]})
```
```bash
pt browser create --web-bot-auth-key "$KEY_ID"
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"web_bot_auth": {"key_id": "'$KEY_ID'"}}'
```

`get` shows the key as `web_bot_auth_key_id`. The private key never enters the browser. The browser asks Platinum for one signature per site, good for one minute. If signing fails, that request goes out unsigned.

Each request carries three headers:

```http
Signature-Agent: "https://api.platinum.dev/v1/web-bot-auth/directories/wbd_..."
Signature-Input: sig1=("@authority" "signature-agent");created=1764700000;keyid="...";alg="ed25519";expires=1764700060;nonce="...";tag="web-bot-auth"
Signature: sig1=:...:
```

### Serve the key directory

By default, a key names your organization's directory on Platinum, at `/v1/web-bot-auth/directories/<id>`. It lists your organization's keys and no one else's. Verifiers fetch it from the `Signature-Agent` URL.

To use your own domain, pass `signature_agent` when you create the key. Then serve the directory at `/.well-known/http-message-signatures-directory` on that host, for example by proxying that path to the key's `directory_url`. Pass the body and the `Content-Type`, `Content-Digest`, `Signature-Input` and `Signature` headers through unchanged.

To register with [Cloudflare's signed agents](https://developers.cloudflare.com/bots/concepts/bot/signed-agents/), use a key with your own `signature_agent`. Cloudflare needs the directory on your own host. Submit its URL in the Cloudflare dashboard's **Bot Submission Form**, with **Request Signature** as the verification method.

### Rotate a key

Rotation adds a new key beside the old one, with the same `signature_agent`. Both stay published and both sign for `overlap_seconds`, one day by default. A browser keeps signing with the key it was created with. When the overlap ends, the old key leaves the directory and its browsers sign with the newest key.

```ts
const next = await client.browsers.signingKeys.rotate(key.id, { overlap_seconds: 86400 });
```
```python
next_key = client.browsers.signing_keys.rotate(key["id"], overlap_seconds=86400)
```
```bash
pt browser signing-key rotate "$KEY_ID" --overlap 86400
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/signing-keys/$KEY_ID/rotate" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"overlap_seconds": 86400}'
```

Pass `private_key` to rotate to a key you bring. A key rotates once; rotate its newest successor next. After a leak, rotate with `overlap_seconds: 0`.

### Delete a key

Deleting a key removes it and its private key. Within 30 seconds, its browsers move to the newest key of its rotation. With no key left, they send requests unsigned.

```ts
await client.browsers.signingKeys.delete(key.id);
```
```python
client.browsers.signing_keys.delete(key["id"])
```
```bash
pt browser signing-key rm "$KEY_ID"
```
```curl
curl -X DELETE "$PT_API_URL/v1/browsers/signing-keys/$KEY_ID" -H "Authorization: Bearer $PT_TOKEN"
```

## Let the browser click Turnstile

Create the browser with `solve_captchas: true` to have it click the checkbox of a Cloudflare Turnstile widget or challenge page by itself. It works with Playwright, Puppeteer or no client at all. Your code waits for the page.

```ts
const browser = await client.browsers.create({ solve_captchas: true, proxy: { type: "managed", country: "US" } });
```
```python
browser = client.browsers.create(solve_captchas=True, proxy={"type": "managed", "country": "US"})
```
```bash
pt api POST /v1/browsers -d '{"solve_captchas": true, "proxy": {"type": "managed", "country": "US"}}'
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"solve_captchas": true, "proxy": {"type": "managed", "country": "US"}}'
```

In the dashboard's **New browser**, turn on **Solve CAPTCHAs**.

Cloudflare decides mostly on the IP address whether to ask for a click. From a datacenter address it asks almost every time. Through the [managed residential proxy](#use-the-managed-residential-proxy), its challenge page usually passes with no click.

How the browser clicks:

- It waits 3 seconds for a pass without a click. Then it moves the mouse to the checkbox the way a hand does and clicks. It tries up to three times, 8 seconds apart.
- It never reads the token, and the page's scripts cannot see it.
- It clicks only when the widget itself is under the pointer, so a page that covers the checkbox with something else gets no click.
- It clicks at most 3 times a minute and 10 times an hour per browser, and 5 times an hour per site. It skips tabs in the background.
- It waits while your client types or presses the mouse. If your client was typing just before the click, the focus goes back to its field.
- It clicks nothing during a [handoff](browsers-manage.md#hand-off-to-a-person).
- It does not solve reCAPTCHA, hCaptcha or GeeTest, a widget inside another site's frame, or a widget on a `cloudflare.com` page.

Reads of the browser return `"solve_captchas": true`. It cannot be combined with `web_bot_auth` or `"fingerprint": false`. An organization creates at most 20 browsers with `solve_captchas` an hour in each region, deleted ones included.

On Dev, headless browsers with `solve_captchas` and a client that never clicked passed the Turnstile widget 30 of 30 times and the challenge page 38 of 40 times.

## Hide the CDP client

With console events off, the default, a page cannot tell that a CDP client is attached. Playwright and Puppeteer turn on Chrome's `Runtime` domain for every page, and Chrome then copies every console call's arguments for the client. A page that logs a large object and times it sees that cost, so detection sites report "CDP detected". The browser answers the `Runtime` domain for your client instead, so the copying never happens.

What your client sees with console events off:

- No console calls (`console.log` and the like) and no uncaught errors from the page.
- A function you expose (`exposeFunction`, `exposeBinding`) is a JavaScript stand-in for the first moments of each new document. Calls the page makes then reach your client right after, in order. A page that leaves the document within those moments loses those calls.
- Execution contexts have no `uniqueId`.

With [`console_events: true`](browsers.md#console-events), pages can tell that a client is attached. A page your client opens with its URL in one step (`Target.createTarget` with a `url`, not `newPage()` then `goto()`) can also run its first document before the fingerprint is in place. Your client's commands reach the browser exactly as sent, so a mouse event with no `force` reads `pressure` 0 even with human-like input on.

### Match Chrome's defaults

Two more sets of changes make a page see what it would see in Chrome. Both are off by default, and Platinum turns them on per organization. They apply to browsers created after that, headless and headful.

The first set makes some things wait for a user gesture, as in Chrome:

- A popup opens, and media plays with sound, only after a gesture. A click your client sends is one. So is an evaluate with `userGesture: true`, which Playwright and Puppeteer send. A raw `Runtime.evaluate` without it gets `null` from `window.open`.
- A headless page that scrolls shows a 15 px scrollbar, as a headful one does. Screenshots keep their size.
- A frame from another site stores its data apart, keyed by the site that embeds it. A [saved profile](browsers-profiles.md) keeps each site's own storage, not what a site stored inside another site's frame.
- A page can change its history at most 200 times in 10 seconds.
- Pages get the WebMCP interfaces (`ModelContext`, `WebMCPEvent`) only with Chrome's origin trial token. The `WebMCP` CDP domain still answers your client.

The second set includes the first, and adds:

- Code your client runs in a page carries none of its library's names. A stack read inside your `evaluate` shows no `UtilityScript` (Playwright) and no `pptr:` script URL (Puppeteer).
- With a `windows` or `mac` fingerprint, `CompressionStream("gzip")` names that system in its header, as Chrome there does.

Some things stay the browser's own whatever the fingerprint: `navigator.gpu.requestAdapter()` resolves `null`, and with a `windows` or `mac` fingerprint the CSS system colors are Linux's.

## Errors

A failed create leaves no browser behind.

| Code | Status | Meaning |
| --- | --- | --- |
| `proxy_invalid` | 400 | The `server` is not a valid proxy URL, or the credentials are too long or given twice. |
| `proxy_auth_failed` | 400 | Your proxy refused the username and password. |
| `residential_proxy_unavailable` | 400 | The managed proxy is not available on this deployment. |
| `web_bot_auth_unavailable` | 400 | `web_bot_auth: true` on a deployment with no platform key. |
| `bad_request` | 400 | `solve_captchas` was combined with `web_bot_auth` or `"fingerprint": false`. |
| `unsupported_key_type` | 400 | An uploaded signing key is not Ed25519. |
| `residential_proxy_requires_payment` | 402 | The managed proxy needs an organization that has bought credits. |
| `signing_key_not_found` | 404 | No such signing key in your organization. |
| `signing_key_exists` | 409 | That key is already one of your organization's signing keys. |
| `signing_key_rotated` | 409 | The key was already rotated. Rotate its newest successor. |
| `signing_key_retired` | 409 | The key's overlap ended. Create the browser with its successor. |
| `signing_key_limit` | 409 | Your organization holds 20 signing keys. Delete a retired one first. |
| `solve_captchas_rate_limited` | 429 | Your organization created 20 browsers with `solve_captchas` in the last hour in this region. Retry after the `Retry-After` seconds. |
| `browser_init_failed` | 500 | The CAPTCHA solver could not be set up in the browser. Create it again. |
| `proxy_unreachable` | 500 | Your proxy could not be reached, or refused the connection. |
| `proxy_exit_unreachable` | 500 | The managed proxy's exit answers no request, reaches neither DNS over HTTPS resolver, or was not confirmed within 10 seconds. Create the browser again. Browsers from one saved profile share its exit until the provider replaces it: create one again later, or without `profile_id`. |
| `proxy_exit_country_mismatch` | 500 | The managed proxy found no exit in the requested `country` after three exits. Create the browser again, or ask for another country. |
| `proxy_exit_unverified` | 503 | The lookups could not place the managed proxy's exit, asked twice. Retry after the `Retry-After` seconds. |
| `residential_targeting_unsupported` | 400 | Targeting is off for your organization, or no residential provider of the deployment serves the combination. The message says which. |
| `proxy_exit_asn_mismatch` | 500 | The managed proxy found no exit in the network of the `asn` you asked for after three exits. Create the browser again. |
| `proxy_exit_outside_target` | 500 | With `strict_target`, no exit inside the `state` or `city` was found after three exits. Create the browser again, or leave `strict_target` off. |
