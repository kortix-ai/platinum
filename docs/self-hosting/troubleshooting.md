---
icon: LifeBuoy
title: Troubleshooting
description: Find the stage that fails, then match the exact error to its fix.
---

Find the stage that fails: setup, start, host install, host ready, preview or sign-in. Then match the exact message in its table.

## Collect logs

```bash
# on the control plane, in /opt/platinum-control-plane/infra/compose
docker compose ps
docker compose logs migrate
docker compose logs -f server

# on a sandbox host
sudo cat /var/log/platinum-install.log
sudo journalctl -u platinum-host-agent -u platinum-edge-proxy -f
```

`/health` checks the server and the database. `/health/deep` also checks that the database accepts writes.

## Fix setup and start

| Message | Fix |
|---|---|
| `--version is required` | Pass `--version X.Y.Z`, or `edge`. |
| `--domain: api.example.com is the placeholder` | Use your own hostname. |
| `could not detect this machine's address; pass --private-ip` | Pass the address your hosts reach this machine on. |
| `run setup.sh (it sets PLATINUM_VERSION)` | Run `setup.sh` before `docker compose`. |
| `refusing to start: ADMIN_TOKEN is unset` or `is a published placeholder` | Set a real `ADMIN_TOKEN` in `.env`: `openssl rand -hex 32`. |
| `refusing to start: EDGE_HMAC_SECRET is … but PT_PRODUCTION=1` | Set a real `EDGE_HMAC_SECRET` in `.env`. |
| `migrate` exits with an error | Read `docker compose logs migrate`, fix the cause, then run `docker compose up -d`. The server starts only after `migrate` succeeds. |
| Database authentication fails | `POSTGRES_PASSWORD` changed after the database was made, often by `setup.sh --force`. Put back the old value from your `.env` backup. |
| Caddy cannot bind `:80` or `:443` | Another process holds the port. Find it with `sudo ss -ltnp 'sport = :80'`. |
| `cannot pull the images at …` | The tag does not exist, or this machine cannot reach the registry. Check `--version`. |

## Fix a host install

| Message | Fix |
|---|---|
| `/dev/kvm not present` | Turn on VT-x or AMD-V in the firmware. See [Hardware](hardware.md). |
| `needs apt (Ubuntu/Debian)` | Install on Ubuntu 24.04 or 26.04. |
| `[install] no region` | Mint the token with a `region`, or pass the region after the API URL. |
| `403` from `/install.sh`, body `forbidden: valid host bootstrap token required` | The token is wrong, expired or already used. Mint a new one. |
| `FATAL: edge-proxy is not active and listening on :80` | Another service holds `:80`, or the unit crashed. Read `journalctl -u platinum-edge-proxy`, free the port, then run the command again. |
| `FAILED: could not provision the rootless build user` | Read the error above it. The install stopped before the reboot. Fix the cause, often a data volume that did not mount, then run the command again. |
| `error: could not mount /var/platinum/data` | Fix the `/etc/fstab` line for `/var/platinum/data`, then run the command again. |

## Fix a host that does not come back after the reboot

The installer reboots the host to apply the kernel settings. A bare-metal server can take several minutes to come back. Wait before you act.

If it stays down, open the provider's console or rescue mode. A boot that stops at an emergency shell usually points at the data volume's line in `/etc/fstab`. The installer adds one of these:

- `LABEL=pt-data /var/platinum/data xfs …`
- `/var/platinum/data.xfs /var/platinum/data xfs loop,…`

```bash
# from rescue, with the OS disk mounted at /mnt
grep ' /var/platinum/data ' /mnt/etc/fstab
blkid -L pt-data
```

Fix the line, or comment it out to boot and repair from the running system. Then run the host command again.

## Fix a host that never becomes ready

A new host stays in `verifying` until its self-test passes. The test runs when the agent starts.

```bash
sudo journalctl -u platinum-host-agent -b | grep self-test
# [host-agent] self-test FAILED: <reason> — staying in 'verifying' state; …
```

Fix the reason it names, then run `sudo systemctl restart platinum-host-agent`.

| Symptom | Fix |
|---|---|
| The host never appears | From the host, run `curl -sv https://api.example.com/health`. |
| `hb_age_s` keeps growing | The host cannot reach the API. Check `CONTROL_PLANE_URL` in `/etc/platinum/host.env`. |
| `ready`, but no sandbox is placed on it | The control plane cannot reach `:18048`. The control plane logs `[host-health] CP->…:18048 probe failed`. Check that `PT_PRIVATE_IP` or `PT_CP_ADVERTISE_IP` is the address the control plane connects from. Check that the address after `CP->` is one the control plane can reach; if not, add the right one as the fifth argument of the install command. Then install the host again. |
| `s3: DEGRADED` or `s3: disabled` | See [Check a host](object-storage.md#check-a-host). |

A sandbox stuck in `provisioning` usually means that no host is `ready`.

## Fix memory that is not kept across a stop

A start that returns `restore: disk_only` booted the kept disk. The files are back, and every process is gone. See [Check what a stop kept](../sandboxes-lifecycle.md#check-what-a-stop-kept).

One cause is specific to self-hosting. The installer builds a patched Cloud Hypervisor with `podman`. When that build fails, it logs `patched CH build failed and no cached patched binary — using OFFICIAL cloud-hypervisor`. On such a host, a sandbox that was resumed once loses its memory at the next stop.

```bash
# on the sandbox host
ls -l /var/platinum/data/builds/.ch-fork        # present: the patched binary
sudo grep 'OFFICIAL cloud-hypervisor' /var/log/platinum-install.log
```

Run the host command again to build the patched binary.

## Fix preview URLs

Platinum's error page names a short reason. Any other page came from the app inside the sandbox.

| Reason | Fix |
|---|---|
| `host-format` | The hostname is not `<port>-<sandbox>.<PT_SBX_DOMAIN>`. Check `PT_SBX_DOMAIN` and DNS. |
| `no-such-sandbox` | The sandbox id is wrong, or the sandbox was deleted. If every preview fails, check `DATABASE_URL` in the host's `/etc/platinum/edge-proxy.env`. |
| `port-not-exposed` | Expose the port first. |
| `token-required` | The port is private. Use the full URL with its token. |
| `bad-token` | Expose the port again for a fresh URL. If every token fails, `EDGE_HMAC_SECRET` differs between the control plane and the host. |
| `peer-not-trusted` | The request reached a host's `:80` from an address not in `EDGE_TRUSTED_PEERS`. |
| `route-lookup-unavailable` (503) | The host's edge proxy cannot reach Postgres in time. Check the host's access to `:5432`. |
| TLS or DNS error | `dig +short 8080-x.sbx.example.com` must return the control plane. See [Domains & TLS](domains-tls.md). |

An app's own `404` usually means that it listens on `127.0.0.1`. Bind it to `0.0.0.0`.

## Fix sign-in and email

| Symptom | Fix |
|---|---|
| No email arrives | With no provider, the log shows `[email] no provider configured` and nothing is sent. Set `RESEND_API_KEY` or `MAILTRAP_API_TOKEN`. |
| Sign-up refused | `PT_SIGNUP_MODE` is `invite-only` or `closed`. Use an address in `PT_ADMIN_EMAILS`, or invite it. |
| Signed in, but not a platform admin | The address is not verified yet. See [Confirm an address without email](console.md#confirm-an-address-without-email). |
| `403 forbidden` on admin calls | Your address is not in `PT_ADMIN_IP_ALLOWLIST`. |
