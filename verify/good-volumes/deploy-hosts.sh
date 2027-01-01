#!/usr/bin/env bash
# Build the branch's host binaries and roll them onto the rig hosts.
# Binaries only: host.env was re-homed once by hand (see RIG.md).
#   usage: ./deploy-hosts.sh [--no-template] [host...]
# Default hosts: allen-metal and em-trusting-jang over tailscale.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
key="${GV_SSH_KEY:-$HOME/.ssh/id_ed25519}"
template=1
hosts=()
for a in "$@"; do
  case "$a" in
    --no-template) template=0 ;;
    *) hosts+=("$a") ;;
  esac
done
[ ${#hosts[@]} -gt 0 ] || hosts=(100.85.91.114 100.84.113.65)

out="$(mktemp -d)"
sha="$(git -C "$root" rev-parse --short HEAD)"
dirty="$(git -C "$root" status --porcelain -- hosts | head -1)"
[ -n "$dirty" ] && sha="$sha-dirty"

(cd "$root/hosts/host-agent" && GOOS=linux GOARCH=amd64 CGO_ENABLED=0 \
  go build -ldflags "-X main.agentVersion=git:$sha" -o "$out/host-agent" ./cmd/host-agent)
(cd "$root/hosts/invm-agent" && GOOS=linux GOARCH=amd64 CGO_ENABLED=0 \
  go build -ldflags "-s -w" -o "$out/invm-agent" ./cmd/invm-agent)
if [ -z "${GV_SKIP_VOLFS:-}" ]; then
  "$root/hosts/host-agent/cmd/pt-volfs/build.sh" "$out/pt-volfs" >/dev/null
fi
echo "built git:$sha"

for h in "${hosts[@]}"; do
  scp -q -i "$key" "$out"/* "$here/host-mktemplate.sh" "ubuntu@$h:/tmp/"
  ssh -i "$key" "ubuntu@$h" "set -e
    sudo install -m 0755 /tmp/host-agent /usr/local/bin/host-agent.new
    sudo mv /usr/local/bin/host-agent.new /usr/local/bin/host-agent
    [ -f /tmp/pt-volfs ] && sudo install -m 0755 /tmp/pt-volfs /usr/local/bin/pt-volfs
    sudo install -m 0755 /tmp/invm-agent /var/platinum/data/builds/invm-agent
    [ $template = 1 ] && sudo bash /tmp/host-mktemplate.sh 8G >/dev/null
    sudo systemctl restart platinum-host-agent
    for i in \$(seq 1 20); do systemctl is-active -q platinum-host-agent && break; sleep 1; done
    echo \"$h: \$(systemctl is-active platinum-host-agent) \$(pgrep -c cloud-hyperviso || true) vms\""
done
rm -rf "$out"
