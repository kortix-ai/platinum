---
icon: Plugs
title: Extensions
description: Upload Chrome extensions to your organization's store and load them into browsers at create.
---

Upload a Chrome extension once to your organization's store, then load it into any browser at create. Password managers, wallets, ad blockers and your own content scripts all work this way.

| An extension is | Limits |
| --- | --- |
| A CRX (v2 or v3) or a zip of the extension's folder, `manifest_version: 3` | 10 MiB uploaded, 40 MiB and 3000 files unpacked |
| Stored once per organization, usable in every region | 50 per organization, 5 per browser |

## Upload an extension

Upload the CRX or the zip as the request body.

```ts
import { readFile } from "node:fs/promises";

const ext = await client.browsers.extensions.upload(await readFile("my-extension.zip"), { name: "wallet" });
console.log(ext.id, ext.chrome_id, ext.restricted_blockers);
```
```python
with open("my-extension.crx", "rb") as f:
    ext = client.browsers.extensions.upload(f.read(), name="wallet")
print(ext["id"], ext["chrome_id"], ext["restricted_blockers"])
```
```bash
# POST /v1/browsers/extensions with the CRX or zip as the body (see the curl tab).
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/extensions?name=wallet" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/zip" --data-binary @my-extension.zip
```

Send the archive as the raw body, or as `multipart/form-data` with a `file` part. A zip that holds the folder itself, rather than its contents, works too. What the upload checks:

- **Manifest V3 only.** Chrome no longer runs Manifest V2 extensions. The upload fails with `extension_invalid` when the manifest is missing or invalid, is not `manifest_version: 3`, or names a background or content script file that is not in the archive.
- **Dangerous permissions** fail with `extension_permission_refused` unless you allow each by name in `allow_permissions` (`?allow_permissions=debugger,proxy`):
  - `debugger` drives any tab over DevTools, cookies and requests included.
  - `nativeMessaging` talks to programs outside the browser.
  - `proxy` sends the browser's traffic around its proxy.
  - `privacy` can turn WebRTC's address handling back on, which shows the real address around a proxy.
- **The extension ID.** A CRX's public key goes into the manifest, so an extension from the Chrome Web Store keeps its store ID. Without a key, the ID is fixed per stored extension, the same in every browser. `chrome_id` says which, for `chrome-extension://<chrome_id>/` pages. A store CRX's `update_url` is taken off: the extension is loaded as uploaded and never updates itself.
- **A localized name** (`__MSG_name__`) is read from the default locale's `messages.json` when that file is at most 1 MiB. A larger one leaves the name as written. Pass `name` to set your own.
- **One upload at a time** per organization. Another one meanwhile fails with `429 extension_upload_busy` and a `Retry-After`. The whole body must arrive within 120 seconds.

`restricted_blockers` lists why a [restricted or sealed browser](#restricted-cdp-and-sealed-profiles) would refuse the extension. An empty list means every browser takes it.

## Load extensions into a browser

Load extensions by passing their ids to `create`. They are loaded before `create` returns, and reads list them.

A browser runs only the extensions its create attaches. Every other install is blocked, from the Web Store, a profile or the system.

1. In **Browsers**, click **New browser**.
2. Under **Extensions**, check up to 5.
3. Click **Create**.

```ts
const browser = await client.browsers.create({ extensions: [ext.id] });
console.log(browser.extensions); // [{ id: 'bex_…', name: 'wallet', version: '1.2.0', chrome_id: '…' }]
```
```python
browser = client.browsers.create(extensions=[ext["id"]])
```
```bash
pt api POST /v1/browsers -d '{"extensions": ["bex_01..."]}'
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"extensions": ["bex_01..."]}'
```

The create puts the files in, restarts Chromium once (about a second), and checks that Chromium loaded each extension. If Chromium rejects one, the create fails with `browser_extension_load_failed`, with Chromium's reason where it gave one, and leaves nothing behind. A browser without extensions does none of this.

In a browser with extensions, every other install stays shut: an extension whose update URL is the Chrome Web Store's is blocked, no site may serve an extension file, and only extensions (no apps or themes) load. This holds in headful browsers too, where a person in the live view could otherwise install one.

## List and delete extensions

List your organization's extensions, newest first, or delete one.

```ts
const { rows } = await client.browsers.extensions.list();
await client.browsers.extensions.delete(ext.id); // { id: 'bex_…', deleted: true }
```
```python
rows = client.browsers.extensions.list()["rows"]
client.browsers.extensions.delete(ext["id"])  # {'id': 'bex_01…', 'deleted': True}
```
```bash
pt api /v1/browsers/extensions
pt api DELETE /v1/browsers/extensions/bex_01...
```
```curl
curl "$PT_API_URL/v1/browsers/extensions" -H "Authorization: Bearer $PT_TOKEN"
curl -X DELETE "$PT_API_URL/v1/browsers/extensions/$EXTENSION_ID" -H "Authorization: Bearer $PT_TOKEN"
```

A browser created with an extension keeps its copy after you delete it.

## Restricted CDP and sealed profiles

An extension's code runs on its own, with the powers its permissions give it, and can talk to any site. Two kinds of browser promise more than that allows:

- A browser with [restricted CDP](browsers.md#restricted-cdp) promises that its cookies cannot be exported through CDP.
- A [sealed profile](browsers-profiles.md#seal-a-profile) promises that its state never leaves Platinum through an API key. Its browsers run with restricted CDP, so no CDP client reads its cookies, and an extension is held to the same rule.

So such a browser takes an extension only if every permission it asks for, optional ones included, is on this list, and every content script it declares runs in the page's own world (`"world": "MAIN"`):

`activeTab`, `alarms`, `contextMenus`, `fontSettings`, `i18n`, `idle`, `notifications`, `offscreen`, `power`, `search`, `sidePanel`, `storage`, `system.cpu`, `system.display`, `system.memory`, `tabGroups`, `tabs`, `tts`, `unlimitedStorage`, `webNavigation`.

None of these reads a cookie, a header, a request, stored site data, history or a file, changes where traffic goes, or puts the extension's code into a page. Anything else fails with `extension_not_allowed` before anything is made, naming the extension and each reason. A few of the refused ones, and why:

| The extension has | Why it is refused |
| --- | --- |
| `cookies` | Reads every cookie, httpOnly ones included. |
| `declarativeNetRequest` and its variants | Its rules can match `Set-Cookie` values, and the headers a rule adds show them a character at a time. |
| `webRequest` and its variants | Reads `Cookie` and `Set-Cookie` headers. |
| `debugger`, `proxy`, `privacy`, `nativeMessaging` | Drive tabs over DevTools, send traffic around the browser's proxy, or leave the browser. Allowing them at upload does not change this. |
| `downloads` | Can fetch `file://` URLs, the browser's profile on disk included. |
| `<all_urls>` or a `file://` pattern, in host permissions or content script matches | Reaches `file://` URLs. Use `*://*/*` for every web site. |
| A content script without `"world": "MAIN"` | Runs in an isolated world of the page that holds the extension's powers (its storage, its APIs), inside the page a restricted client drives. |
| `scripting`, `userScripts`, `declarativeContent` | Inject the extension's code into pages, in an isolated world of its own. |

A permission Chrome adds later is refused until Platinum lists it. Each extension's `restricted_blockers` lists its reasons from today's rules.

### What the refusal guarantees

A restricted browser keeps its CDP clients away from what an extension holds because the extension has nothing of its own inside a page. Its content scripts run in the page's own world, which the client drives anyway, and there they get no extension API.

That refusal is the guarantee. A client could otherwise reach an isolated world through CDP: Chromium numbers a new renderer's contexts from 1 again, so a context id named while a cross-site navigation commits can land in the next site's extension world, whatever a filter in front of Chromium decides before the commit.

No tab or frame may open an extension's own pages, so a client's script cannot run there, and a client cannot command the extension's service worker. The service worker and the MAIN-world content scripts still run.

The CDP filter also keeps extension worlds out of a client's reach, as defence in depth. A client is never told of one, cannot name a context it was not told of on its session or one that has ended, and cannot call a function on an object of a context it was not handed one of. With `console_events`, it never gets their console calls or uncaught errors either.

What a restricted browser does not close:

- **A headful browser without restricted CDP** keeps the extension's own pages (its popup, its options page) reachable from the display, so a person in the live view can open them. Its CDP client can reach as much anyway.
- **`externally_connectable`.** An extension that declares it for a site lets that site's pages, and so a restricted client's page script, message the extension and read what it answers. That is the extension's choice of who may talk to it.

## What sites can see

With no extension attached, a browser is unchanged. An attached extension shows only what the extension itself does:

- A content script runs in its own world. A page does not see its variables, and `window.chrome.runtime` stays absent unless the extension declares `externally_connectable` for that site. With it, the site can tell an extension is there.
- A content script with `"world": "MAIN"` (the only kind a restricted or sealed browser takes) runs in the page's own world. The page sees what it defines and can change what it uses.
- What a content script changes in the page (an attribute, an injected element, a modified style) is visible to the page.
- Files listed in `web_accessible_resources` can be fetched by a page that knows the extension's ID. That is how sites detect extensions. Upload the CRX so the extension keeps its store key, and shows as the common store extension rather than an ID only Platinum browsers have.

## Errors

| Code | Status | Meaning |
| --- | --- | --- |
| `bad_request` | 400 | The body is empty, `name` is not 1 to 64 characters, `allow_permissions` names a permission that is not dangerous, or a create names an extension twice or more than 5. |
| `extension_invalid` | 400 | The upload is not a valid CRX or zip, is not `manifest_version: 3`, or names a file it does not hold. The message says what is wrong. |
| `extension_permission_refused` | 400 | The extension asks for a dangerous permission that `allow_permissions` does not name. |
| `extension_not_allowed` | 400 | A browser with restricted CDP or a sealed profile refuses an extension. The message names it and each reason. |
| `extension_not_found` | 404 | No such extension in your organization. A create with one fails before any browser is made. |
| `request_timeout` | 408 | The upload's body did not arrive within 120 seconds. |
| `extension_limit` | 409 | Your organization holds 50 extensions. Delete one first. |
| `payload_too_large` | 413 | The upload is over 10 MiB. |
| `extension_upload_busy` | 429 | Another extension upload of your organization is in progress. Retry after `Retry-After`. |
| `browser_extension_load_failed` | 500 | The extensions could not be put into the browser, or Chromium did not load one (the message gives its reason). No browser is left behind. |
