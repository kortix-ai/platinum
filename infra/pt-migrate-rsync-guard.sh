#!/bin/sh
# pt-migrate-rsync-guard — the forced command behind the fleet host↔host
# migration SSH key (root's authorized_keys, comment `pt-host-migrate`).
#
# WHY THIS EXISTS. The migration key is ONE shared cluster keypair whose private
# half sits on every sandbox host (host-install.sh step 5b / the one-command
# installer). Its public half is in every peer's /root/.ssh/authorized_keys so a
# draining host can `rsync`-over-ssh a stopped sandbox's rootfs to the peer as
# root (migration.ts → sandbox.transfer in host-agent). `restrict` already blocks
# a pty/forwarding, but the ORIGINAL forced command only checked that the FIRST
# whitespace token of $SSH_ORIGINAL_COMMAND was `rsync` and then
# `exec $SSH_ORIGINAL_COMMAND` verbatim. That accepts ANY rsync argv — including
#   rsync --server --sender -a . /etc/              (read any root file)
#   rsync --server -a . /etc/cron.d/                (write any root file)
# so a single host that could read the shared key had arbitrary root file
# read/write on EVERY peer (any-host → root-on-any-host). This guard confines the
# forced command to exactly the two invocations the real migration path emits and
# nothing else. (rrsync is the upstream equivalent; we ship our own so the probe
# `rsync --version` is also permitted and so there is no runtime rrsync/path
# dependency on the host.)
#
# PERMITTED, and ONLY these:
#   1. `rsync --version`                      — hostSSHUsable() liveness probe
#                                               (host-agent sshProbeArgs).
#   2. `rsync --server <opts…> . <dest>`      — the RECEIVER side of a push
#                                               (host-agent transferRsyncArgs:
#                                               `rsync -a -e ssh … <src> peer:ROOT/`),
#                                               where <dest> resolves under the
#                                               sandbox data root passed as $1.
# Everything else (a shell, --sender/read, --rsh/-e remote-shell smuggling, a
# --daemon, an out-of-tree or `..`-escaping dest, a second path) is refused.
#
# ARG: $1 = confinement root (the sandbox vms dir, e.g. /var/platinum/data/vms).
# The matching dest the sender produces is `${targetPath}/` = `<dataRoot>/vms/`
# (migration.ts builds targetPath=`${tgtRoot}/vms`; host-agent appends a slash).
#
# SECURITY NOTE ON PARSING. We split $SSH_ORIGINAL_COMMAND on whitespace with
# globbing OFF and then exec THOSE tokens directly — the raw string is never fed
# back to a shell, so rsync receives exactly the argv we validated (no re-parse,
# no glob/field-split divergence). The legit commands contain no quoted/space-
# bearing args, so the split is faithful; anything exotic only makes a check fail
# and we refuse. Fail closed.

set -u

refuse() { echo "pt-host-migrate: ${1:-refused}" >&2; exit 1; }

ROOT=${1:-/var/platinum/data/vms}
# Strip a single trailing slash from ROOT for prefix comparisons.
case "$ROOT" in */) ROOT=${ROOT%/};; esac

cmd=${SSH_ORIGINAL_COMMAND:-}
[ -n "$cmd" ] && case "$cmd" in rsync*) : ;; *) refuse "rsync only" ;; esac
[ -n "$cmd" ] || refuse "rsync only"

# Split with NO pathname expansion so a token like '*' or '/etc/*' can never glob.
set -f
# shellcheck disable=SC2086
set -- $cmd
set +f

[ "${1:-}" = rsync ] || refuse "rsync only"

# (1) the liveness probe, matched exactly.
if [ "${2:-}" = --version ] && [ "$#" -eq 2 ]; then
  exec rsync --version
fi

# (2) a receiver-side server push. argv[2] MUST be --server.
[ "${2:-}" = --server ] || refuse "rsync --server only"

# Validate every remaining token. Collect exactly: zero-or-more safe options,
# one '.' source, exactly one destination path under ROOT.
shift 2
dest=""
dot_seen=0
for a in "$@"; do
  case "$a" in
    --sender)
      # A receiver is never the sender. --sender would turn this into an
      # arbitrary root-file READ (`rsync --server --sender … . /etc/shadow`).
      refuse "--sender refused (this key may only receive a push)" ;;
    --daemon|--config|--config=*|--no-detach)
      refuse "daemon mode refused" ;;
    --rsh|--rsh=*)
      refuse "remote-shell option refused" ;;
    -e|-e=*)
      # Bare -e consumes the next arg as a remote shell.
      refuse "remote-shell option refused" ;;
    --keep-dirlinks|--del|--delete|--delete-*|--delete=*|--remove-source-files)
      # --keep-dirlinks makes the receiver follow a symlink it already holds as
      # if it were a directory: push 1 plants `vms/x -> /etc`, push 2 sends a
      # real `x/cron.d/job`, and rsync writes /etc/cron.d/job as root. --delete*
      # lets a push from an empty tree wipe every sandbox in the data root. The
      # real sender (`rsync -a`) emits neither. Both proven on rsync 3.2.7.
      refuse "option refused (follows a planted symlink or deletes peer data): $a" ;;
    --*)
      # Any long option that smuggles a path (--log-file=/x, --partial-dir=/x,
      # --files-from=/x, --copy/compare/link-dest=/x, …) is refused by the
      # "/"-rule below. The real sender emits only flag-style long options.
      case "$a" in *[/]*) refuse "option with an embedded path refused: $a";; esac
      ;;
    -*)
      # A bundled short-flag token. rsync carries its protocol/compat bytes as a
      # `-e` option FUSED into this bundle: `-logDtpre.iLsfxCIvu` means short
      # flags then `-e` + `.<caps>` to end of token. That is the ONLY legitimate
      # way `e` appears here. Any other `e` (or an embedded '/') is a smuggle.
      case "$a" in
        *[/]*) refuse "short option with an embedded path refused: $a" ;;
      esac
      # The flags are the letters before a fused `e` (after it come protocol
      # capability letters, not flags). -K is --keep-dirlinks: refused above.
      rest=${a#-}
      case "${rest%%e*}" in
        *K*) refuse "-K (--keep-dirlinks) refused: $a" ;;
      esac
      # Reject a bundle whose `e` is NOT the fused compat form `e[0-9]*.<caps>$`.
      case "$rest" in
        *e*)
          after=${rest#*e}                      # text after the first 'e'
          digits=${after%%.*}                   # chars before the first '.'
          case "$after" in
            *.*)
              case "$digits" in
                *[!0-9]*) refuse "remote-shell option refused: $a" ;;
              esac
              ;;
            *) refuse "remote-shell option refused: $a" ;;  # 'e' with no fused '.'
          esac
          ;;
      esac
      ;;
    .)
      dot_seen=1 ;;
    *)
      [ -z "$dest" ] || refuse "only one destination path is permitted"
      dest=$a ;;
  esac
done

[ -n "$dest" ] || refuse "no destination path"
# No '..' anywhere, and the dest must be absolute and under ROOT.
case "$dest" in
  *..*) refuse "destination escapes the data root (..): $dest" ;;
esac
case "$dest" in
  /*) : ;;
  *) refuse "destination must be an absolute path under $ROOT: $dest" ;;
esac
# Strip one trailing slash for the comparison; the sender sends `ROOT/`.
d=$dest
case "$d" in */) d=${d%/};; esac
case "$d" in
  "$ROOT"|"$ROOT"/*) : ;;
  *) refuse "destination is outside the data root $ROOT: $dest" ;;
esac

# Validated. exec the ORIGINAL argv so rsync sees exactly what we checked.
set -f
# shellcheck disable=SC2086
set -- $cmd
set +f
exec "$@"
