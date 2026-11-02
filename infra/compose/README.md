# Control plane on Docker Compose

Runs the Platinum control plane (Postgres, migrations, API server, Caddy for TLS,
and optionally an S3-compatible store and the web console) on one machine.
Sandbox hosts are not containers: they need KVM and root, and join with the
installer the server serves at `/install.sh`.

```bash
cd infra/compose
./setup.sh --domain api.example.com --email you@example.com   # writes .env, generates secrets
docker compose up -d --build
docker compose logs migrate        # both migration lanes, then "[migrate] done"
curl https://api.example.com/health
```

- `setup.sh` is safe to re-run: secrets are kept, and `PT_VERSION` is reset to the
  checkout's commit (`git:<12 hex>`). Re-run it after pulling, then
  `docker compose up -d --build`.
- `--private-ip` is the address sandbox hosts reach this box on. Postgres and the
  bundled S3 store are published there; firewall them to your hosts.
- `--sbx-domain` turns on preview URLs, `--console-domain` the web console,
  `--no-s3` drops the bundled store when you bring your own (`PT_S3_*` in `.env`).
- With the bundled store, create the bucket once after the first start:

  ```bash
  docker compose exec s3 sh -c 'echo "s3.bucket.create -name platinum" | weed shell'
  ```

- Every setting is in `env.example`.

## Enrolling a sandbox host

```bash
source .env
curl -s -X POST "$PT_PUBLIC_API_URL/v1/admin/hosts/bootstrap-tokens" \
  -H "Authorization: Bearer $ADMIN_TOKEN"            # prints the install command
```

Run the printed command as root on a fresh Ubuntu 24.04 machine with `/dev/kvm`.
