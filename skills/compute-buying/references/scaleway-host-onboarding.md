# Onboard a Scaleway Elastic Metal host

The verified path from a delivered Elastic Metal server to a schedulable Platinum host.
First run end to end: node-7 (EM-I620E-NVME, Dell PowerEdge C6615, nl-ams-2), 2026-11-04,
ordered 01:08 UTC, schedulable 03:40 UTC. Each pitfall below cost time on that run.

## Keys and access

| Secret / object | Where | Use |
|---|---|---|
| `PT_HOST_OPERATOR_SSH_KEY_B64` | `apps/api/.env.prod` (dotenvx) | base64 private half of the operator login key `pt-hosts-operator-2026-11`; log in as `ubuntu` |
| `PT_HOST_OPERATOR_SSH_KEY_ID` | same file | its Scaleway IAM SSH key id (prod project); pass it in `ssh_key_ids` on every OS install |
| `CP_DEPLOY_SSH_KEY` | GitHub secret, write-only | the key `deploy-hosts.yml` uses; its preflight prints the public half a host is missing |
| `PT_MIGRATE_SSH_KEY_B64` | `apps/api/.env.prod` | host-to-host migration key, root only; not a login key |
| `SCW_SECRET_KEY` | `apps/api/.env.staging` | Scaleway user key; it also reaches the prod project `fb547a3d-…` |
| `ADMIN_TOKEN` | `apps/api/.env.prod` | Platinum admin API |

The operator key is installed on node-7 only. Older hosts were installed with `platinum-cp`
and `pt-prod-ci-2026-11`, whose private halves are not in dotenvx.

```bash
cd apps/api
dotenvx get PT_HOST_OPERATOR_SSH_KEY_B64 -f .env.prod | base64 -d > ~/.ssh/pt-hosts-operator
chmod 600 ~/.ssh/pt-hosts-operator
ssh -i ~/.ssh/pt-hosts-operator ubuntu@<public ip>
```

## Steps

1. **OS install** — `POST /baremetal/v1/zones/<zone>/servers/<id>/install` with
   `os_id` Ubuntu 24.04, the `partitioning_schema` of an existing host of the same offer
   (`GET …/servers/<node-6 id>` → `.install.partitioning_schema`: small RAID1 OS, NVMe rest
   free), and `ssh_key_ids` = operator key + `platinum-cp` + `pt-prod-ci-2026-11`.
   It takes 15–22 min.
   **Never send `user_data` (cloud-init).** Two installs with `user_data` went to `error`
   after ~2.5 min and ran nothing; the same body without it completed.
2. **Private Network** — enable the option `Private Network` on the server, attach it to
   `platinum-network` (`POST /baremetal/v3/zones/<zone>/servers/<id>/private-networks`), and
   read the VLAN id and the IPAM IP. Scaleway does not configure the VLAN in the OS. Write
   `/etc/netplan/60-platinum-pn.yaml` (chmod 600) and `netplan apply`:
   ```yaml
   network:
     version: 2
     vlans:
       pn0:
         id: <vlan>          # node-7: 2832
         link: eth0          # the netplan id in 50-cloud-init.yaml, NOT the kernel name (eno12399np0 fails)
         macaddress: "<public NIC mac>"
         addresses: [<ipam ip>/22]
   ```
   Check: `ping 172.16.4.3` (node-1) and `ping 172.16.4.4` (L2 cache) answer in < 1 ms.
3. **Bootstrap token** — `POST /v1/admin/hosts/bootstrap-tokens` with region, zone, pool.
   Single use, 24 h.
4. **install.sh** — run it detached, as root, with the private IP exported:
   ```bash
   curl -fsSL -H "Authorization: Bearer $TOKEN" https://api.platinum.dev/install.sh \
     | PT_INTERNAL_IP=<ipam ip> bash -s -- "$TOKEN" https://api.platinum.dev <region> <zone>
   ```
   (Under `sudo setsid nohup … > /root/pt-install.log`: the script reboots the host.)
   ~6 min of install, then a reboot. **The reboot of a C6615 takes ~15 min.** SSH times out,
   then refuses, until the login prompt. That is normal; do not reinstall.
   Watch the console without SSH: enable the free `Remote Access` option, `POST
   …/servers/<id>/bmc-access {"ip":"<your egress ipv4>"}`, then Redfish
   `POST /redfish/v1/Dell/Managers/iDRAC.Embedded.1/DellLCService/Actions/DellLCService.ExportServerScreenShot`
   returns a JPEG of the screen. The iDRAC serial console (`console com2`) shows nothing.
5. **internal_ip** — `install.sh` before platinum PR "host operator key + onboarding" did not
   write an exported `PT_INTERNAL_IP` to `/etc/platinum/host.env`. The host then registers
   without `internal_ip`, and the CP rejects its :18048 cert (`cert SAN IPs … are not all
   within this host's registered IPs`). If `GET /v1/admin/hosts` shows `internal_ip: null`:
   `echo PT_INTERNAL_IP=<ipam ip> | sudo tee -a /etc/platinum/host.env && sudo systemctl
   restart platinum-host-agent`. The agent logs `vsock cert republished to CP — trusted`.
6. **:18048 allowlist** — once `internal_ip` is set, the CP probes the host on it from its own
   private IP `172.16.4.2`. `setup-vsock-rpc.sh` allows only `PT_CP_IP` (the CP public IP
   51.158.243.127), so `proxy_reachable` stays `false` and nothing is placed. Add the CP
   private IP, live and persisted:
   ```bash
   sudo nft insert rule inet platinum_filter vsock_rpc ip saddr 172.16.4.2 accept
   sudo sed -i 's/^\(\s*\)ip saddr 51.158.243.127 accept$/&\n\1ip saddr 172.16.4.2 accept/' /etc/nftables.conf
   sudo nft -c -f /etc/nftables.conf
   ```
   `proxy_reachable` turns `true` within 30 s. Open item: let `setup-vsock-rpc.sh` take the CP
   private IP so no host needs this by hand.
7. **Regional cache** — `POST /v1/admin/hosts/<host id>/regional-cache {"enabled":true}`.
   It is a per-host admin toggle, off on a new host.
8. **Fleet config** — add the public IP to the Production environment variable `HOSTS`
   (`gh variable set HOSTS --env Production --body "<old list> <ip>"`), so
   `deploy-hosts.yml` rolls the host with the rest.
9. **Verify** with `GET /v1/admin/hosts`: `state` `ready`; `cpu_total` = physical cores × 5
   (node-7: 64 × 5 = 320); `family` equal to the pool (`amd-siena-eu-west`); `internal_ip`
   set; `proxy_reachable` true; `regional_cache_enabled` true; `sealing_state` `trusted`;
   `sandbox_count` above 0 once demand arrives. `GET /internal/admin/capacity-plan.json`:
   pool supply up by the host's RAM × `overcommit.ram_alloc_ratio` (node-7: +566 GB × 1.3).
10. **Org caps** — the sum of `limits.org_overrides` caps must stay at or below region supply
    (see the learnings entry on internal fleets in the suna repo). Raise the org that is
    capped with `PATCH /internal/admin/org-overrides/<org id> {"set":{…}}`.
