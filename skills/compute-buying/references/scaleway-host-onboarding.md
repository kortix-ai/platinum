# Onboard a Scaleway Elastic Metal host

The verified path from a delivered Elastic Metal server to a schedulable Platinum host.
First run end to end: node-7 (EM-I620E-NVME, Dell PowerEdge C6615, nl-ams-2), 2026-11-04,
ordered 01:08 UTC, schedulable 03:40 UTC. Each pitfall below cost time on that run.

## Keys and access

| Secret / object | Where | Use |
|---|---|---|
| `PT_HOST_OPERATOR_SSH_KEY_B64` | `apps/api/.env.prod` (dotenvx) | base64 private half of the operator login key `pt-hosts-operator-2026-11`; log in as `ubuntu` |
| `PT_HOST_OPERATOR_SSH_KEY_ID` | same file | its Scaleway IAM SSH key id. **Stale since 2026-11-04:** the key was removed from the prod project (see below). Re-create it for an install and delete it right after |
| `CP_DEPLOY_SSH_KEY` | GitHub secret, write-only | the key `deploy-hosts.yml` uses; its preflight prints the public half a host is missing |
| `PT_MIGRATE_SSH_KEY_B64` | `apps/api/.env.prod` | host-to-host migration key, root only; not a login key |
| `SCW_SECRET_KEY` | `apps/api/.env.staging` | Scaleway user key; it also reaches the prod project `fb547a3d-…` |
| `ADMIN_TOKEN` | `apps/api/.env.prod` | Platinum admin API |

The operator key is installed on node-7 only. `platinum-cp` was retired on 2026-11-04:
it is removed from every box and from Scaleway, so never pass it again. Hosts carry
`pt-prod-ci-2026-11` (CI; `deploy-hosts.yml` needs it) and per-person keys.

**Keep install keys out of the prod project between installs.** The Scaleway Instances in
that project (the EU CP, the CI-runner app instance, kdrive-1) run `scw-fetch-ssh-keys` at boot, which writes
**every** project SSH key into `/root/.ssh/authorized_keys`. A key left in the project
becomes root on the control plane at its next reboot. Re-create the operator key for an
install (`scw iam ssh-key create name=pt-hosts-operator-2026-11 project-id=<prod> public-key="<pub>"`)
and delete it when the install is done.

Its private half sits in `apps/api/.env.prod`, so it is rendered into `/etc/platinum.env`
on both CPs and is readable by anyone holding the prod dotenvx key. Moving it to the
operator's own machine is pending.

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
   free), and `ssh_key_ids` = `pt-prod-ci-2026-11` + the operator key (re-created for this
   install; delete it after). Never `platinum-cp`: retired.
   After the install, list the keys (`sudo ssh-keygen -lf` on root's and ubuntu's
   `authorized_keys`). `SHA256:OPYs…`, `SHA256:n3Tz…` (`cp-deploy`) and `SHA256:xHHJ…`
   (`platinum-cp`) must never appear.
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
   private IP (`172.16.4.2` for `platinum-cp`). The installer now passes the CP's private IPv4s
   (`PT_CP_PRIVATE_IPS`, detected on the CP by `cpPrivateIps.ts`, or set in the CP env) and
   `setup-vsock-rpc.sh` allows each one that is on-link on the host's private interface. Check:
   `sudo nft list chain inet platinum_filter vsock_rpc` lists the CP public IP and `172.16.4.2`.
   On a host installed before that change, add it by hand, live and persisted:
   ```bash
   sudo nft insert rule inet platinum_filter vsock_rpc ip saddr 172.16.4.2 accept
   sudo sed -i 's/^\(\s*\)ip saddr 51.158.243.127 accept$/&\n\1ip saddr 172.16.4.2 accept/' /etc/nftables.conf
   sudo nft -c -f /etc/nftables.conf
   ```
   `proxy_reachable` turns `true` within 30 s. Order matters: configure the Private Network
   (step 2) before `install.sh`, or the on-link check finds no private interface.
7. **Host kernel** — after the reboot, `uname -r` must be the fleet's pinned kernel
   (`6.8.0-88-generic`, `PIN_KVER` in `infra/pin-host-kernel.sh`). Ubuntu removed it from
   the apt archive; before platinum PR "kernel pin from Launchpad" the script then pinned the
   running kernel (node-7: `6.8.0-146-generic`). Such a host is `ready`, reachable and never
   placed on: the scheduler's guest-kernel gate refuses every template built for
   6.8.0-88, and an admin migrate answers `guest-kernel migration refused`. Fix on the host:
   `sudo PIN_KVER=6.8.0-88-generic bash /opt/platinum/infra/pin-host-kernel.sh` (it now
   fetches `linux-{modules,image,modules-extra}-6.8.0-88-generic_6.8.0-88.89` from Launchpad),
   then reboot while the host is empty (~15 min).
   The **guest** kernel is a second, separate file: `/var/platinum/data/templates/_kernel/vmlinux`,
   staged by `install.sh` step 4b. When the CP bundle carries no `vmlinux`, older installers
   staged `uname -r` (6.8.0-146 on node-7), and the CP keeps refusing the host after the host
   kernel is fixed. Check: `sudo bash -c '. /opt/platinum/infra/scripts/kernel-lib.sh;
   pt_guest_kver /var/platinum/data/templates/_kernel/vmlinux'`. Fix, with 0 VMs on the host:
   ```bash
   sudo systemctl stop platinum-host-agent
   sudo PT_GUEST_KVER=6.8.0-88-generic PT_GUEST_KERNEL_RESTAGE=1 \
     bash /opt/platinum/infra/scripts/get-vmlinux.sh /var/platinum/data/templates/_kernel/vmlinux
   sudo systemctl start platinum-host-agent   # self-test names kmod-6.8.0-88-generic-*.sqfs
   ```
   The installer now stages the GRUB-pinned kernel in that fallback.
8. **Regional cache** — `POST /v1/admin/hosts/<host id>/regional-cache {"enabled":true}`.
   It is a per-host admin toggle, off on a new host.
9. **Fleet config and first roll** — add the public IP to the Production environment variable
   `HOSTS` (`gh variable set HOSTS --env Production --body "<old list> <ip>"`), so
   `deploy-hosts.yml` rolls the host with the rest. Then roll the new host once:
   `gh workflow run deploy-hosts.yml --ref prod -f environment=Production -f hosts=<ip>`.
   **`install.sh` alone leaves the host unplaceable.** It does not ship `/usr/local/bin/pt-volfs`,
   so the agent reports `vol_v` 0 (`juicefs_volume_v`, `shared_volume_v` 0 too) and the
   scheduler skips it, although `state` is `ready` and `proxy_reachable` is true. The roll
   installs the volume helper and the rest of the fleet build.
10. **Verify** with `GET /v1/admin/hosts`: `state` `ready`; `cpu_total` = physical cores × 5
   (node-7: 64 × 5 = 320); `family` equal to the pool (`amd-siena-eu-west`); `internal_ip`
   set; `proxy_reachable` true; `regional_cache_enabled` true; `sealing_state` `trusted`; `vol_v`, `juicefs_volume_v`, `shared_volume_v` equal to the other hosts;
   `sandbox_count` above 0 once demand arrives. A new host has no templates and no warm
   snapshots, and the scheduler ranks locality first, so organic placement can take hours.
   Prove placement directly: create a small `pt-base` sandbox, stop it, `POST
   /v1/sandboxes/<id>/migrate {"target_host_id":"<new host id>"}` (admin token; 409 until
   the stop's snapshot is in S3, send it again), start it, run a
   command in it, delete it. Then prove a real Kortix session: `kortix sessions new
   --project <internal project> --wait --json`, move its sandbox (`sandbox_url` names the
   `sbx_…` id) to the host the same way, `kortix sessions chat <id> --prompt 'run uname -r …'`, and
   `kortix sessions rm <id>`. node-7: migrated in 56 s, the agent ran the command and
   answered `6.8.0-88-generic`. Warm snapshots (`metadata.snapshotTemplates`) reach a new
   host minutes after its guest kernel matches; organic placements follow. `GET /internal/admin/capacity-plan.json`:
   pool supply up by the host's RAM × `overcommit.ram_alloc_ratio` (node-7: +566 GB × 1.3).
11. **Org caps** — the sum of `limits.org_overrides` caps must stay at or below region supply
    (see the learnings entry on internal fleets in the suna repo). Raise the org that is
    capped with `PATCH /internal/admin/org-overrides/<org id> {"set":{…}}`.
