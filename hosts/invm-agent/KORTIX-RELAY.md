# Guest Kortix relay helper

## Image integration

The provider owns `/run/platinum` (root) and injects
`/usr/local/bin/invm-agent`. Never overwrite or chown either provider-owned
path. The image/supervisor root precreates ONLY `/run/platinum/kortix`, owned
by the daemon process user (for example `daemon`), mode 0700, including after
boot recreates `/run`. Leave the parent root-owned. The helper creates no
directories, changes no owners, and requires no root privileges.

A reviewed image may carry a SEPARATE COPY of the binary built from the reviewed
Platinum commit, for example `/opt/kortix/bin/pt-kortix-relay`. Launch that copy
explicitly from the image supervisor as the daemon user, with zero arguments:

```sh
exec /opt/kortix/bin/pt-kortix-relay
```

The basename selects multicall behavior. If the separately installed binary has
a different name, Bash (or another shell supporting `exec -a`) can select it:

```bash
exec -a pt-kortix-relay /opt/kortix/bin/invm-agent
```

A symlink named `pt-kortix-relay` to the separate copy also works. No launch is
added to universal guest init. Do not copy this separate image binary over the
provider-injected agent.

## Build provenance

From `hosts/invm-agent` in a clean checkout of the exact reviewed Platinum
commit, with `REVIEWED_COMMIT` set to that full commit SHA:

```sh
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -buildvcs=true \
  -ldflags="-s -w -X main.agentVersion=${REVIEWED_COMMIT}" \
  -o pt-kortix-relay ./cmd/invm-agent
go version -m ./pt-kortix-relay
sha256sum ./pt-kortix-relay
```

Use the module-pinned Go toolchain. Retain the full reviewed commit, build command,
`go version -m` VCS revision/modified state and binary SHA256 alongside the image
provenance. Require the metadata VCS revision to equal `REVIEWED_COMMIT` and
`vcs.modified=false`; missing metadata is not provenance. Confirm the source
checkout matches that commit and is clean;
stamping `agentVersion` alone does not establish provenance. Report the actual
commit only after PR review, not from this uncommitted worktree. No reviewed
commit or image build is claimed here.

`agentVersion` is the existing build-time variable. The helper accepts NO
arguments, even `--version`: use offline binary metadata/hash and build records,
not a runtime flag. Never rename/execute this binary as the ordinary invm-agent
just to inspect a version; multicall naming is what prevents guest boot setup.

## Socket and lifecycle

The helper binds only `/run/platinum/kortix/relay.sock`, chmods it to 0600, and
forwards opaque bidirectional bytes only to vsock host CID 2, port 18061. The
mode is guest convenience, not sandbox identity or authorization. No preamble,
HTTP parsing, secrets, destination arguments, or environment configuration are
added. All arguments, including `--help` and `--version`, exit 2 before boot
handling.

Eight active connections are admitted; excess connections are closed without
dialing. Dial wait is capped at five seconds. Each read/write operation gets a
rolling 600-second idle deadline, with no total connection lifetime. Clean EOF
propagates as a write half-close so responses can still drain. Errors/timeouts
close both legs. SIGINT/SIGTERM cancel the signal context, close the listener
and active legs, join handlers, remove only the bound socket inode if it still
occupies the path, and exit 0. Cleanup preserves a replacement listener's inode.

Existing entries are never removed at startup, even stale sockets: startup
fails, exits 1, and preserves the entry. SIGKILL/crash cannot perform cleanup;
the stale socket remains and a restart refuses it. An image supervisor must
establish that the old helper is gone before explicitly removing its stale
socket. Never blindly unlink on startup or delete another live listener.

The pinned github.com/mdlayher/vsock v1.2.1 lacks DialContext. The adapter stops
waiting at the deadline, closes late successful dials, and limits outstanding
library calls to eight. A kernel-stalled dial can retain its goroutine until the
library call returns; repeated timeouts cannot grow that set beyond eight.

## Local verification

```sh
CGO_ENABLED=1 GOMAXPROCS=2 go test -race -p 2 ./cmd/invm-agent -run '^TestKortixRelay' -count=1 -v
go test ./...
CGO_ENABLED=1 GOMAXPROCS=2 go test -race -p 2 -count=1 -timeout 18m ./...
go vet ./...
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build ./...
gofmt -l .
```

Fixtures bind real temporary Unix sockets and use injected net.Pipe/loopback
TCP upstreams. Subprocess tests deliver actual SIGTERM/SIGINT to an active
bridge, assert exit 0/client closure/inode removal, and use SIGKILL to prove
stale-inode retention and refusal without replacement. Existing-listener and
replacement-inode tests check noninterference. These checks do not prove a
guest-to-host vsock connection, host identity binding, root-owned image directory
setup, image supervisor wiring, or live control-plane behavior.
