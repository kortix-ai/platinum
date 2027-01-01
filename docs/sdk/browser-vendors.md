---
title: Kernel, Browser Use, Hyperbrowser and Anchor SDK compatibility
sidebarTitle: From other browser SDKs
description: Run the Kernel, Browser Use, Hyperbrowser or Anchor SDK against Platinum browsers by changing the base URL and the API key.
---

These compatibility layers let each vendor's official SDK create, read, list and end Platinum [browsers](../browsers.md). Change the SDK's base URL and API key. The rest of your code, Playwright included, stays the same. For Browserbase and Steel, see [From Browserbase / Steel](browserbase-steel.md).

A session is a Platinum browser with the same id (`brw_…`). A vendor profile is a Platinum browser profile (`bpf_…`). Browser Use shows each id as a UUID, since its Python SDK takes nothing else: the same ULID written as a UUID, and either form is accepted. Every layer takes an organization's own Platinum [API key](../api-keys.md); an operator credential is refused with `403`. Every call is checked as the native `/v1/browsers` call it becomes: key scopes, spend limits, quotas and the audit log apply. A key without `browsers:write` reads sessions without their connect and live view URLs, since minting one is a write.

If every call returns `404 not_found`, the layer is not enabled on this deployment. Ask your operator to turn on `flags.compat_kernel_enabled`, `flags.compat_browser_use_enabled`, `flags.compat_hyperbrowser_enabled` or `flags.compat_anchor_enabled`. Browsers must also be enabled for your organization.

| SDK | Base URL | Key header |
|---|---|---|
| Kernel (`@onkernel/sdk`, `kernel`) | `https://api.platinum.dev/compat/kernel` | `Authorization: Bearer` |
| Browser Use (`browser-use-sdk`) | `https://api.platinum.dev/compat/browser-use/api/v4` (or `/api/v3`, `/api/v2`) | `X-Browser-Use-API-Key` |
| Hyperbrowser (`@hyperbrowser/sdk`, `hyperbrowser`) | `https://api.platinum.dev/compat/hyperbrowser` | `x-api-key` |
| Anchor (`anchorbrowser`) | `https://api.platinum.dev/compat/anchor` | `anchor-api-key` |

## Switch from Kernel

```ts
import Kernel from '@onkernel/sdk';
import { chromium } from 'playwright';

const kernel = new Kernel({
  apiKey: process.env.PT_TOKEN,                         // pt_live_...
  baseURL: 'https://api.platinum.dev/compat/kernel',    // the one changed line
});
const browser = await kernel.browsers.create({ timeout_seconds: 300, stealth: true });
const pw = await chromium.connectOverCDP(browser.cdp_ws_url);
const page = pw.contexts()[0].pages()[0] ?? await pw.contexts()[0].newPage();
await page.goto('https://example.com');
console.log(browser.browser_live_view_url);              // a live view that takes input
await pw.close();
await kernel.browsers.deleteByID(browser.session_id);
```
```python
import os
from kernel import Kernel
from playwright.sync_api import sync_playwright

kernel = Kernel(
    api_key=os.environ["PT_TOKEN"],                        # pt_live_...
    base_url="https://api.platinum.dev/compat/kernel",     # the one changed line
)
browser = kernel.browsers.create(timeout_seconds=300)
with sync_playwright() as p:
    pw = p.chromium.connect_over_cdp(browser.cdp_ws_url)
    pw.contexts[0].pages[0].goto("https://example.com")
    pw.close()
kernel.browsers.delete_by_id(browser.session_id)
```

Or set `KERNEL_BASE_URL` and `KERNEL_API_KEY`, and change no code.

## Switch from Browser Use

```ts
import { BrowserUse } from 'browser-use-sdk/v4';
import { chromium } from 'playwright';

const client = new BrowserUse({
  apiKey: process.env.PT_TOKEN,                                     // pt_live_...
  baseUrl: 'https://api.platinum.dev/compat/browser-use/api/v4',   // the one changed line
});
const session = await client.browsers.create({ timeout: 30 });
const pw = await chromium.connectOverCDP(session.cdpUrl!);
await pw.contexts()[0].pages()[0].goto('https://example.com');
console.log(session.liveUrl);
await pw.close();
await client.browsers.stop(session.id);
```
```python
import os
from browser_use_sdk.v4 import BrowserUse

client = BrowserUse(
    api_key=os.environ["PT_TOKEN"],                                    # pt_live_...
    base_url="https://api.platinum.dev/compat/browser-use/api/v4",    # the one changed line
)
session = client.browsers.create(timeout=30)
# connect Playwright to session.cdp_url
client.browsers.stop(session.id)
```

Browser Use's own defaults apply: a create with no `proxyCountryCode` uses the managed residential proxy in the US, and one with no `solveCaptchas` solves CAPTCHAs where the deployment does. Send `proxyCountryCode: null` for a browser without a proxy.

## Switch from Hyperbrowser

```ts
import { Hyperbrowser } from '@hyperbrowser/sdk';
import { chromium } from 'playwright';

const client = new Hyperbrowser({
  apiKey: process.env.PT_TOKEN,                              // pt_live_...
  baseUrl: 'https://api.platinum.dev/compat/hyperbrowser',  // the one changed line
});
const session = await client.sessions.create({ useProxy: true, proxyCountry: 'US' });
const pw = await chromium.connectOverCDP(session.wsEndpoint);
await pw.contexts()[0].pages()[0].goto('https://example.com');
console.log(session.liveUrl);
await pw.close();
await client.sessions.stop(session.id);
```
```python
import os
from hyperbrowser import Hyperbrowser

client = Hyperbrowser(
    api_key=os.environ["PT_TOKEN"],                             # pt_live_...
    base_url="https://api.platinum.dev/compat/hyperbrowser",   # the one changed line
)
session = client.sessions.create(params={"use_proxy": True, "proxy_country": "US"})
# connect Playwright to session.ws_endpoint
client.sessions.stop(session.id)
```

Or set `HYPERBROWSER_BASE_URL` and `HYPERBROWSER_API_KEY`.

## Switch from Anchor

```ts
import { createAnchorbrowserClient, Sessions } from 'anchorbrowser';
import { chromium } from 'playwright';

const client = createAnchorbrowserClient({
  baseUrl: 'https://api.platinum.dev/compat/anchor',   // the one changed line
  auth: () => process.env.PT_TOKEN,                     // pt_live_...
});
const { data } = await Sessions.createSession({ client, body: { session: { timeout: { max_duration: 30 } } } });
const pw = await chromium.connectOverCDP(data.cdp_url);
await pw.contexts()[0].pages()[0].goto('https://example.com');
await pw.close();
await Sessions.deleteSession({ client, path: { session_id: data.id } });
```
```python
import os
from anchorbrowser import Anchorbrowser

client = Anchorbrowser(
    api_key=os.environ["PT_TOKEN"],                        # pt_live_...
    base_url="https://api.platinum.dev/compat/anchor",     # the one changed line
)
session = client.sessions.create_session(session={"timeout": {"max_duration": 30}})
# connect Playwright to session.data.cdp_url
client.sessions.delete_session(session.data.id)
```

Connect with the `cdp_url` a create or `GET /v1/sessions/{id}` returns. The SDK's `connectBrowser` and `createBrowser` helpers build Anchor's own `connect.` host from the base URL, which Platinum does not serve.

## Know how a session ends

A session ends when you end it through the SDK (`deleteByID`, `stop`, `deleteSession`), when it has been idle for its inactivity timeout, or when its time limit passes. Its browser is then deleted, and billing for it stops: a running session bills as a running browser until it ends, and an ended one bills nothing, neither compute nor storage.

- Kernel `timeout_seconds` (default 60 seconds) and Anchor `session.timeout.idle_timeout` (default 5 minutes, `-1` for none) end the session once it has been idle that long, as in Kernel and Anchor. Activity is what those vendors count: an open CDP or live view connection, a new connection, an HTTP request, and every message a client sends. A client that holds its CDP connection open while it waits keeps the session. The timeout rounds up to whole minutes, and the session ends one to two minutes after it. A session with an open connection on any control-plane process is never ended. If a control-plane process stops reporting its open connections (its database writes fail, or it is stuck), no Kernel or Anchor session in the region is ended until it reports again or has been gone for 5 minutes. A process that has not been able to report for 2 minutes closes its Kernel and Anchor CDP and live view connections with close code `1013` (try again later), and answers a new one with `503` (`control_plane_fenced`, `Retry-After: 1`); a process that has just started answers `503` to a new Kernel or Anchor connection until it has reported once. Reconnect on either: the new connection lands on a process that can report it. Only connections to sessions the process knows are Kernel or Anchor sessions are closed or refused. Any other connection keeps working: a native Platinum browser's, a sandbox's own port 3000, and one the process could not look up because it opened while the database was unreachable from that process. A session reached only through such an unlooked-up connection is still never ended while the process reports it. After the database has been unreachable, or when another control-plane process takes over this work, no session is ended until things have been healthy for that session's timeout plus two minutes, since activity during the outage was not recorded. A profile the session saves into is saved first, while the browser still runs.
- A session a person holds through a handoff is not ended. A client that connects while the session is being ended stops the end, unless the delete is already under way: the browser stays as it was. A resume of a paused session that is being ended answers `409 sandbox_deleting`.
- If the end is delayed (the control plane cannot run it), the browser pauses 5 minutes after the timeout instead of running on. A paused session is ended on the next pass, except one whose profile Platinum saves at release (a deployment that does not save profiles at every stop): a paused browser's profile cannot be read, so that session stays paused, its state kept and billed as stored, until a client connects (its idle clock then runs again) or you delete it. A Kernel or Anchor session paused through the native API is treated the same way.
- Kernel sessions have no time limit besides their inactivity timeout, as in Kernel.
- Browser Use `timeout` (default 60 minutes), Hyperbrowser `timeoutMinutes` (default 30 minutes: Platinum has no team setting) and Anchor `session.timeout.max_duration` (default 20 minutes, `-1` for none) become the browser's `max_duration_minutes`, with `on_expire: "delete"`.
- Closing the CDP connection does not end a session, unlike Hyperbrowser's default.
- An ended session still reads by id, but list calls show only sessions that have not ended.

## Keep logins in a profile

A vendor profile is a Platinum browser [profile](../browsers.md): cookies and local storage.

- Kernel: `profiles.create({ name })`, then `profile: { name, save_changes: true }` (or `id`). `browsers.saveProfile(id, { name })` saves a running browser into a profile, made when missing.
- Browser Use: `profiles.create()`, then `profileId`. The profile is saved back when the session stops, as in Browser Use.
- Hyperbrowser: `profiles.create()`, then `profile: { id, persistChanges: true }`.
- Anchor: `browser.profile: { name, persist: true }` makes the profile if it is missing. `POST /v1/profiles` with `source: "session"` saves a running session into a new profile now, and again when you end that session.

Where the deployment saves a profile at every stop, the profile is saved when the session ends, by your call or by its time limit. Otherwise it is saved when you end the session through the SDK. A save that fails still ends the session, and the call returns an error naming the profile, with `x-should-retry: false`. A profile create retried with the same `Idempotency-Key` (Stainless SDKs send one) returns the first one's profile.

## Kernel reference

| Kernel | Platinum |
|---|---|
| `POST /browsers` | `POST /v1/browsers`. `cdp_ws_url` lives 24 hours; `retrieve` mints a fresh one |
| `GET /browsers/{id_or_name}` | `GET /v1/browsers/{id}`, by id or by the name it was created with. `include_deleted` reads a deleted one |
| `GET /browsers` (`status=active`, `tags[k]`, `query`, `region`, `limit`, `offset`) | `GET /v1/browsers`, paged through the newest 2,000. Rows carry no URLs |
| `DELETE /browsers/{id_or_name}` | `DELETE /v1/browsers/{id}`, after the profile save |
| `POST /browsers/{id}/live_view` (`scope`, `ttl_seconds`) | A live link: `read` is view-only, `control` takes input. At most 24 hours |
| `POST /browsers/{id}/profiles` (`id` or `name`) | `POST /v1/browsers/{id}/save-profile` |
| `POST`, `GET`, `DELETE /profiles`, `GET /profiles` (`name`, `query`) | Browser profiles |
| `timeout_seconds` | Ends the session after that long idle, rounded up to minutes (profile saved first) |
| `headless: false` | A headful browser. Omitted or `true`: headless |
| `name`, `tags` | The browser's name (unique among active ones) and metadata |
| `region` | `us-east`, `us-west` → `us-east`; `eu-west` → `eu-west` |
| `stealth: true` | The managed residential proxy, and CAPTCHA solving where served. `proxy: { mode: "direct" }` drops the proxy |
| `captcha_solver.enabled`, `viewport`, `start_replay` | Sent to the native create. A deployment that does not serve one answers `400` naming it |
| `fingerprint.os`, `location.locale`, `location.timezone` | The fingerprint's platform, locale and timezone |
| `start_url` | Opened in the first page once the browser runs, best effort |
| `memory: "2GiB"`, `platform.os: "linux"` | What every Platinum browser is |

## Browser Use reference

| Browser Use | Platinum |
|---|---|
| `POST /browsers` | `POST /v1/browsers` |
| `GET /browsers/{id}` | `GET /v1/browsers/{id}`, with fresh `cdpUrl` and `liveUrl` while it runs |
| `GET /browsers` (`pageSize`, `pageNumber`, `filterBy=active`, `metadata`) | `GET /v1/browsers`, through the newest 2,000. `metadata` takes `key=value` and `key` |
| `PATCH /browsers/{id}` `{action: "stop"}` | `DELETE /v1/browsers/{id}`, after the profile save |
| `POST`, `GET`, `PATCH`, `DELETE /profiles`, `GET /profiles` (`query`) | Browser profiles. `name` and `userId` are kept on the profile |
| `timeout` | `max_duration_minutes` |
| `proxyCountryCode` | The managed proxy in that country. Omitted: `us`. `null`: none |
| `customProxy` | A custom proxy |
| `browserScreenWidth` and `browserScreenHeight`, `solveCaptchas`, `enableRecording` | Sent to the native create |
| `profileId` | The profile, saved back at the stop |
| `metadata` | Metadata, at most 10 pairs |

## Hyperbrowser reference

| Hyperbrowser | Platinum |
|---|---|
| `POST /api/session` | `POST /v1/browsers` |
| `GET /api/session/{id}` (`liveViewTtlSeconds`) | `GET /v1/browsers/{id}`, with fresh `wsEndpoint` and `liveUrl` while it runs |
| `GET /api/sessions` (`status`, `page`, `limit`) | `GET /v1/browsers`, through the newest 2,000 |
| `PUT /api/session/{id}/stop` | `DELETE /v1/browsers/{id}`, after the profile save |
| `POST /api/profile`, `GET`, `DELETE /api/profile/{id}`, `GET /api/profiles` (`name`) | Browser profiles. The name is kept on the profile |
| `timeoutMinutes` | `max_duration_minutes` |
| `useProxy`, `proxyCountry` | The managed proxy in that country |
| `proxyServer`, `proxyServerUsername`, `proxyServerPassword` | A custom proxy |
| `operatingSystems`, `locales` | The fingerprint's platform and locale (the first of each) |
| `screen`, `solveCaptchas`, `enableVideoWebRecording` | Sent to the native create |
| `region` | `us`, `us-east`, `us-central`, `us-west` → `us-east`; `europe-west` → `eu-west` |
| `viewOnlyLiveView` | `liveUrl` is view-only |
| `webBotAuth: true` | `web_bot_auth: true` |
| `profile.id`, `profile.persistChanges` | The profile, saved back at the stop |
| `useStealth`, `device: ["desktop"]`, `platform: ["chrome"]` | What every Platinum browser is |

## Anchor reference

| Anchor | Platinum |
|---|---|
| `POST /v1/sessions` | `POST /v1/browsers`. Returns `id`, `cdp_url` and `live_view_url` |
| `GET /v1/sessions/{id}` | `GET /v1/browsers/{id}`, with `cdp_url` and `live_view_url` while it runs |
| `GET /v1/sessions` (`page`, `limit`, `sort_order`, `status`, `tags`, `search`, `created_from`, `created_to`, `proxy`, `profile_name`) | `GET /v1/browsers`, through the newest 2,000 |
| `GET /v1/sessions/all/status` | The same, as a status list |
| `DELETE /v1/sessions/{id}` | `DELETE /v1/browsers/{id}`, after the profile saves |
| `DELETE /v1/sessions/all` | Ends every session made through Anchor, each one a write against your rate limit. Other browsers are left alone |
| `GET /v1/sessions/{id}/pages` | The open tabs; each `frontend_url` is the live link |
| `POST /v1/profiles`, `GET`, `DELETE /v1/profiles/{name}`, `GET /v1/profiles` | Browser profiles, by name |
| `session.timeout.max_duration`, `idle_timeout` | `max_duration_minutes`; the session ends after `idle_timeout` idle minutes (profile saved first) |
| `session.proxy` (`anchor_proxy` with `country_code`, or `custom`) | The managed proxy in that country, or a custom proxy |
| `session.tags`, `session.initial_url` | Kept on the browser; opened in the first page, best effort |
| `session.live_view.read_only` | `live_view_url` is view-only |
| `session.recording.active`, `browser.captcha_solver.active`, `browser.viewport` | Sent to the native create. Recording is Anchor's default, so it is asked for only where served |
| `browser.headless.active: false` | A headful browser. Omitted: headless |
| `browser.profile.name`, `persist` | The profile by name, saved back at the end |
| `browser.web_bot_auth.active` | `web_bot_auth: true` |
| `browser.extra_stealth`, `keep_http_cache: true` | What every Platinum browser does |

## Unsupported fields and calls

A field Platinum cannot serve answers with the vendor's own error naming it, with code `unsupported_parameter`; a field no version of the vendor's API has is refused the same way. Platinum never ignores a field without saying so. A field set to its "off" value, such as `adblock: false`, is accepted.

| Vendor | Error | Refused fields |
|---|---|---|
| Kernel | `400`, `unsupported_fields: [field]` | `gpu`, `kiosk_mode`, `extensions`, `chrome_policy`, `bandwidth`, `network`, `invocation_id`, `standby_idle_timeout_seconds`, `vaults`, `video_memory`, `memory` other than `2GiB`, `platform.os: macos`, `proxy.id`, `proxy.name`, `proxy_id`, `telemetry`, `viewport.refresh_rate`, `persistence`, `region: ap-southeast` |
| Browser Use | `422`, `detail: [{loc: [field]}]` | `allowResizing: true`, `pdfRendererEnabled: false`, `extensionIds`, `networkPolicyId`, `customProxy.ignoreCertErrors`, `caBundle`, `caBundleUrl` |
| Hyperbrowser | `400`, `code: UNSUPPORTED_PARAMETER`, `param` | `adblock`, `trackers`, `annoyances`, `useUltraStealth`, `enableWebMcp`, `enableWebRecording` (rrweb), `enableLogCapture`, `acceptCookies`, `saveDownloads`, `allowInternetAccess: false`, `allowOut`, `denyOut`, `extensionIds`, `staticIpId`, `urlBlocklist`, `browserArgs`, `imageCaptchaParams`, `solverType`, `browserMemorySize`, `startFromSnapshot`, `credentials`, `proxyState`, `proxyCity`, `proxyRoutes`, mobile devices and operating systems, non-Chrome platforms, `webBotAuth.onlyDomains`, `profile.persistNetworkCache`, `region: asia-south`, and the window and PDF switches |
| Anchor | `400`, `error.param` | `adblock`, `popup_blocker`, `fullscreen`, `p2p_download`, `disable_web_security`, `force_popups_as_tabs`, `disable_dialogs`, `sensitive_data_mask`, `drop_unrestorable_crypto_keys`, `tracing`, `pdf_viewer: false`, `keep_http_cache: false`, `extensions`, `volume`, `scoped_access`, `x402`, `domain_allowlist`, `live_view.one_time_url`, proxy `region` and `city`, `integrations`, `identities` |

Anchor's own defaults that Platinum does not apply: ad and popup blocking, tracing, the 1440 x 900 viewport, and the HTTP cache being off. Hyperbrowser's rrweb recording, on by default there, is not made.

Listing ended sessions (Kernel `status=deleted`, Browser Use `filterBy=stopped`, Hyperbrowser `status=closed`, Anchor `status=completed`) answers `400`. Any other endpoint of these APIs (agent runs, tasks, scraping, computer actions, replays, extensions, proxies objects) answers `501 not_implemented`, with `x-should-retry: false`, so the SDK raises it at once.

A list call that reads more than one native page, and a read that mints a connect or live view URL, each count against your organization's write rate limit. A list that pages by number reads the newest 2,000 sessions or profiles; its answer then carries `X-Pt-List-Capped: 2000`, and a page past them answers `400`.
