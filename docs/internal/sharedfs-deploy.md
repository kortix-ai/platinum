# sharedfs: deploying metad and the client

One binary, `pt-sharedfs`, is both halves of a shared volume:

- `pt-sharedfs metad`: the metadata service, stateless, next to the control plane
  (unit `infra/systemd/platinum-sharedfs-metad.service`).
- `pt-sharedfs mount`: the client. The host agent runs one per volume on every host that serves
  shared volumes (`hosts/host-agent/cmd/host-agent/sharedfs.go`); nobody starts it by hand.

`infra/build-host-binaries.sh` builds it into `dist/pt-sharedfs`, stamped with the same
`git:<sha>` as the host agent (`pt-sharedfs version` prints it; metad logs it at start).

## Shipping a new client to hosts

`infra/deploy-hosts.sh` does it on every roll. Nothing else replaces the binary on a host.

1. Before the agent restart it stages the new binary beside `PT_SHAREDFS_BIN`
   (default `/usr/local/bin/pt-sharedfs`) as `.pt-sharedfs.new`, after running
   `pt-sharedfs version` with it. A binary that does not run there fails the roll
   (`GATE FAIL ... exit 38`) before anything is swapped. Identical bytes are not staged.
2. After the agent restart and every gate pass, it renames the staged file over
   `PT_SHAREDFS_BIN`. Never copy over the file in place: the agent hashes it, and a half-written
   file would be tried as a new client.
3. The agent sees bytes that differ from what each client runs and hands each volume over
   (`sharedfs_handover.go`): a client of the new binary mounts in the volume's other slot, the
   volume daemon moves the guests' sessions onto it, and the old client gets SIGTERM, commits what
   it still holds to metad, and exits. Sandboxes keep their mounts the whole time.
4. The roll waits up to `PT_SHAREDFS_HANDOVER_WAIT_SECONDS` (60) and prints how many volumes moved.
   A failed handover leaves the old client serving and is retried by the agent after 10 minutes,
   so it only warns. Look for it later with
   `journalctl -u platinum-host-agent | grep 'sharedfs: handover of'`.

Do not restart or kill clients to pick up a new binary: an old client can still hold acknowledged
writes that are only in its journal.

## Running metad

`/etc/platinum/sharedfs-metad.env`, mode 0600:

```
SFS_PG_DSN=postgres://...      # the store: schema sharedfs, created by the control plane's migrations
SFS_FILES_TOKEN=...            # equal to the control plane's PT_SHAREDFS_FILES_TOKEN
S3_ACCESS_KEY=... S3_SECRET_KEY=...   # only with -s3-endpoint
METAD_ARGS=-allow <private CIDRs> -files 0.0.0.0:7602 -chunks /var/platinum/sharedfs/chunks
```

Ports: 7600 ops (clients), 7601 chunk HTTP (clients), 7602 file API (the control plane's
`PT_SHAREDFS_FILES_URL`). All private network only; `-allow` filters all three.

Hosts name metad with `PT_SHAREDFS_METAD` in `host.env`, a comma list (`a:7600,b:7600`). A
client's chunk store uses port 7601 on each host of that list, in the same order.

To ship a new metad: install the binary (`install` to a temp name, then `mv -f`), then
`systemctl restart platinum-sharedfs-metad`, one metad at a time. Clients reconnect and resend
unanswered ops with their ids, which metad deduplicates. Ship metad before the clients that need
it.

## Stamp mode: xid to group

A Postgres store records the stamp mode it was written in; metad refuses to serve it in another
mode. `group` is the default. A store written with `SFS_PG_STAMP=xid` is converted once, with no
row rewritten:

```
systemctl stop platinum-sharedfs-metad        # every metad of the store
pt-sharedfs metad-stamp                       # dry run: reports the mode and what it would set
pt-sharedfs metad-stamp -apply
# remove SFS_PG_STAMP from the env, then start every metad again
```

It refuses while any session named `sharedfs-metad` is connected to the database, and holds an
exclusive lock on the store while it runs. It sets the stamp sequence and every partition's head
above every xid stamp in the store, and records `group`. Group to xid is refused.
