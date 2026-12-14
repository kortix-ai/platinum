---
title: Browserbase and Steel SDK compatibility
sidebarTitle: From Browserbase / Steel
description: Run the Browserbase or Steel SDK against Platinum browsers by changing the base URL and the API key.
---

The Browserbase and Steel compatibility layers let each vendor's official SDK create, read, list and release Platinum [browsers](../browsers.md). Change the SDK's base URL and API key. The rest of your code, Playwright included, stays the same.

A session is a Platinum browser with the same id (`brw_…`). A Browserbase context or a Steel profile is a Platinum browser profile (`bpf_…`). Both layers take an organization's own Platinum [API key](../api-keys.md); an operator credential is refused with `403`. Every call is checked as the native `/v1/browsers` call it becomes: key scopes, spend limits, quotas and the audit log apply. A key without `browsers:write` reads sessions without their connect and live view URLs, since minting one is a write.

If every call returns `404 not_found`, the layer is not enabled on this deployment. Ask your operator to turn on `flags.compat_browserbase_enabled` or `flags.compat_steel_enabled`. Browsers must also be enabled for your organization.

## Switch from Browserbase

Set the base URL and key:

```ts
import Browserbase from '@browserbasehq/sdk';
import { chromium } from 'playwright';

const bb = new Browserbase({
  apiKey: process.env.PT_TOKEN,                              // pt_live_...
  baseURL: 'https://api.platinum.dev/compat/browserbase',    // the one changed line
});
const session = await bb.sessions.create({ keepAlive: true, api_timeout: 600 });
const browser = await chromium.connectOverCDP(session.connectUrl);
const page = browser.contexts()[0].pages()[0] ?? await browser.contexts()[0].newPage();
await page.goto('https://example.com');
const live = await bb.sessions.debug(session.id);             // live.debuggerFullscreenUrl
await browser.close();
await bb.sessions.update(session.id, { status: 'REQUEST_RELEASE' });
```
```python
import os
from browserbase import Browserbase
from playwright.sync_api import sync_playwright

bb = Browserbase(
    api_key=os.environ["PT_TOKEN"],                            # pt_live_...
    base_url="https://api.platinum.dev/compat/browserbase",   # the one changed line
)
session = bb.sessions.create(keep_alive=True, api_timeout=600)
with sync_playwright() as p:
    browser = p.chromium.connect_over_cdp(session.connect_url)
    page = browser.contexts[0].pages[0]
    page.goto("https://example.com")
    browser.close()
bb.sessions.update(session.id, status="REQUEST_RELEASE")
```

Or set `BROWSERBASE_BASE_URL` and `BROWSERBASE_API_KEY` in the environment, and change no code.

## Switch from Steel

```ts
import Steel from 'steel-sdk';
import { chromium } from 'playwright';

const client = new Steel({
  steelAPIKey: process.env.PT_TOKEN,                        // pt_live_...
  baseURL: 'https://api.platinum.dev/compat/steel',         // the one changed line
});
const session = await client.sessions.create({ timeout: 600_000 });
const browser = await chromium.connectOverCDP(session.websocketUrl);
const page = browser.contexts()[0].pages()[0] ?? await browser.contexts()[0].newPage();
await page.goto('https://example.com');
console.log(session.debugUrl);                              // a live view that takes input
await browser.close();
await client.sessions.release(session.id);
```
```python
import os
from steel import Steel
from playwright.sync_api import sync_playwright

client = Steel(
    steel_api_key=os.environ["PT_TOKEN"],                  # pt_live_...
    base_url="https://api.platinum.dev/compat/steel",      # the one changed line
)
session = client.sessions.create(api_timeout=600_000)
with sync_playwright() as p:
    browser = p.chromium.connect_over_cdp(session.websocket_url)
    page = browser.contexts[0].pages[0]
    page.goto("https://example.com")
    browser.close()
client.sessions.release(session.id)
```

Or set `STEEL_BASE_URL` and `STEEL_API_KEY`.

## Know how a session ends

A session ends when you release it or when its timeout passes. Its browser is then deleted.

- The timeout defaults to the vendor's (5 minutes for both) and rounds up to whole minutes. It becomes the browser's `max_duration_minutes`, with `on_expire: "delete"`.
- Closing the CDP connection does not end a session. Release it, or it runs until the timeout.
- A released session still reads with `GET /v1/sessions/{id}`, but list calls show only sessions that have not ended.

## Keep logins in a context or profile

A Browserbase context and a Steel profile are a Platinum browser [profile](../browsers.md): cookies and local storage.

- Browserbase: create a context, then pass `browserSettings.context: { id, persist: true }`.
- Steel: pass `persistProfile: true` (a new profile is made) or `profileId`.

A session from a saved context or profile presents the machine the profile was first saved from (see [Keep a profile on one machine](../browsers-profiles.md#keep-a-profile-on-one-machine)). `browserSettings.os` or `fingerprint.operatingSystems` sets the platform for that session only.

Where the deployment saves a profile at every stop, the profile is saved when the session ends, by release or by timeout. Otherwise it is saved when you release the session. A Browserbase session with `persist: true` then needs `keepAlive: true`, and the create says so if it is missing. A save that fails still releases the session, and the release returns an error that names the profile.

## Browserbase reference

| Browserbase | Platinum |
|---|---|
| `POST /v1/sessions` | `POST /v1/browsers` |
| `GET /v1/sessions/{id}` | `GET /v1/browsers/{id}`, with a fresh `connectUrl` while it runs |
| `GET /v1/sessions` (`status`, `q`) | `GET /v1/browsers`, newest 1,000 (400 for an organization in several regions). `q` takes `user_metadata['a']['b']:'value'` |
| `POST /v1/sessions/{id}` `REQUEST_RELEASE` | `DELETE /v1/browsers/{id}`, after the context save |
| `GET /v1/sessions/{id}/debug` | Live links: `debuggerFullscreenUrl` and `debuggerUrl` take input. `wsUrl` is a CDP URL. `pages` lists the open tabs |
| `POST /v1/contexts`, `GET`, `PUT`, `DELETE /v1/contexts/{id}` | Browser profiles |
| `connectUrl` | The browser's CDP URL |
| `projectId` | Accepted and ignored: the project is your organization |
| `timeout` (`api_timeout` in the SDKs) | `max_duration_minutes`, rounded up |
| `keepAlive` | Echoed. Every Platinum session survives a disconnect |
| `region` | `us-east-1` and `us-west-2` → `us-east`; `eu-central-1` → `eu-west` |
| `proxies: true`, `[{ type: "browserbase", geolocation: { country } }]` | The managed proxy, in that country |
| `proxies: [{ type: "external", server, username, password }]` | A custom proxy |
| `userMetadata` | Metadata. Nested values come back as sent |
| `browserSettings.os`, `fingerprint.operatingSystems`, `fingerprint.locales` | The fingerprint's platform and locale |
| `browserSettings.verified` | `web_bot_auth: true` |
| `browserSettings.viewport`, `solveCaptchas`, `recordSession` | Sent to the native create. A deployment that does not serve one answers `400` naming it |

## Steel reference

| Steel | Platinum |
|---|---|
| `POST /v1/sessions` | `POST /v1/browsers` |
| `GET /v1/sessions/{id}` | `GET /v1/browsers/{id}`, with fresh URLs while it runs |
| `GET /v1/sessions` (`limit`, `cursorId`, `status`, `metadata[k]`) | `GET /v1/browsers`, paged through the newest 2,000 (400 for an organization in several regions). List rows carry no URLs |
| `POST /v1/sessions/{id}/release` | `DELETE /v1/browsers/{id}`, after the profile save |
| `POST /v1/sessions/release` | Releases every session made through Steel, each one a write against your rate limit. Other browsers are left alone |
| `websocketUrl` | The browser's CDP URL |
| `debugUrl`, `sessionViewerUrl` | Live links: `debugUrl` takes input unless `debugConfig.interactive` is `false`. `sessionViewerUrl` is view-only |
| `timeout` (and the older `sessionTimeout`) | `max_duration_minutes`, rounded up |
| `useProxy: true`, `{ geolocation: { country } }` | The managed proxy, in that country |
| `proxyUrl`, `useProxy: { server }` | A custom proxy |
| `headless: false` | A headful browser. Omitted or `true`: headless |
| `metadata` | Metadata. Numbers and booleans become strings, as in Steel |
| `region` | `us-east`, `us-central`, `us-west`, `iad`, `ord`, `lax` → `us-east`; `eu-west`, `eu-central` → `eu-west` |
| `stealthConfig.skipFingerprintInjection` | `fingerprint: false` |
| `dimensions`, `solveCaptcha`, `recording` | Sent to the native create. A deployment that does not serve one answers `400` naming it |

## Unsupported fields and calls

A field Platinum cannot serve answers `400` with code `unsupported_parameter`. The message names the field and says why. Platinum never ignores a field without saying so. A field set to its "off" value, such as `blockAds: false`, is accepted.

| Vendor | Answers `400 unsupported_parameter` |
|---|---|
| Browserbase | `extensionId`, `labels`, `proxySettings.caCertificates`, more than one proxy, `domainPattern`, `proxyId`, proxy `city` and `state`, `region: ap-southeast-1`, `allowedDomains`, CAPTCHA selectors, `ignoreCertificateErrors`, `riskPolicyId`, sizes other than `regular`, `blockAds`, `logSession`, `os: mobile` and `tablet`, non-Chrome or non-desktop fingerprints, `fingerprint.screen`, `fingerprint.httpVersion` |
| Steel | `blockAds: true`, `caCertificates`, `concurrency` above 1, `credentials`, `deviceConfig.device: mobile`, `experimentalFeatures`, `extensionIds`, `fullscreen`, `inactivityTimeout`, `isSelenium`, `optimizeBandwidth`, `sessionContext`, `sessionId`, `userAgent`, fixed-IP proxies, proxy `city` and `state`, `humanizeInteractions`, regions in Asia and South America |

Listing ended sessions (`status=COMPLETED`, `TIMED_OUT`, `released`) answers `400`. Any other endpoint of either API answers `501 not_implemented`, with `x-should-retry: false`, so the SDK raises it at once.

A list call that reads more than one native page, and a read that mints a connect or live view URL, each count against your organization's write rate limit. A release whose profile save failed answers its error with `x-should-retry: false`, so the SDK reports it instead of retrying a release that already happened.

Errors keep each vendor's shape. Browserbase errors carry `statusCode`, `error`, `message` and `code`. Steel errors carry `message`, `code`, `param` and `retryable`.
