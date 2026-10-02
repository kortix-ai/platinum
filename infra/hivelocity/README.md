# Hivelocity bare-metal install (us-east)

Hivelocity's instant install puts one ext4 root on the whole first NVMe and
leaves the second untouched; there is no custom partitioning in the portal or
API. The layout Platinum wants (docs/host-disk-layout.md, path A) comes from a
**custom iPXE** reload that boots the Ubuntu 24.04 live-server autoinstaller
with our `user-data`. Proven on node 1 (device 20309, OGB1) on 2026-09-16:

```
md0    raid1  63.9G  ext4   /                    (nvme0n1p2 + nvme1n1p2)
md127  raid0  7.3T   xfs    /var/platinum/data   (nvme0n1p3 + nvme1n1p3)  reflink=1
nvme*n1p1     1G     vfat   ESP on both drives, one mounted
```

## Files, served from the US control-plane box at `http://23.227.187.215/pxe/`

| path | what |
| --- | --- |
| `vmlinuz`, `initrd` | extracted from `casper/` of the live-server ISO |
| `ubuntu-24.04.5-live-server-amd64.iso` | fetched by the installer over HTTP (`url=`) |
| `node1/user-data`, `node1/meta-data`, `node1/vendor-data` | the autoinstall seed (`ds=nocloud-net`); `vendor-data` is empty and exists so cloud-init stops retrying a 404 |
| `node1.ipxe` | the script Hivelocity runs; `{metadata_url}` is theirs, substituted per device |

Caddy on that box serves `/var/www` on :80 with the access log in the journal
(`journalctl -u caddy -o cat`), which is how you see the node fetch each file.
A `pxe-report` systemd unit on :8081 receives the installer's step-by-step
reporting (`reporting:` in the seed) at `/var/log/pxe-report.log`.

## Run it

1. Power the device off through the API, then submit the reload. Hivelocity
   refuses a reload on a powered-on device and refuses power calls while one is
   in progress; their automation powers it on for PXE.

   ```sh
   HV=https://core.hivelocity.net/api/v2; K="X-API-KEY: $HV_API_KEY"   # key: Keychain `hivelocity-api-key`
   curl -sS -X POST -H "$K" "$HV/device/<ID>/power?action=shutdown"
   # wait until GET $HV/device/<ID>/power says OFF, then:
   curl -sS -X PUT -H "$K" -H 'Content-Type: application/json' "$HV/bare-metal-devices/<ID>" \
     -d '{"hostname":"pt-us-east-N.platinum.dev","osName":"Custom iPXE","customIPXEScriptURL":"http://23.227.187.215/pxe/nodeN.ipxe","forceReload":true}'
   ```

   Hivelocity fetches the script URL at that moment and stores its CONTENTS; a
   later edit to the script is not picked up until the next PUT.

2. Watch it: the node fetches `node1.ipxe` → `vmlinuz` → `initrd` → the ISO (three
   range requests) → `user-data` in the Caddy log, then the installer POSTs
   steps to the report log. Serial console: the script puts the installer on
   `ttyS1`; whitelist your public IP for IPMI (`POST $HV/device/<ID>/ipmi/whitelist/
   {"custIp": ...}` returns the NAT address to use) and `ipmitool -I lanplus -H
   <nat> -U <user> -E sol activate`. The whitelist is per source IP: if your IP
   changes, IPMI goes dark until you whitelist again.

3. It comes back as `pt-us-east-N` with `ubuntu` (sudo NOPASSWD) and `root`
   holding the platinum key, password login off. Then the one-command
   installer: `curl …/install.sh | sudo bash -s -- <TOKEN> <API_URL> us-east`.

## Lessons from node 1

- The first run had `console=tty0` only and no reporting, so a stall was
  invisible; the SOL showed BIOS and nothing more. Both are in the seed now.
- IPMI `chassis power reset` through the whitelist NAT is acknowledged but
  the box did not visibly reboot on it; the reload window (3 h) and the API's
  own power calls are the reliable path.
- `late-commands` that copy `/home/ubuntu/.ssh/authorized_keys` copy an
  EMPTY file: cloud-init writes that key at first boot, after curtin. Write
  the key literally. A `printf` with `\n` did not survive curtin's quoting;
  one `echo` per line does.
- Legacy BIOS is not required: the box boots UEFI and GPT fine.

Per node: copy `node1.user-data` and `node1.ipxe`, change `addresses`, the
default route, `hostname`, the seed directory in the script, and the report
endpoint path. The bond member names have been the same on every 7452 box.
