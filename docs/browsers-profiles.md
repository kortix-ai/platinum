---
icon: Database
title: Saved profiles
description: Save a browser's login state under a name and start later browsers already signed in.
---

A saved profile stores a browser's cookies and `localStorage` under a name. Sign in once, save the profile, and start later browsers already signed in.

A profile uses Playwright's [`storageState`](https://playwright.dev/docs/auth) format. A file Playwright wrote uploads as is. A downloaded state works with `browser.newContext({ storageState })`.

| A profile holds | A profile does not hold |
| --- | --- |
| Cookies, including `httpOnly` and session cookies | `sessionStorage`, IndexedDB, service workers, cache, history |
| `localStorage` for up to 400 sites that have any | |

A [full profile](#save-a-whole-profile-directory) keeps Chromium's whole profile directory instead, IndexedDB and service workers included.

## Save a login to a profile

Save a login by creating an empty profile, signing in through a running browser, and saving the browser into the profile.

1. In **Browsers**, click the running browser's row.
2. Sign in through your code, or with **Take control** in the live view.
3. Click the save icon (**Save to profile**).
4. Pick a profile, or **New profile** with a name, then click **Save**.

```ts
const profile = await client.browsers.profiles.create("work");
// ... sign in through the browser's CDP URL ...
const saved = await client.browsers.saveProfile(browser.id, profile.id);
console.log(saved.cookie_count, saved.origins); // 1 [ 'https://example.com' ]
```
```python
profile = client.browsers.profiles.create("work")
# ... sign in through the browser's CDP URL ...
saved = client.browsers.save_profile(browser["id"], profile["id"])
print(saved["cookie_count"], saved["origins"])  # 1 ['https://example.com']
```
```bash
pt browser profile create work
pt browser save-profile brw_01... bpf_01...
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/profiles" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "work"}'
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/save-profile" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"profile_id": "'$PROFILE_ID'"}'
```

Saving needs a `running` browser. It replaces what the profile held. The answer shows the cookie count and the origins, never the values.

A save keeps the `localStorage` of up to 400 sites. It picks first the sites open in a tab, in a tab's history or in the browser's storage on disk, then the sites the browser has cookies for. A site whose tab closed in the few seconds before the save can be missed, so wait a few seconds after closing it.

## Start a browser from a profile

Start a signed-in browser by passing `profile_id` to `create`. The state is loaded before `create` returns, so the first page you open is signed in.

1. In **Browsers**, click **New browser**.
2. Under **Profile**, pick the profile.
3. Click **Create**.

```ts
const signedIn = await client.browsers.create({ profile_id: profile.id });
```
```python
signed_in = client.browsers.create(profile_id=profile["id"])
```
```bash
pt browser create --browser-profile bpf_01...
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"profile_id": "'$PROFILE_ID'"}'
```

The state is loaded once, at start. Later changes that sites make stay in that browser only. Save the profile again to keep them.

Every browser started from one profile presents the same [fingerprint](browsers-identity.md), so sites see the same machine each time.

### Keep a profile up to date

Pass `persist: true` with `profile_id`. Every stop the API makes saves the browser into the profile first, in the profile's format, then stops it: `pause`, `delete`, the idle timeout, and `max_duration_minutes`. The next browser started from the profile picks up where this one stopped.

```ts
const browser = await client.browsers.create({ profile_id: profile.id, persist: true });
```
```python
browser = client.browsers.create(profile_id=profile["id"], persist=True)
```
```bash
pt browser create --browser-profile bpf_01... --persist
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"profile_id": "'$PROFILE_ID'", "persist": true}'
```

`persist` without `profile_id` fails with `400`. The browser holds the profile until it is deleted, paused or not, the same hold as [`exclusive: true`](#run-one-profile-per-user-account) but without its grant. Any other create from the profile, a `load-profile` of it into another browser, or a `save-profile` into it from another browser fails with `409 profile_in_use`, and the body's `browser_id` names the holder. Reads of the profile show the holder in `exclusive_browser_id`. Uploads and rollbacks still work; the holder's next stop replaces them. Deleting the holder saves it first, then lets the profile go, so the next browser starts from that save.

A persist browser presents the machine the profile is [pinned to](#keep-a-profile-on-one-machine), read after it takes the profile, and its first save pins an unpinned profile.

To take a profile back from its holder, for example one lost with its region, release it. The holder keeps running and saves nothing more into the profile.

```ts
await client.browsers.profiles.releaseLease(profile.id);
```
```python
client.browsers.profiles.release_lease(profile["id"])
```
```bash
pt browser profile release bpf_01...
```
```curl
curl -X DELETE "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID/lease" -H "Authorization: Bearer $PT_TOKEN"
```

A browser saves once per stop. A second `pause` or `delete` while a save runs waits for it, then stops the browser without saving again; if it is still running after 45 s, the stop goes on and `last_persist_error` says `save_in_progress`. A `pause` or `delete` gives the save 45 s, and the idle timeout and `max_duration_minutes` give it 240 s.

The stop always happens. A save that fails or runs out of time leaves the profile as it was. Reads show why in `last_persist_error` (`code`, `message`, `at`), and `last_persist_at` is the last save that succeeded. A crash, a lost host, or a stop the browsers API did not make (through the sandbox API, or at a spending limit) saves nothing: the profile keeps its last good save.

A save adds to the stop. On Dev, through the managed proxy, it added about 1.7 s for a state of 32 cookies across 5 sites, and about 0.7 s to copy and move a 290 KB full profile before it is stored. Saving a full profile restarts Chromium, so a `persist` browser with a full profile comes back from a pause without its open tabs.

With a [sealed profile](#seal-a-profile), a persist browser can carry only [extensions](browsers-extensions.md) a sealed browser allows. A create that names others fails with `400 extension_not_allowed`, also when the profile is sealed between the check and the lease. A browser that already carries one is refused at the stop's save, and its `last_persist_error` says `extension_not_allowed`.

### Load a profile into a running browser

`load-profile` is the mirror of `save-profile`: it replaces everything a running browser stores with the profile's content.

```ts
const loaded = await client.browsers.loadProfile(browser.id, profile.id);
console.log(loaded.cookie_count, loaded.chromium_restarted);
```
```python
loaded = client.browsers.load_profile(browser["id"], profile["id"])
```
```bash
pt browser load-profile brw_01... bpf_01...
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/load-profile" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"profile_id": "'$PROFILE_ID'"}'
```

- A full profile replaces the browser's whole profile directory.
- A state profile goes into an empty profile directory, as a create loads it. A profile with nothing saved leaves the browser empty.

Either way Chromium restarts. Open tabs close, CDP connections drop, and the response says `chromium_restarted: true`; reconnect with the same CDP URL. Nothing of what the browser held is left: no tab can write its old cookies back, and its IndexedDB, caches and service workers are gone.

The browser keeps its fingerprint and proxy exit, and `profile_id` still names the profile it was created from. A `persist` browser loads only its own profile (`409 persist_profile_mismatch`) and keeps saving into it. A sealed profile marks the browser: from then on it saves only into sealed profiles. A sealed profile loads only into a browser with [restricted CDP](browsers.md#restricted-cdp) (`409 sealed_profile_requires_restricted_cdp`), whose sandbox the sandbox API never reached: after an exec, a file call, a terminal or an exposure, it fails with `409 profile_sealed`, because what those left behind could read the profile. Create a browser from the sealed profile instead. A browser created before this check existed is refused the same way. A sealed profile also loads only into a browser whose [extensions](browsers-extensions.md) a sealed browser allows (`409 extension_not_allowed`). The response is the profile, as `save-profile` returns it.

## Keep a profile on one machine

Sites tie a login to the device it was made on, so a saved profile is pinned to one machine.

- The first browser you save into a profile pins it. Later browsers from the profile present that platform, screen and hardware.
- A change to the default platform never moves a pinned profile.
- Profiles made before pinning existed are pinned to `linux`, the default they were used under.
- A `fingerprint.platform` on `create` wins for that browser only. The profile stays pinned to its first machine.
- An uploaded state pins nothing. The first browser saved into the profile does.

Reads show the pin as `fingerprint`, such as `{"platform": "linux"}`. It is `null` until a browser saves into the profile. Sealed profiles are pinned the same way.
## Guard a save

Guard a save so a signed-out browser cannot replace a good profile. Name the sites the profile signs in to in `require_origins`. When the browser holds no cookie for one of them, the save is refused with `profile_save_refused` and the profile keeps what it had.

```ts
const saved = await client.browsers.saveProfile(browser.id, profile.id, {
  requireOrigins: ["https://accounts.example.com"],
  minCookies: 2,
});
```
```python
saved = client.browsers.save_profile(browser["id"], profile["id"],
                                     require_origins=["https://accounts.example.com"], min_cookies=2)
```
```bash
pt browser save-profile brw_01... bpf_01... --require-origins https://accounts.example.com --min-cookies 2
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/save-profile" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"profile_id": "'$PROFILE_ID'", "require_origins": ["https://accounts.example.com"], "min_cookies": 2}'
```

| Field | Meaning |
| --- | --- |
| `require_origins` | 1 to 20 origins, such as `https://accounts.example.com` (scheme, host and port only). Each needs at least `min_cookies` cookies. |
| `min_cookies` | With `require_origins`, the cookies each origin needs, default 1. Alone, the cookies the whole browser needs. |

A cookie counts for an origin when the browser would send it there: its domain is the origin's host or a parent domain, it is not `Secure` on an `http` origin, and it has not expired.

Many sites keep a preference cookie after you sign out. Set `min_cookies` to the count a signed-in browser has, so a signed-out one falls short.

A refusal answers 409 with `missing_origins`, the origins that fell short, and `cookie_count`, the cookies the browser held. It never shows a cookie's name or value. Sign in again in the browser, then save.

The Python SDK's [browser-use adapter](frameworks/browser-use.md) guards the save it makes on exit with `save_require_origins` and `save_min_cookies`.

## Upload or download a profile

Upload a `storageState` file into a profile, or download a profile's state.

```ts
import { readFile } from "node:fs/promises";

await client.browsers.profiles.upload(profile.id, JSON.parse(await readFile("state.json", "utf8")));
const state = await client.browsers.profiles.download(profile.id);
```
```python
import json

with open("state.json") as f:
    client.browsers.profiles.upload(profile["id"], json.load(f))
state = client.browsers.profiles.download(profile["id"])
```
```bash
pt browser profile upload bpf_01... state.json
pt browser profile download bpf_01... state.json
```
```curl
curl -X PUT "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID/state" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" --data-binary @state.json
curl "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID/state" -H "Authorization: Bearer $PT_TOKEN" -o state.json
```

An upload replaces what the profile held. It can hold `localStorage` for up to 400 sites.

## Save a whole profile directory

Many web apps keep their login in IndexedDB or a service worker, which a storage-state profile does not hold. A full profile keeps Chromium's whole profile directory.

| A full profile holds | A full profile does not hold |
| --- | --- |
| Cookies with an expiry, including `httpOnly` cookies | Session cookies, which Chromium keeps only in memory |
| `localStorage`, IndexedDB, and service worker registrations | Caches, GPU and shader caches, and crash reports |
| Saved passwords and autofill data | The service worker Cache API storage, unless you keep it |
| Preferences, site permissions, HSTS state, and history | Open tabs |

Create a profile with `format: "full"`, then save a running browser into it.

```ts
const profile = await client.browsers.profiles.create("work", { format: "full" });
const saved = await client.browsers.saveProfile(browser.id, profile.id, { format: "full" });
console.log(saved.chromium_restarted); // true
```
```python
profile = client.browsers.profiles.create("work", format="full")
saved = client.browsers.save_profile(browser["id"], profile["id"], format="full")
print(saved["chromium_restarted"])  # True
```
```bash
pt browser profile create work --full
pt browser save-profile brw_01... bpf_01... --full
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/profiles" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "work", "format": "full"}'
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/save-profile" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"profile_id": "'$PROFILE_ID'", "format": "full"}'
```

A full save copies the directory while Chromium is stopped. Chromium closes cleanly first, so its databases are consistent. It then starts again on the same profile, usually within a second or two. Open tabs close and CDP connections drop, and the answer says so with `chromium_restarted: true`. Reconnect with the same CDP URL.

Send `service_worker_cache: true` to keep the service worker Cache API storage too. An empty profile of either format takes the format of its first save or upload.

Start a browser from a full profile with `profile_id`, as with any profile. The directory is unpacked into the new browser before `create` returns. A profile written by a newer Chromium never loads into an older one: that create fails with `409 profile_chromium_newer` before any browser is made.

Reads of a full profile show `format: "full"` and its current version in `archive`. `cookie_count`, `origins`, and `state_bytes` are `0`.

### Roll back to an earlier version

Each full save or upload adds a version. A profile keeps its last 3 versions, the current one included. Make any kept version current again.

```ts
const { versions } = await client.browsers.profiles.versions(profile.id);
await client.browsers.profiles.rollback(profile.id, 2);
```
```python
versions = client.browsers.profiles.versions(profile["id"])["versions"]
client.browsers.profiles.rollback(profile["id"], 2)
```
```bash
pt browser profile versions bpf_01...
pt browser profile rollback bpf_01... 2
```
```curl
curl "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID/versions" -H "Authorization: Bearer $PT_TOKEN"
curl -X POST "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID/rollback" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"version": 2}'
```

Two browsers can save into one profile at the same time. Each save becomes its own version, and the last to finish is current. Nothing merges them, so save from one browser per profile at a time.

### Upload or download a full profile

A full profile's archive is a tar of a Chromium user-data-dir, compressed with zstd. An upload adds a version.

```ts
import { readFile, writeFile } from "node:fs/promises";

await client.browsers.profiles.uploadArchive(profile.id, await readFile("profile.tar.zst"));
await writeFile("copy.tar.zst", await client.browsers.profiles.downloadArchive(profile.id));
```
```python
with open("profile.tar.zst", "rb") as f:
    client.browsers.profiles.upload_archive(profile["id"], f.read())
with open("copy.tar.zst", "wb") as f:
    f.write(client.browsers.profiles.download_archive(profile["id"]))
```
```bash
pt browser profile upload bpf_01... profile.tar.zst --archive
pt browser profile download bpf_01... copy.tar.zst --archive
```
```curl
curl -X PUT "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID/archive" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/zstd" --data-binary @profile.tar.zst
curl "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID/archive" -H "Authorization: Bearer $PT_TOKEN" -o copy.tar.zst
```

To archive a local Chromium or Playwright profile, close the browser first. Then archive the directory's contents, not the directory itself.

```bash
tar -C ~/playwright-profile -cf - . | zstd -o profile.tar.zst
```

With Playwright, the directory is the `userDataDir` you pass to `launchPersistentContext`. Chromium must have run on it once, so it holds a `Last Version` file.

Every archive is checked before it is kept. It may hold only regular files and directories, under relative paths. Links, device files, and paths outside the directory fail with `400 archive_invalid`. Compress with zstd at level 19 or lower, without `--long` or `--ultra`. An archive is at most 256 MiB, and 1 GiB unpacked. An upload through `api.platinum.dev` carries at most 100 MiB, so save a larger profile from a browser instead.

A full profile loads into a browser with only `Local State`, `Last Version` and `Default/` from the top of its directory. It loads without the extensions it registers and their storage, its developer mode, its stored certificate decisions and file access grants, its `chrome://flags` experiments, its proxy and DNS settings, and automatic sign-in. Chromium would start such an extension with the permissions the profile grants it, cookies included, and send the browser's traffic through the profile's proxy. To give a browser an extension, attach it at create: see [Extensions](browsers-extensions.md). An archive without a `Default/` directory does not load: the create fails with `browser_profile_load_failed`.

A browser with [restricted CDP](browsers.md#restricted-cdp) never fills a full profile's saved passwords or autofill data into a page, where a client could read them. The profile keeps them.

Cookies and passwords travel only in a profile from Linux Chromium with `--password-store=basic`, which Playwright uses on Linux by default. Desktop Chrome on macOS keeps its key in the Keychain, and on Windows the key is bound to the machine. Such a profile loads, but its cookies and saved passwords cannot be read. Sign in inside a Platinum browser instead, then save it.

Downloading an archive needs `browsers:write`. No key can download a sealed full profile, an admin key included.

## List and delete profiles

List your profiles, or delete one.

```ts
const { rows } = await client.browsers.profiles.list();
await client.browsers.profiles.delete(profile.id); // { id: "bpf_01…", deleted: true }
```
```python
rows = client.browsers.profiles.list()["rows"]
client.browsers.profiles.delete(profile["id"])  # {'id': 'bpf_01…', 'deleted': True}
```
```bash
pt browser profile list
pt browser profile rm bpf_01...
```
```curl
curl "$PT_API_URL/v1/browsers/profiles" -H "Authorization: Bearer $PT_TOKEN"
curl -X DELETE "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID" -H "Authorization: Bearer $PT_TOKEN"
```

Deleting a profile does not change browsers already started from it.

## Name a profile by your own id

Give a profile your own id for it, such as the id of your user's account, with `external_id`. The id is unique in your organization. A create that names an `external_id` your organization already has returns that profile. So a create you retry after a lost answer never makes a second profile.

`external_id` is enabled per organization. Without it, any request that sends `external_id` answers 403 `browser_accounts_not_enabled`.

```ts
const profile = await client.browsers.profiles.create(null, { external_id: "acct_123", exportable: false });
console.log(profile.created); // true; false when acct_123 already had a profile
const found = await client.browsers.profiles.findByExternalId("acct_123");
await client.browsers.profiles.update(profile.id, { external_id: null });
```
```python
profile = client.browsers.profiles.create(external_id="acct_123", exportable=False)
print(profile["created"])  # True; False when acct_123 already had a profile
found = client.browsers.profiles.find_by_external_id("acct_123")
client.browsers.profiles.update(profile["id"], clear_external_id=True)
```
```bash
pt api POST /v1/browsers/profiles -d '{"external_id": "acct_123", "exportable": false}'
pt api "/v1/browsers/profiles?external_id=acct_123"
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/profiles" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"external_id": "acct_123", "exportable": false}'
curl "$PT_API_URL/v1/browsers/profiles?external_id=acct_123" -H "Authorization: Bearer $PT_TOKEN"
```

| Call | Answer |
| --- | --- |
| Create with a new `external_id` | 201, the new profile with `created: true`. Without a `name`, the profile is named after the id. |
| Create with an `external_id` you already have | 200, that profile as it is, with `created: false`. Nothing else in the body is applied. |
| Several creates of one new `external_id` at once | One profile. Each create returns its id. |
| `GET /v1/browsers/profiles?external_id=` | The one profile with that id, or no rows. |
| `PATCH` with `external_id` | Sets it, or clears it with `null`. An id another profile has answers 409 `external_id_taken` with that profile's `profile_id`. |

An `external_id` is 1 to 128 of `A-Z a-z 0-9 _ . : @ = + -`. Give a `name` too when the id is over 64 characters. Reads show `external_id`, or `null`.

## Run one profile per user account

A platform that signs in to sites for its users can keep each user's account as one sealed profile, named by the user's account id. `exclusive`, `usage.final` and `include=browser` below are enabled per organization with `external_id`.

1. **Create the account's profile.** `create` with `external_id` and `exportable: false`.
2. **Let the person sign in.** Create a browser from the profile, with the [managed proxy](browsers-identity.md#use-the-managed-residential-proxy). A sealed profile's browser has [restricted CDP](browsers.md#restricted-cdp). Mint a `drive` [live link](browsers-manage.md#share-a-live-view) and embed its page. Open the site's sign-in page with `Page.navigate` or `Target.createTarget` on the link's `cdp_url`. When the person is done, `save-profile`, then delete the browser.
3. **Run an agent as the account.** Create a browser from the profile, with the same proxy `country`. Hand the agent its CDP URL. Save the profile before you delete the browser.
4. **Keep one browser per account.** Create each browser from the profile with `exclusive: true`. Until that browser is deleted, paused or not, any other create from the profile answers 409 `profile_in_use` with the holder's `browser_id`. The profile shows the holder as `exclusive_browser_id`. A [`persist`](#keep-a-profile-up-to-date) browser holds its profile the same way.
5. **Bill the account.** Tag each browser with the account id in `metadata`. After the delete, poll `GET /v1/browsers/{id}` until `usage.final` is `true`, then bill its `running_seconds` and `residential_bytes`. Or read the charges themselves from `GET /v1/billing/events?include=browser`: each charge of a browser's sandbox carries `browser` with its `id`, `metadata` and `profile_id`.
6. **Show what the account used.** `GET /v1/browsers/profiles/{id}/usage` adds up the bytes of every browser started from the profile, deleted ones included (see below).

Browsers started from one profile with the same proxy `country` leave from the same residential address, while the provider keeps that address online. Sites see the same network place and the same [fingerprint](browsers-identity.md) at each sign-in.

A deleted browser's `usage` keeps growing for a short while, as the last proxy bytes are counted. On Development, one browser's count read at the delete was 20% of its final count. Both browsers measured had their final count 2 minutes after the delete, unchanged at 12 minutes. `usage.final` turns `true` once nothing more is expected: 2 minutes or more after the delete, with its compute closed out and its proxy meter quiet for a minute. A host that could not be reached at the delete reports its last bytes when it is back. `usage` is an estimate; the billing feed holds the charges.

### Read a profile's network use

`GET /v1/browsers/profiles/{id}/usage` answers what the browsers started from the profile sent: `browsers` (this region's, deleted ones included), `egress_bytes`, `residential_bytes` (the profile's managed exit) and an `estimated_cost_usd` with its `breakdown_usd`. Compute is not in it; each browser's `usage` has its own. It counts the hourly meter rows, which are kept 30 days after they are billed, so older bytes drop out of it. Like a browser's `usage`, it is an estimate, and the newest minute or two is not in it yet.

```ts
const used = await client.browsers.profiles.usage(profile.id);
console.log(used.browsers, used.residential_bytes);
```
```python
used = client.browsers.profiles.usage(profile["id"])
print(used["browsers"], used["residential_bytes"])
```
```bash
pt api "/v1/browsers/profiles/$PROFILE_ID/usage"
```
```curl
curl "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID/usage" -H "Authorization: Bearer $PT_TOKEN"
```

## Seal a profile

A sealed profile keeps its state inside Platinum. Browsers still start from it, and saves and uploads still replace it. No API key can download its state, an admin key included.

Seal a profile when you create it, or seal it later. Sealing is permanent.

```ts
const sealed = await client.browsers.profiles.create("user-123", { exportable: false });
await client.browsers.profiles.update(profile.id, { exportable: false });
```
```python
sealed = client.browsers.profiles.create("user-123", exportable=False)
client.browsers.profiles.update(profile["id"], exportable=False)
```
```bash
pt browser profile create user-123 --sealed
pt browser profile seal bpf_01...
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/profiles" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "user-123", "exportable": false}'
curl -X PATCH "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"exportable": false}'
```

Reads show a sealed profile with `exportable: false`. A download fails, and the audit log records each refusal.

A browser that holds a sealed profile's state is marked for good. That is a browser started from the profile, one that saved into it, and one already running from it when it was sealed. A marked browser:

- Saves only into sealed profiles. A `save-profile` into an exportable one fails with `409 profile_sealed`.
- Has restricted CDP, unless it was already running from the profile when the profile was sealed. Such a browser keeps the CDP access it was created with. Its CDP URLs and live links stop working the moment it is marked. It gets no new CDP URL or live link, nor a resume's (`409 sealed_profile_requires_restricted_cdp`).
- Runs in a sandbox that refuses every call that reads its disk or runs code in it, with `403 profile_sealed` for every key, an admin key included. That is exec, files, terminal, processes, environment, snapshots, fork, clone, backups and volumes. Reads, pause, resume and delete still work.

The audit log records each refusal. A browser started from a sealed profile is marked before its sandbox exists. A later mark does not undo what the sandbox API already did in that sandbox, such as a process it started or a port it exposed. A profile sealed in another region marks this region's browsers the first time one of them is checked: a sandbox call, a save, or a download. Deleting a sealed profile does not unmark its browsers, in any region. A sandbox started from a snapshot of a marked browser's sandbox is refused with `403 profile_sealed`. No browser's sandbox, sealed or not, exposes a port through the sandbox API (`403 browser_sandbox_expose_refused`): use its CDP URL or a live link.

Sealing stops downloads through the API: directly, through another profile, or through the browser's sandbox. It also keeps the state from CDP clients: only a browser with [restricted CDP](browsers.md#restricted-cdp) takes a sealed profile's state.

- A create from a sealed profile is restricted when you leave `cdp_access` out. `cdp_access: "full"` fails with `400 sealed_profile_requires_restricted_cdp`, before anything is made.
- `load-profile` of a sealed profile, and `save-profile` into one, need a restricted browser the sandbox API never reached. Otherwise they fail with `409 sealed_profile_requires_restricted_cdp` or `409 profile_sealed`, before the browser is read or changed.
- A `persist` browser that cannot save into its sealed profile keeps running. Its stop saves nothing, and `last_persist_error` says why.

## Sign in with a saved login

A saved login lets a browser sign in to a site by itself. Saved logins are enabled per organization: until then every route answers 404 `credentials_not_enabled`. You store a username, a password and, optionally, a TOTP secret once. Your agent asks the browser to sign in and never sees any of them.

A login names the exact https origins it may be typed on, and where the site sends you after signing in. `https://example.com` does not cover `https://www.example.com`, `http://example.com` or `https://example.com:8443`. The username, the password and the TOTP secret are write-only. No read returns them, and they are stored encrypted.

```ts
await client.browsers.credentials.create({
  name: "shop",
  origins: ["https://shop.example.com"],
  login_url: "https://shop.example.com/signin",
  username: process.env.SHOP_USER!,
  password: process.env.SHOP_PASSWORD!,
  totp_secret: process.env.SHOP_TOTP, // optional: base32, or an otpauth:// URI
});
const browser = await client.browsers.create({ credentials: ["shop"] });
const r = await client.browsers.login(browser.id, { credential: "shop" });
console.log(r.status); // "logged_in": every tab is signed in. Give browser.cdp_url to the agent.
```
```python
client.browsers.credentials.create(
    "shop", ["https://shop.example.com"], os.environ["SHOP_USER"], os.environ["SHOP_PASSWORD"],
    totp_secret=os.environ.get("SHOP_TOTP"), login_url="https://shop.example.com/signin",
)
browser = client.browsers.create(credentials=["shop"])
r = client.browsers.login(browser["id"], "shop")
print(r["status"])  # logged_in
```
```bash
# The CLI has no saved-login commands, and a password never belongs in a command argument. Use an SDK.
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/credentials" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name": "shop", "origins": ["https://shop.example.com"], "login_url": "https://shop.example.com/signin",
       "username": "'"$SHOP_USER"'", "password": "'"$SHOP_PASSWORD"'", "totp_secret": "'"$SHOP_TOTP"'"}'
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"credentials": ["shop"]}'
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/login" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"credential": "shop"}'
```

The browser opens the login page in a tab of its own, types the username and the password, and submits. It answers a TOTP step with the current code, and handles a username page followed by a password page. Then it copies the session's cookies into the browser.

- The login always starts at the login's `login_url`, else at its first origin. The caller cannot name another page.
- `POST /v1/browsers/{id}/credentials` attaches logins to a running browser. `DELETE /v1/browsers/{id}/credentials/{name}` detaches one.
- `PATCH /v1/browsers/credentials/{name}` changes any field. `DELETE` removes the login and detaches it from every browser.
- An agent on the [MCP server](agents.md) calls `browser_login`. `browser_credential_list` shows it the names.
- Logins are secrets. Storing, listing, changing and deleting them needs a key with `secrets:read` or `secrets:write`. Changing `origins` or `login_url` also needs `secrets:use`. A `browsers:write` key attaches logins and signs in with them, but cannot read or change them.
- Headful browsers and browsers that record are refused (`credentials_not_on_headful`, `credentials_not_with_recording`). Their display could show the username and the code while they are typed. Use a headless browser that does not record.
- A browser with logins runs behind no proxy or the [managed proxy](browsers-identity.md#use-the-managed-residential-proxy). A proxy you run sits on the path the password travels (`credentials_need_managed_proxy`).
- Deleting your organization erases its logins.

| `status` | Meaning |
| --- | --- |
| `logged_in` | Typed, and no login form is left. The browser carries the session. |
| `no_login_form` | Nothing to type. The browser is already signed in, or the page needs a click to show its form. |
| `login_failed` | The site showed the same form after a submit, such as for a wrong password. It is never retried. |
| `needs_code` | The site asks for a code the login cannot answer. [Hand off](browsers-manage.md#hand-off-to-a-person) to a person. |
| `other_origin` | The page went to an origin the login does not name, before or after a step. Nothing was typed there, and no session is copied. Add that origin if the site signs you in there. |
| `insecure` | The page, or any response in it (a script, a frame), is not secure https. Nothing more was typed. |
| `unexpected_form` | A form out of order, such as a second password form after the login or a code field before the password. Nothing more was typed. |
| `cross_origin_form` | The form would send what is typed to another origin, or into another window. Nothing was typed into it. |

The answer also says what was typed (`typed.username`, `typed.password`, `typed.totp`), never the values.

A saved login and a [profile](#save-a-login-to-a-profile) work together. Call `login` once, then `saveProfile` into a profile. Later browsers start from the profile already signed in, and call `login` again only when the session has expired. On a browser that is still signed in, `login` usually answers `no_login_form` and types nothing.

### Keep logins safe

- **No CDP client sees the login.** The browser signs in inside a browser context of its own, with its own cookie jar and storage. The [restricted CDP](browsers.md#restricted-cdp) filter hides that context. No client hears of its tab, attaches to it or intercepts its requests, Playwright and the live view included.
- **Proven before it types.** The browser first connects to its own CDP endpoint as an agent does. If that connection can list or attach to the login's tab, nothing is typed (502 `login_not_hidden`).
- **Restricted CDP only.** A browser with logins is created with `cdp_access: "restricted"`. With `cdp_access: "full"`, a client can attach to any tab, read a filled field or the request that sends it, and read the cookie jar.
- **Exact origins.** The browser types only on a secure https page on one of the login's origins. It types only in the top frame, or in a frame of that same origin. A lookalike host, a subdomain, an `http://` page, a redirect to another site and a cross-origin iframe get nothing.
- **Every response checked.** Every response in the login's tab, of every frame, script and worker, must come over a secure https connection. This is checked again before each value and each submit. One that does not stops the login before anything more is typed. CDP clients cannot turn certificate checks off.
- **Nothing sent elsewhere.** The login's tab refuses requests other than `GET` and `HEAD` to origins the login does not name, and any request to them whose URL, headers or body carries a typed value as typed or URL-encoded. This covers the requests the browser's request interception sees. It does not cover WebSocket connections, values in another encoding such as base64, or DNS lookups. A form gets nothing when its submit would go to another origin or another window, including through a hidden button or one outside the form. A window the page opens, or a shared worker it starts, is caught and closed as soon as it appears, before anything is typed. On a loaded machine its first requests can leave before that, as a request of the page's own can. Name every origin your login form posts to.
- **Each value once, in order.** The username, then the password, then a code right after the password. A code field must say it is one, and a zip, postal, promo or coupon code field never gets one.
- **A clean start.** The login's context starts with no cookies, so nothing an agent set in the browser can steer where the login lands.
- **The TOTP secret never enters the browser.** Platinum computes the codes for the minutes around the login and sends only those.
- **A login cannot be moved.** Its encryption covers its origins. A database write that adds an origin leaves the login unreadable.
- **Every login is recorded** in the [audit log](audit.md) as `browser.login`, with the login, the browser and the outcome. Writes, attaches and deletes are recorded too, never with a value.
- **Paced.** One login per saved login at a time (`login_in_progress`), at most 10 in 10 minutes. After 3 refusals in a row it stops until you update it, so an agent that retries cannot lock the account.

What a login cannot do:

- A login page's own scripts, including third-party scripts it loads, can still read what is typed and send it anywhere, as they can when a person types there. Use saved logins only on sites you trust.
- The agent acts as the signed-in user while it drives the browser.
- Only cookies are copied into the browser. A site that keeps its session in `localStorage`, `sessionStorage` or IndexedDB is signed in only in the login's own tab, which closes, so the answer says `logged_in` while the agent's tabs are not signed in. For such a site, sign in once through the agent's tab (or [hand off](browsers-manage.md#hand-off-to-a-person) to a person) and [save a profile](#save-a-login-to-a-profile). Later browsers start from the profile.
- Passkeys, SMS and email codes are not typed. Hand those steps to a person.
- Pausing a browser saves its memory. A pause right after a login can keep pieces of the closed login tab's memory, the password among them, in the saved state. Wait a minute after a login before you pause, or delete the browser instead.

## Keep profiles safe

A saved profile is a credential. Its session cookies can sign in without a password or a second factor.

- Profiles are stored encrypted.
- Each version of a full profile has its own key, sealed with Platinum's key. Deleting a profile deletes its archives and their keys.
- Every save, upload, and download is recorded in the [audit log](audit.md).
- A `browsers:read` key sees profile metadata only. Reading the state needs `browsers:write`.
- No key can download a [sealed profile](#seal-a-profile).
- Keep downloaded state files out of source control.

## Limits

| Limit | Value |
| --- | --- |
| Saved state | 4 MiB of JSON |
| Sites with `localStorage` in a saved state | 400 |
| Full profile archive | 256 MiB compressed, 1 GiB unpacked, 200,000 files |
| Full profile upload through `api.platinum.dev` | 100 MiB |
| Full profile versions kept | 3, the current one included |
| Full profile uploads and saves at once | 2 per organization on each API node |
| `require_origins` | 1 to 20 origins |
| `external_id` | 1 to 128 characters |
| Logins with one saved login | 1 at a time, 10 in 10 minutes |

## Errors

| Code | Status | Meaning |
| --- | --- | --- |
| `bad_request` | 400 | The uploaded state is not a valid `storageState`, or has `localStorage` for more than 400 sites. |
| `archive_invalid` | 400 | The archive is not a usable profile archive. The message says why. |
| `forbidden` | 403 | Downloading the state needs `browsers:write`. |
| `profile_sealed` | 403 | The profile is sealed. No key can download its state, or read it through the sandbox of a browser that holds it. |
| `not_found` | 404 | No such profile in your organization. A create with an unknown `profile_id` fails before any browser is made. |
| `browser_not_running` | 409 | `save-profile` and `load-profile` need a `running` browser. |
| `browser_accounts_not_enabled` | 403 | `external_id`, `exclusive`, `include=browser` or a profile's `usage` is not enabled for your organization. |
| `profile_save_refused` | 409 | A [guarded save](#guard-a-save) found too few cookies for `require_origins` or `min_cookies`. The profile is unchanged. |
| `name_taken` | 409 | A profile with that name already exists in your organization. With `external_id` enabled, `profile_id` names it. |
| `external_id_taken` | 409 | Another profile has that `external_id`. `profile_id` names it. |
| `profile_in_use` | 409 | Another browser holds the profile (`persist: true` or `exclusive: true`). `browser_id` names it. No other browser starts from, loads or saves into the profile until that browser is deleted, or the profile is released. |
| `persist_profile_mismatch` | 409 | A `persist` browser loads only its own profile. |
| `extension_not_allowed` | 409 | The browser carries an extension a sealed browser does not allow, so it cannot save into or load a sealed profile. A create fails with 400 instead. |
| `profile_format_mismatch` | 409 | The call needs the other format. A state profile has no archive, and a full profile has no state. |
| `profile_chromium_newer` | 409 | A newer Chromium wrote the full profile than the browser runs. It never loads into an older one. |
| `profile_sealed` | 409 | A sealed profile cannot be made exportable again, a browser that holds a sealed profile's state cannot save into an exportable one, and `load-profile` and `save-profile` refuse a sealed profile for a browser the sandbox API already reached. |
| `sealed_profile_requires_restricted_cdp` | 400, 409 | A sealed profile's state goes only into a browser with restricted CDP. A create with `cdp_access: "full"` fails with 400; `load-profile` and `save-profile` with a full-CDP browser fail with 409, and so do a CDP URL, a live link and a resume of a full-CDP browser that holds a sealed profile's state. |
| `payload_too_large` | 413 | The state is over 4 MiB, or a full profile's archive is over its limit. |
| `profile_archive_busy` | 429 | Your organization already runs 2 archive uploads or full saves on this API node. Retry after `Retry-After` seconds. |
| `browser_profile_load_failed` | 500 | The state could not be loaded into the new browser. No browser is left behind. |
| `browser_profile_save_failed` | 500 | The browser's state could not be read. The profile is unchanged. |
| `profile_storage_unavailable` | 503 | Full profiles need object storage, which cannot be reached. Storage-state profiles still work. |
| `credentials_need_restricted_cdp` | 400 | A browser with logins needs `cdp_access: "restricted"`. |
| `credentials_not_on_headful` | 400, 409 | Logins are not offered on headful browsers yet. |
| `credentials_need_managed_proxy` | 400, 409 | A browser with logins runs behind no proxy or the managed proxy. |
| `login_in_progress` | 409 | Another login with this saved login is running. |
| `credentials_not_with_recording` | 400, 409 | Logins are not offered on a browser that records. |
| `insufficient_scope` | 403 | Managing logins needs `secrets:read` or `secrets:write`. Changing `origins` or `login_url` also needs `secrets:use`. Attaching and signing in need `browsers:write`. |
| `origin_not_allowed` | 400 | The login `url` is not https on one of the login's origins. |
| `credentials_not_enabled` | 403, 404 | Saved logins are not enabled for your organization. |
| `credential_not_found` | 404 | No such saved login in your organization. |
| `credential_exists` | 409 | A saved login with that name already exists. |
| `credential_not_attached` | 409 | Attach the login to the browser first. |
| `credential_refused` | 409 | The site refused the last 3 logins. Update the login to try again. |
| `rate_limited` | 429 | Over 10 logins in 10 minutes with one login. Wait `Retry-After` seconds. |
| `credential_unreadable` | 500 | The stored login does not match its origins. Set its password again. |
| `login_not_hidden` | 500 | The browser could not prove the login hidden from CDP clients. Nothing was typed. |
| `browser_login_failed` | 500 | The login step failed in the browser. |
