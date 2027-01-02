# Runbook: re-provision a host with an encrypted data volume

This takes one existing sandbox host from a plaintext data volume to the encrypted layout in
`docs/internal/host-disk-encryption.md`.

**The design.** A volume cannot be encrypted in place without rewriting it under live I/O. A
host's local data is a cache of object storage. So each host is drained, wiped, reinstalled
with `PT_DATA_CRYPT=1`, proven, and rejoined. Do one host at a time per region, and never the
last ready host of a region or pool.

**Status.** Written 2026-12-11 and **not yet executed on any host**. The first run is on a
Development host. Staging and Production follow only when the owner decides.

**Rules that apply throughout.**

- **Writes.** Production and Staging writes (drain, state, delete, `HOSTS` edits, reinstall)
  are the operator's, by the owner's decision for that environment.
- **Rolls.** Never dispatch `deploy-hosts` against a host that is mid-procedure.
- **Moving boxes.** A drain moves sandboxes; it never deletes them. A sandbox is never deleted
  to empty a host, whoever owns it.

## 0. Preconditions (read-only)

On the host:

```bash
ls -l /dev/tpmrm0 && systemd-cryptenroll --tpm2-device=list   # a TPM2, or the host waits for phase 2
grep -m1 -o -w aes /proc/cpuinfo                               # AES-NI
lsblk -o NAME,SIZE,TYPE,FSTYPE,MOUNTPOINT                      # layout A: OS slice + data partitions, or whole-disk RAID1 (layout B)
swapon --show; findmnt /tmp /var/tmp /var/log/journal
```

On the control plane:

- A ready, compatible target host exists. Check with
  `POST /v1/admin/hosts/:id/drain {"dry_run": true}`: `compatible_targets` must not be empty.
- The region has the capacity to absorb this host's sandboxes.

## 1. Stop rolls from reaching it

Remove the host's address from the environment's `HOSTS` variable, which
`deploy-hosts.yml` reads:

```bash
gh variable get HOSTS --env <Environment>
gh variable set HOSTS --env <Environment> --body '<the list without it>'
```

Note the old value, for step 9.

## 2. Drain

```bash
POST /v1/admin/hosts/:id/drain {"mode": "lazy", "reason": "re-provision: encryption at rest"}
```

Use `"mode": "scheduled", "deadline_minutes": N` to give running boxes a maintenance window.
Stopped sandboxes evacuate on their own (reconciler). Running ones move when they stop, or
at the deadline.

Wait until the host holds nothing (the host's sandbox count from `/v1/admin/hosts`, or
`SELECT count(*) FROM sandboxes WHERE host_id = :id AND deleted_at IS NULL AND state IN ('running','stopped')`
read-only).

## 3. Prove nothing unsaved is left

This step is the RPO gate. Do not wipe until it passes. On the host:

- **No vold mount with unsaved writes.** Run `host-diagnostics.yml` with the host, or read
  `journalctl -u platinum-host-agent | grep -E 'vold.mount_stranded|root_volume_unsaved'`.
  `ls /var/platinum/data/vol/mounts/` must hold no mount of a live sandbox, and
  `ls /var/platinum/data/vol/unreadable/` nothing: a mount whose state could not be read is
  kept there for 7 days, and its unsaved writes are nowhere else.
- **No stop snapshot waiting to be pushed:** `ls /var/platinum/data/vms/*/stop-snap 2>/dev/null`
  must be empty.
- **No sharedfs client holding dirty data:** `ls /var/platinum/data/sharedfs/`, and the
  `sharedfs_health` lost ops are 0.

If anything is left, stop here and fix it the way `docs/internal/root-disk-unsaved.md`
describes. Do not delete it.

## 4. (Optional, recommended on the first host per provider) Measure on the real drives

The array is about to be destroyed anyway, so this is the one moment when the benchmark can
run on real NVMe:

First, release every holder of the data volume:

```bash
sudo systemctl stop 'platinum-*' pt-vms.slice pt-builds.slice
findmnt -R /var/platinum/data    # every submount: the pt-builder bind at /var/lib/pt-builder,
                                 # podman overlay mounts, vold and volume mounts, the registry mirror
sudo umount /var/lib/pt-builder 2>/dev/null || true
sudo umount -R /var/platinum/data
findmnt -R /var/platinum/data    # must print nothing now
```

Then run the benchmark:

```bash
sudo REPS=3 RREPS=10 bash /opt/platinum/infra/scripts/data-crypt-bench.sh /root/crypt-bench --device /dev/md/ptdata --destroy
```

`/dev/md/ptdata` is the data array; check its name with `lsblk`. A single-partition host has
the partition itself instead. The script refuses a device that is mounted or held. Copy
`/root/crypt-bench` off the host before step 5. Add the medians to
`host-disk-encryption.md`'s "Measured cost", with the host model, the provider and N.

## 5. Wipe and reinstall the OS

The OS disk itself holds tenant bytes in the clear (`/tmp` build contexts, the journal). A
reinstall that only reformats the data partitions is not enough.

1. Boot the provider's **rescue mode**.
2. Erase both drives whole. A discard alone is not an erase, because NVMe may keep the cells:
   - `nvme sanitize /dev/nvme0 --sanact=2` (block erase) and the same for `/dev/nvme1`, where
     the drive supports sanitize (`nvme id-ctrl /dev/nvme0 -H | grep -i sanitize`);
   - otherwise `nvme format /dev/nvme0n1 --ses=1` (user-data erase), and the same for
     `nvme1n1`;
   - only if neither is supported, `blkdiscard /dev/nvme0n1 && blkdiscard /dev/nvme1n1`, and
     note in the ops log that the drives were discarded, not erased.
3. Reinstall Ubuntu 24.04 with **layout A** from `docs/host-disk-layout.md`: a small RAID1 OS
   slice and free data partitions. Leave the swap partitions in; the installer encrypts them.
   - Scaleway: console or install API, custom partitioning.
   - OVH / Hivelocity / Redfox: their partitioning templates.
4. Rotate this host's credentials. The old OS disk held them in the clear in `host.env` and
   `host-api-key`:
   - revoke the old per-host API key: deleting the old host row in step 8 does it
     (`DELETE /v1/admin/hosts/:id` answers `revoked_api_keys`);
   - give the new install its own S3 credentials (per host where the provider allows).

The reinstalled box comes back with a new host id. The old id file is gone:
`/var/lib/platinum/host-id`, or `/etc/platinum/host-id` on a one-command install.

## 6. Install with the switch on

Get a bootstrap token (`POST /v1/admin/hosts/bootstrap-tokens`), then run either installer
with `PT_DATA_CRYPT=1` in the installer's environment:

```bash
# provider path (infra/scripts/host-install.sh, rsync'd /opt/platinum):
sudo PT_DATA_CRYPT=1 PT_BOOTSTRAP_TOKEN=… PT_API_URL=… PROVIDER_REGION=… … bash /opt/platinum/infra/scripts/host-install.sh
# one-command path (infra/01-bootstrap.sh):
curl -fsSL -H "Authorization: Bearer $TOK" $API/install.sh | sudo PT_DATA_CRYPT=1 bash -s -- $TOK $API [REGION] [ZONE]
```

The installer refuses, with the next step in its message, in these cases:

| what it finds | what to do |
|---|---|
| no TPM2 | wait for phase 2 |
| no hardware AES | a different machine |
| no free data partitions (layout B) | repeat step 5 with layout A |
| a plaintext `pt-data` | repeat step 5; the wipe was skipped |

A refusal before the format touches no disk.

## 7. Prove it, including a reboot

```bash
sudo bash /opt/platinum/infra/scripts/setup-data-crypt.sh check        # every line "ok"
sudo PT_VERIFY_ROLE=sandbox bash /opt/platinum/infra/02-verify.sh       # 7b: "data volume and swap encrypted at rest"
sudo cryptsetup luksDump "$(sudo cryptsetup status ptdata | sed -n 's/^ *device: *//p')" \
  | grep -E 'Keyslots|systemd-tpm2|Flags'   # 1 keyslot, a systemd-tpm2 token, no-read-workqueue
sudo kdump-config show 2>/dev/null | head -3  # absent, or "not ready to kdump" (harden-os turned it off)
sudo reboot
# after boot, with nobody typing anything:
systemctl status systemd-cryptsetup@ptdata --no-pager
sudo bash /opt/platinum/infra/scripts/setup-data-crypt.sh check
systemctl is-active platinum-host-agent
```

On the first host of each provider, also run the locked-volume drill. A host whose TPM stops
unsealing must stay reachable, with its system services up and its agent down:

```bash
sudo systemctl mask systemd-cryptsetup@ptdata.service && sudo reboot
# after boot:
systemctl is-active systemd-logind systemd-resolved systemd-timesyncd   # all "active"
systemctl is-active platinum-host-agent                                 # "inactive" or "failed"
systemctl status platinum-data-os-binds.service --no-pager | grep -i condition   # skipped, not failed
findmnt /tmp; findmnt /var/platinum/data                                # the OS /tmp; no data mount
sudo systemctl unmask systemd-cryptsetup@ptdata.service && sudo reboot
```

All of these must hold before the host rejoins:

- the volume opened at boot unattended;
- `check` passes after the reboot;
- the agent is active and the host reaches `ready` (its self-test passes).

## 8. Rejoin

1. The new host id is `ready`. If the host was cordoned, use `POST /v1/admin/hosts/:id/uncordon`.
2. Delete the old host row: `DELETE /v1/admin/hosts/<old id>`.
3. Watch the first creates and restores on it: the status page, and the host's
   `waitGuestReady` / restore timings against the rest of the fleet.

## 9. Roll scope back

Put the address back into `HOSTS` (step 1). Record in the ops log:

- the host, the provider and the date;
- `setup-data-crypt.sh check` output;
- the step 4 numbers, if taken.

## Undo (one host)

Repeat steps 1–9 without `PT_DATA_CRYPT`. The host returns to the plaintext layout. Nothing
outside the host changes.

## Decommission or return a server (encrypted host)

1. Run steps 1–3.
2. `sudo cryptsetup luksErase --batch-mode /dev/md/ptdata`. This is the crypto-shred: no
   keyslot is left, not even for this TPM.
3. Erase the drives from rescue mode (step 5.2).
4. `DELETE /v1/admin/hosts/:id`. This also revokes the host's API key. Rotate any S3
   credential it held.
5. Phase 2: retiring the host also deletes its key share at the CP.
