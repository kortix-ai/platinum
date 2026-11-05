# Vendor accounts

`.env.vendors` holds the console logins of the accounts Platinum hosts are bought from: OVH EU, OVH US and Hetzner Robot. Every value is dotenvx ciphertext.

- This file is **not** a runtime profile. `infra/deploy-bundle.sh` renders only `apps/api/.env.<lane>` onto control-plane nodes. Console passwords never reach a host.
- Read a value: `dotenvx get HETZNER_ROBOT_EMAIL -f infra/vendors/.env.vendors`. The private key is `DOTENV_PRIVATE_KEY_VENDORS` in `infra/vendors/.env.keys` (gitignored), or in Dotenv Armor (team `kortix`) once pushed with `dotenvx armor push -f infra/vendors/.env.vendors --team kortix`.
- Add or change a value: `dotenvx set NAME value -f infra/vendors/.env.vendors`, then commit the ciphertext.

Keys: `OVH_EU_*` and `OVH_US_*` (`MANAGER_URL`, `ACCOUNT_EMAIL`, `NIC_HANDLE`, `PASSWORD`), `HETZNER_ROBOT_*` (`URL`, `EMAIL`, `PASSWORD`).

Buying stays manual: order in the vendor console, then onboard the host with one command from the admin page ("add host · mint bootstrap token" → `infra/scripts/host-install.sh`). The admin Capacity page and `GET /internal/admin/capacity-plan.json` say how many hosts of which shape to buy.
