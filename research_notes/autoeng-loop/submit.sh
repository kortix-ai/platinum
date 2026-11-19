#!/bin/sh
# Submit a candidate to the eval: build the host-agent of a git ref on the bench
# CP and queue it for rating (rate.py). Any producer can call this: a human, the
# Codex proposer, an agent swarm, a CI job.
#
#   sh submit.sh <git-ref> [--id ID] [--producer NAME] [--pr N] [--profile default|max]
#                [--base auto|prod|<git-ref>] [--guest] [--note TEXT] [KEY=VALUE ...]
#
# KEY=VALUE pairs are host-agent env for the candidate arm only (feature flags).
# --base auto (default): the baseline arm runs the ref's merge-base with gh/main,
# so the score is the change alone. --base prod: prod's agent, so the score is
# "how much faster than what prod runs" (the change plus its base's drift).
# --guest: also a guest-side candidate. The ref's /sbin/pt-init (from its
# template-from-docker.sh) and a static invm-agent are written into the twin's
# template for the candidate arm, and the base's for the baseline arm.
# Run from a checkout that can see the ref (fetch it first).
set -eu
CP=root@78.232.61.137
KEY=${BENCH_SSH_KEY:-$HOME/.ssh/pt_bench_ed25519}
REF=$1; shift
SHA=$(git rev-parse --verify "$REF^{commit}")
ID=""; PRODUCER=${USER:-human}; PR=null; PROFILE=default; NOTE=""; ENV=""; BASE=auto; GUEST=0
while [ $# -gt 0 ]; do
  case "$1" in
    --id) ID=$2; shift 2;;
    --producer) PRODUCER=$2; shift 2;;
    --pr) PR=$2; shift 2;;
    --profile) PROFILE=$2; shift 2;;
    --note) NOTE=$2; shift 2;;
    --base) BASE=$2; shift 2;;
    --guest) GUEST=1; shift;;
    *=*) ENV="$ENV $1"; shift;;
    *) echo "unknown arg $1" >&2; exit 2;;
  esac
done
case "$BASE" in
  prod) BSHA="";;
  auto) BSHA=$(git merge-base "$SHA" gh/main);;
  *) BSHA=$(git rev-parse --verify "$BASE^{commit}");;
esac
[ "$BSHA" = "$SHA" ] && { echo "base == candidate ($SHA): nothing to rate" >&2; exit 2; }
[ -n "$ID" ] || ID=$(printf '%s-%s' "$(echo "$REF" | tr 'A-Z/' 'a-z-' | tr -cd 'a-z0-9.-' | cut -c1-40)" "$(echo "$SHA" | cut -c1-7)")
SPEC=$(python3 - "$ID" "$REF" "$SHA" "$PRODUCER" "$PR" "$PROFILE" "$NOTE" "$BSHA" "$GUEST" $ENV <<'PY'
import json, sys
i, ref, sha, prod, pr, prof, note, bsha, guest, *env = sys.argv[1:]
spec = {"id": i, "ref": ref, "sha": sha, "producer": prod, "pr": None if pr == "null" else int(pr),
        "profile": prof, "note": note or None, "binary": f"/root/cand/{i}/host-agent",
        "env": dict(kv.split("=", 1) for kv in env)}
if bsha:
    spec.update(base_sha=bsha, base_binary=f"/root/cand/{i}/base")
if guest == "1":
    ov = lambda d: {"/sbin/pt-init": f"/root/cand/{i}/{d}/pt-init", "/usr/local/bin/invm-agent": f"/root/cand/{i}/{d}/invm-agent"}
    spec["template_overlay"] = ov("guest")
    if bsha:
        spec["base_template_overlay"] = ov("guest-base")
print(json.dumps(spec))
PY
)
echo "building $REF ($SHA) as candidate $ID on the bench CP"
git archive "$SHA" hosts/host-agent | gzip -1 | ssh -i "$KEY" -o BatchMode=yes "$CP" "set -e
rm -rf /root/cand/$ID && mkdir -p /root/cand/$ID/src && tar -xzf - -C /root/cand/$ID/src
cd /root/cand/$ID/src/hosts/host-agent && GOFLAGS=-mod=mod GOTOOLCHAIN=local go build -o /root/cand/$ID/host-agent ./cmd/host-agent
rm -rf /root/cand/$ID/src && echo built"
if [ -n "$BSHA" ]; then
  echo "building base $BSHA"
  git archive "$BSHA" hosts/host-agent | gzip -1 | ssh -i "$KEY" -o BatchMode=yes "$CP" "set -e
mkdir -p /root/cand/$ID/bsrc && tar -xzf - -C /root/cand/$ID/bsrc
cd /root/cand/$ID/bsrc/hosts/host-agent && GOFLAGS=-mod=mod GOTOOLCHAIN=local go build -o /root/cand/$ID/base ./cmd/host-agent
rm -rf /root/cand/$ID/bsrc && echo built-base"
fi
guest_bits() {  # $1 = commit, $2 = dir under /root/cand/$ID
  T=$(mktemp -d)
  git show "$1:infra/scripts/template-from-docker.sh" | awk 'f && $0=="EOF" {exit} f {print} /^cat > "\$WORK\/rfs\/sbin\/pt-init" << .EOF.$/ {f=1}' > "$T/pt-init"
  head -c2 "$T/pt-init" | grep -q '#!' || { echo "no pt-init heredoc in $1's template-from-docker.sh" >&2; rm -rf "$T"; exit 2; }
  scp -q -i "$KEY" "$T/pt-init" "$CP:/root/cand/$ID/$2.pt-init" && rm -rf "$T"
  git archive "$1" hosts/invm-agent | gzip -1 | ssh -i "$KEY" -o BatchMode=yes "$CP" "set -e
mkdir -p /root/cand/$ID/$2 /root/cand/$ID/$2-src && tar -xzf - -C /root/cand/$ID/$2-src && mv /root/cand/$ID/$2.pt-init /root/cand/$ID/$2/pt-init
cd /root/cand/$ID/$2-src/hosts/invm-agent && CGO_ENABLED=0 GOFLAGS=-mod=mod GOTOOLCHAIN=local go build -ldflags='-s -w' -o /root/cand/$ID/$2/invm-agent ./cmd/invm-agent
rm -rf /root/cand/$ID/$2-src && echo built-guest $2 \$(wc -l < /root/cand/$ID/$2/pt-init) pt-init lines"
}
if [ "$GUEST" = 1 ]; then
  guest_bits "$SHA" guest
  [ -n "$BSHA" ] && guest_bits "$BSHA" guest-base
fi
ssh -i "$KEY" -o BatchMode=yes "$CP" "cd /root && go clean -cache"
printf '%s\n' "$SPEC" | ssh -i "$KEY" -o BatchMode=yes "$CP" "set -e
mkdir -p /var/lib/bench-suite/queue && cat > /var/lib/bench-suite/queue/\$(date -u +%Y%m%dT%H%M%S)-$ID.json
cd /opt/bench-suite && python3 rate.py rebuild && echo queued $ID"
