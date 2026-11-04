# Onboard a Scaleway Elastic Metal host

The verified path from a delivered Elastic Metal server to a `ready` Platinum host.
First run: node-7 (EM-I620E-NVME, nl-ams-2), 2026-11-04.

## Keys

- `PT_HOST_OPERATOR_SSH_KEY_B64` (`apps/api/.env.prod`, dotenvx): the base64 private half of
  the operator login key `pt-hosts-operator-2026-11`. Agents and operators use it to log in
  as `ubuntu` on a fresh host.
- `PT_HOST_OPERATOR_SSH_KEY_ID` (same file): its Scaleway IAM SSH key id in the prod project.
  Pass it in `ssh_key_ids` on every OS install.
- `CP_DEPLOY_SSH_KEY` (GitHub secret, write-only): the CI key `deploy-hosts.yml` uses. Its
  public half is the Scaleway key `pt-prod-ci-2026-11`. Install that key on every host too, or
  the `deploy-hosts` preflight refuses the host.
- `PT_MIGRATE_SSH_KEY_B64` is the host-to-host migration key. It is not a login key.

```bash
cd apps/api
dotenvx get PT_HOST_OPERATOR_SSH_KEY_B64 -f .env.prod | base64 -d > ~/.ssh/pt-hosts-operator
chmod 600 ~/.ssh/pt-hosts-operator
```

## Steps

1. **OS install** with `POST /baremetal/v1/zones/<zone>/servers/<id>/install`:
   Ubuntu 24.04, the `partitioning_schema` of an existing host of the same offer
   (`GET .../servers/<node>`, `.install.partitioning_schema`), and `ssh_key_ids` =
   the operator key, `platinum-cp`, and `pt-prod-ci-2026-11`. It takes ~22 min.
   **Never send `user_data` (cloud-init).** On 2026-11-04, two installs with `user_data`
   went to `error` after ~2.5 min. The same install without it completed.
2. **Private Network**: enable the Private Network option on the server, attach it to
   `platinum-network` (`/baremetal/v3/.../private-networks`), and read the VLAN id, MAC and
   IPAM IP. The VLAN interface is not configured by Scaleway. Write it with netplan:
   ```yaml
   # /etc/netplan/60-platinum-pn.yaml (chmod 600)
   network:
     version: 2
     vlans:
       pn0:
         id: <vlan>
         link: <public NIC>
         macaddress: "<pn mac>"
         addresses: [<ipam ip>/22]
   ```
   `netplan apply`, then ping another host's internal IP and the L2 caches.
3. **Bootstrap token**: `POST /v1/admin/hosts/bootstrap-tokens` with region, zone and pool.
   It is single-use and expires after 24 h.
4. **install.sh** over SSH:
   ```bash
   curl -fsSL -H "Authorization: Bearer $TOKEN" https://api.platinum.dev/install.sh \
     | sudo PT_INTERNAL_IP=<ipam ip> bash -s -- "$TOKEN" https://api.platinum.dev <region> <zone>
   ```
   It builds `pt-data` (RAID0 xfs over the free NVMe), sets `nosmt`, and reboots by itself.
   The host agent registers after the reboot.
5. **Fleet config**: add the public IP to the Production environment variable `HOSTS`
   (`gh variable set HOSTS --env Production`), so `deploy-hosts.yml` rolls the host.
6. **Verify** (`GET /v1/admin/hosts`): `state` `ready`, `cpu_total` = physical cores × 5,
   `family` equal to the pool's other hosts, `internal_ip` set, `regional_cache_enabled`
   true, `sandbox_count` above 0 within an hour, and `capacity-plan.json` supply up by
   the host's RAM × `overcommit.ram_alloc_ratio`.
