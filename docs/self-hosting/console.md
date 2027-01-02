---
icon: LayoutDashboard
title: Console
description: Serve the web console, sign in, and create an API key.
---

The console is the web dashboard for sandboxes, templates, volumes, API keys and organizations. It runs next to the control plane, on its own hostname. It is optional: everything also works through the API.

## Turn on the console

Point a DNS name such as `app.example.com` at the control plane. Then pass it to `setup.sh`:

```bash
# on the control plane, in /opt/platinum-control-plane/infra/compose
./setup.sh --console-domain app.example.com
docker compose up -d
```

`setup.sh` adds the `console` profile to `.env`. When the console and API names share a parent, it also sets `PT_COOKIE_DOMAIN` to that parent, such as `.example.com`. The console's terminal connects to the API directly, so it needs the shared cookie.

Sign-in, invite and reset links then point at `https://app.example.com`.

On a private network without TLS, pass `http://` with the name. The name must not be under `PT_SBX_DOMAIN`: sign-in is refused from every name under the preview domain. With previews on `10.0.0.5.nip.io`, `http://app.10-0-0-5.nip.io` works.

## Sign in

Open `https://app.example.com/dashboard`.

- **After the one-command install:** sign in with the email you passed and the printed password. Both are in `infra/compose/admin.env`.
- **After a by-hand install:** sign up with an address in `PT_ADMIN_EMAILS`. `setup.sh --email` put yours there.

An address in `PT_ADMIN_EMAILS` can always sign up. It becomes a platform admin once the address is verified, by the emailed link or by Google sign-in. A platform admin can open `/admin`, the operator panel.

## Confirm an address without email

With no email provider and no Google sign-in, no verification link arrives. Confirm the address from the control plane with the account's password:

```bash
# on the control plane, in /opt/platinum-control-plane/infra/compose
ADMIN_TOKEN=$(sudo grep '^ADMIN_TOKEN=' .env | cut -d= -f2)
read -rsp 'Console password: ' PW; echo
jq -n --arg email you@example.com --arg password "$PW" '{$email, $password}' |
  curl -fsS -X POST https://api.example.com/internal/admin/admin-emails/confirm \
    -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d @-
unset PW
# {"email":"you@example.com","role":"admin"}
```

Reload the console, and `/admin` opens.

| `code` | Status | Meaning |
|---|---|---|
| `not_listed` | 400 | The address is not in `PT_ADMIN_EMAILS`. |
| `no_account` | 404 | Nobody signed up with this address yet. Sign up first. |
| `password_mismatch` | 403 | The password does not match. If you did not create this account, someone else did: do not confirm it. |

## Create an API key

1. Open the console and go to **API Keys**.
2. Click **New API key**.
3. Copy the key. It is shown once.

Then point the SDKs and the CLI at your install:

```bash
export PT_API_URL=https://api.example.com
export PT_TOKEN=pt_live_…
```

Every page in these docs works the same against your install. Start with the [Quickstart](../quickstart.md).

### Create a key without the console

Sign in for a session token, then post to `/v1/auth/api-keys`. The `origin` header must be your API URL or the console URL.

```bash
API=https://api.example.com
read -rsp 'Password: ' PW; echo
SESSION=$(jq -n --arg email you@example.com --arg password "$PW" '{$email, $password}' |
  curl -si -X POST $API/api/auth/sign-in/email -H "origin: $API" -H 'content-type: application/json' -d @- |
  tr -d '\r' | awk -F': ' 'tolower($1)=="set-auth-token"{print $2}')
unset PW
curl -s -X POST $API/v1/auth/api-keys -H "Authorization: Bearer $SESSION" \
  -H 'content-type: application/json' -d '{"name":"cli"}'
```

The response holds the key in `token`.

## Invite people

`setup.sh` sets `PT_SIGNUP_MODE=invite-only`. Anyone else needs a pending invite for their exact address. Send invites from **Members** in the console. Invites are emailed, so they need an [email provider](configuration.md#send-email).

| `PT_SIGNUP_MODE` | Who can sign up |
|---|---|
| `invite-only` | `PT_ADMIN_EMAILS` and invited addresses |
| `closed` | `PT_ADMIN_EMAILS` and invited addresses |
| `open` | Anyone. `PT_SIGNUP_DOMAIN_ALLOWLIST` limits the email domains when set. |

Google and GitHub sign-in appear when `GOOGLE_CLIENT_*` or `GITHUB_CLIENT_*` is set.

## Fix sign-in problems

| Symptom | Fix |
|---|---|
| Sign-in fails with an origin error | Set `PT_PUBLIC_APP_ORIGIN` to the exact origin in the address bar, or add it to `PT_AUTH_TRUSTED_ORIGINS`. |
| The terminal never connects | Set `PT_COOKIE_DOMAIN` to the parent domain of the console and the API. Its origin must also be `PT_PUBLIC_APP_ORIGIN` or in `PT_AUTH_TRUSTED_ORIGINS`, as for sign-in. |
| No verification email | Set an email provider. Without one, the server logs `[email] no provider configured` and sends nothing. |

## Turn off the console

```bash
./setup.sh --console-domain ""
docker compose up -d
docker compose rm -sf console
```

`setup.sh` removes the `console` profile. Delete the DNS record if you no longer need it.
