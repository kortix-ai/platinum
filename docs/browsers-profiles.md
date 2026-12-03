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
| `localStorage` for each site that has any | |

## Save a login to a profile

Save a login by creating an empty profile, signing in through a running browser, and saving the browser into the profile.

1. In **Browsers**, click the running browser's row.
2. Sign in through your code, or with **Take control** in the live view.
3. Click the save icon (**Save to profile**).
4. Pick a profile, or **New profile** with a name, then click **Save**.

```ts
// POST /v1/browsers/profiles, then POST /v1/browsers/{id}/save-profile (see the curl tab).
```
```python
profile = client.browsers.profiles.create("work")
# ... sign in through the browser's CDP URL ...
saved = client.browsers.save_profile(browser["id"], profile["id"])
print(saved["cookie_count"], saved["origins"])  # 1 ['https://example.com']
```
```bash
pt api POST /v1/browsers/profiles -d '{"name": "work"}'
pt api POST /v1/browsers/brw_01.../save-profile -d '{"profile_id": "bpf_01..."}'
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/profiles" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "work"}'
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/save-profile" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"profile_id": "'$PROFILE_ID'"}'
```

Saving needs a `running` browser. It replaces what the profile held. The answer shows the cookie count and the origins, never the values.

## Start a browser from a profile

Start a signed-in browser by passing `profile_id` to `create`. The state is loaded before `create` returns, so the first page you open is signed in.

1. In **Browsers**, click **New browser**.
2. Under **Profile**, pick the profile.
3. Click **Create**.

```ts
// POST /v1/browsers with "profile_id" in the body (see the curl tab).
```
```python
signed_in = client.browsers.create(profile_id=profile["id"])
```
```bash
pt api POST /v1/browsers -d '{"profile_id": "bpf_01..."}'
```
```curl
curl -X POST "$PT_API_URL/v1/browsers" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" -d '{"profile_id": "'$PROFILE_ID'"}'
```

The state is loaded once, at start. Later changes that sites make stay in that browser only. Save the profile again to keep them.

Every browser started from one profile presents the same [fingerprint](browsers-identity.md), so sites see the same machine each time.

## Upload or download a profile

Upload a `storageState` file into a profile, or download a profile's state.

```ts
// PUT and GET /v1/browsers/profiles/{id}/state (see the curl tab).
```
```python
import json

with open("state.json") as f:
    client.browsers.profiles.upload(profile["id"], json.load(f))
state = client.browsers.profiles.download(profile["id"])
```
```bash
pt api PUT /v1/browsers/profiles/bpf_01.../state -d @state.json
pt api /v1/browsers/profiles/bpf_01.../state > state.json
```
```curl
curl -X PUT "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID/state" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/json" --data-binary @state.json
curl "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID/state" -H "Authorization: Bearer $PT_TOKEN" -o state.json
```

An upload replaces what the profile held.

## List and delete profiles

List your profiles, or delete one.

```ts
// GET /v1/browsers/profiles and DELETE /v1/browsers/profiles/{id} (see the curl tab).
```
```python
rows = client.browsers.profiles.list()["rows"]
client.browsers.profiles.delete(profile["id"])  # {'id': 'bpf_01…', 'deleted': True}
```
```bash
pt api /v1/browsers/profiles
pt api DELETE /v1/browsers/profiles/bpf_01...
```
```curl
curl "$PT_API_URL/v1/browsers/profiles" -H "Authorization: Bearer $PT_TOKEN"
curl -X DELETE "$PT_API_URL/v1/browsers/profiles/$PROFILE_ID" -H "Authorization: Bearer $PT_TOKEN"
```

Deleting a profile does not change browsers already started from it.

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

Sealing stops downloads through the API only. Code that drives a browser started from the profile can still read its cookies over CDP, unless the browser uses [restricted CDP](browsers.md#restricted-cdp).

## Keep profiles safe

A saved profile is a credential. Its session cookies can sign in without a password or a second factor.

- Profiles are stored encrypted.
- Every save, upload, and download is recorded in the [audit log](audit.md).
- A `browsers:read` key sees profile metadata only. Reading the state needs `browsers:write`.
- No key can download a [sealed profile](#seal-a-profile).
- Keep downloaded state files out of source control.

## Errors

| Code | Status | Meaning |
| --- | --- | --- |
| `bad_request` | 400 | The uploaded state is not a valid `storageState`. |
| `forbidden` | 403 | Downloading the state needs `browsers:write`. |
| `profile_sealed` | 403 | The profile is sealed. No key can download its state. |
| `not_found` | 404 | No such profile in your organization. A create with an unknown `profile_id` fails before any browser is made. |
| `browser_not_running` | 409 | `save-profile` needs a `running` browser. |
| `name_taken` | 409 | A profile with that name already exists in your organization. |
| `profile_sealed` | 409 | A sealed profile cannot be made exportable again. |
| `payload_too_large` | 413 | The state is over 4 MiB. |
| `browser_profile_load_failed` | 502 | The state could not be loaded into the new browser. No browser is left behind. |
| `browser_profile_save_failed` | 502 | The browser's state could not be read. The profile is unchanged. |
