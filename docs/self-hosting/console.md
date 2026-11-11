---
icon: LayoutDashboard
title: Console
description: Serve the web console, create the first account, and get an API key.
---

The console is the web dashboard for sandboxes, templates, volumes, API keys and organizations. It runs next to the control plane, on its own hostname.

## Turn it on

Point a DNS name such as `app.example.com` at the control plane, then pass it to `setup.sh`.

```bash
# on the control plane, in platinum/infra/compose
./setup.sh --console-domain app.example.com
docker compose up -d
```

`setup.sh` adds the `console` profile and, when the console and API names are siblings, sets `PT_COOKIE_DOMAIN` to their parent (`.example.com`). The console's terminal connects to the API directly, so it needs that shared cookie.

Compose sets `PT_PUBLIC_APP_ORIGIN` to `https://app.example.com`, so sign-in, invite and reset links point at the console. The image reads the API URL when it starts, so a new `PT_DOMAIN` needs only `docker compose up -d`.

## Create the first account

The one-command install already created your account: sign in at `https://app.example.com/dashboard` with the email you passed and the password it printed. They are also in `infra/compose/admin.env`.

Installed by hand with `setup.sh`? Open `https://app.example.com/dashboard` and sign up with an address listed in `PT_ADMIN_EMAILS`. `setup.sh --email` put yours there.

A listed address can always sign up, even in `invite-only` mode. It becomes a platform admin once the address is verified: through the emailed link, or by signing in with Google.

### Without an email provider

With no email provider and no Google sign-in, no verification link arrives. Confirm the address from the control plane with the account's password. That is the password in `infra/compose/admin.env` after a one-command install; after a `setup.sh` install, sign up in the console first and use the password you chose:

```bash
# on the control plane, in platinum/infra/compose
ADMIN_TOKEN=$(grep '^ADMIN_TOKEN=' .env | cut -d= -f2)
read -rsp 'Console password: ' PW; echo
jq -n --arg email you@example.com --arg password "$PW" '{$email, $password}' |
  curl -fsS -X POST https://api.example.com/internal/admin/admin-emails/confirm \
    -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d @-
unset PW
```

The response is `{"email":"you@example.com","role":"admin"}`. Reload the console and `/admin` opens.

The address must be in `PT_ADMIN_EMAILS`, and the password must match the account. A `password_mismatch` answer means someone else registered the address before you did: do not confirm it. A `no_account` answer means the console sign-up has not happened yet.

A regular account still creates sandboxes and API keys in its own organization. The `ADMIN_TOKEN` covers operator tasks either way.

## Without the console

The console is optional. To create the account from a terminal, use the API. In `invite-only` mode the address must be in `PT_ADMIN_EMAILS`. The `origin` header must be your API URL (or the console URL).

```bash
API=https://api.example.com
curl -fsS -X POST $API/api/auth/sign-up/email -H "origin: $API" -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"…","name":"you"}'
```

Then confirm the address as in [Without an email provider](#without-an-email-provider) (it needs no console), sign in, and create the key as below.

## Create an API key

Open **API Keys** in the dashboard and create a key. Then point the SDK or CLI at your API:

```bash
export PT_API_URL=https://api.example.com
export PT_TOKEN=pt_live_…
```

To create a key from a terminal instead, sign in for a session token and post to `/v1/auth/api-keys`. The key is shown once.

```bash
SESSION=$(curl -si -X POST https://api.example.com/api/auth/sign-in/email \
  -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"…"}' | tr -d '\r' | awk -F': ' 'tolower($1)=="set-auth-token"{print $2}')
curl -s -X POST https://api.example.com/v1/auth/api-keys \
  -H "Authorization: Bearer $SESSION" -H 'content-type: application/json' \
  -d '{"name":"cli"}'
```

The response holds the key in `token`.

Every guide in these docs works the same against your install. Start with the [Quickstart](../quickstart.md).

## Invite people

`setup.sh` sets `PT_SIGNUP_MODE=invite-only`. Anyone else needs a pending invite for their exact address, sent from the console. Invites are emailed, so they also need an email provider.

| `PT_SIGNUP_MODE` | Who can sign up |
|---|---|
| `invite-only` | `PT_ADMIN_EMAILS` and invited addresses |
| `closed` | `PT_ADMIN_EMAILS` and invited addresses |
| `open` | Anyone, limited by `PT_SIGNUP_DOMAIN_ALLOWLIST` when set |

Google and GitHub sign-in appear when `GOOGLE_CLIENT_*` or `GITHUB_CLIENT_*` is set.

## Know the routes

| Path | Page |
|---|---|
| `/dashboard` | The dashboard: sign in, sign up, every tab |
| `/admin` | The operator panel, for platform admins |
| `/cli-auth` | The browser step of `pt login` |

## Fix common problems

| Symptom | Fix |
|---|---|
| Sign-in fails with an origin error | Set `PT_PUBLIC_APP_ORIGIN` to the exact origin in the address bar, or add it to `PT_AUTH_TRUSTED_ORIGINS`. |
| The terminal never connects | Set `PT_COOKIE_DOMAIN` to the parent domain of the console and the API. |
| No verification email | Configure an email provider. The server log shows `[email] no provider configured`. |
