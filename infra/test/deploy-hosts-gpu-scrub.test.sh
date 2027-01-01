#!/usr/bin/env bash
# A roll builds the GPU scrub image before it puts the agent that needs it in
# place, only on hosts that use it, and leaves the old agent, on disk too, when
# there is no image to be had. This runs the blocks of the remote script
# deploy-hosts.sh sends.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
mkdir -p "$fixture/repo/infra" "$fixture/repo/dist" "$fixture/bin" "$fixture/host"
cp "$ROOT/infra/deploy-hosts.sh" "$fixture/repo/infra/deploy-hosts.sh"
touch "$fixture/repo/dist/host-agent" "$fixture/repo/dist/invm-agent"
chmod +x "$fixture/repo/dist/host-agent" "$fixture/repo/dist/invm-agent"
printf '%s\n' '#!/usr/bin/env bash' 'printf "%s\n" "ELF 64-bit LSB executable, x86-64"' > "$fixture/bin/file"
printf '%s\n' '#!/usr/bin/env bash' 'exit 0' > "$fixture/bin/rsync"
printf '%s\n' '#!/usr/bin/env bash' "for a in \"\$@\"; do :; done; case \"\$a\" in *'BEGIN gpu-scrub'*) printf '%s' \"\$a\" > '$fixture/remote.sh';; esac; exit 0" > "$fixture/bin/ssh"
chmod +x "$fixture/bin/"*
PATH="$fixture/bin:$PATH" "$fixture/repo/infra/deploy-hosts.sh" test-host >/dev/null 2>&1 || true
remote="$fixture/remote.sh"
[ -s "$remote" ] || fail 'no remote script with the scrub image was sent'
line() { grep -nF -- "$1" "$remote" | cut -d: -f1; }
staged=$(line 'install -m 0755 /tmp/pt-staging/dist/host-agent')
[ "$(wc -w <<<"$staged")" -eq 1 ] || fail "the agent's binary is staged at lines: $staged"
[ "$staged" -lt "$(line 'rm -rf /tmp/pt-staging')" ] || fail 'the new agent is staged after what was sent is removed'
put=$(line '/usr/local/bin/.host-agent.new /usr/local/bin/host-agent')
[ "$(wc -w <<<"$put")" -eq 1 ] || fail "the agent's binary is put in place at lines: $put"
[ "$(line 'END gpu-scrub')" -lt "$put" ] || fail 'the new agent is in place before its image is built'
[ "$put" -lt "$(line 'sudo systemctl restart platinum-host-agent' | head -1)" ] || fail 'the new agent is put in place after the restart'

cat > "$fixture/host/sudo" <<'SH'
#!/usr/bin/env bash
case "$*" in
  "nice -n 19 timeout 1800 bash /opt/platinum/infra/gpu-scrub/build-image.sh --if-used") echo "gpu-scrub: said something"; exit "${BUILD_RC:-0}" ;;
  "install -m 0755 /tmp/pt-staging/dist/host-agent /usr/local/bin/.host-agent.new") cp "$SENT/dist/host-agent" "$HOST_BIN/.host-agent.new" ;;
  "rm -rf /tmp/pt-staging") rm -rf "$SENT" ;;
  "mv -f /usr/local/bin/.host-agent.new /usr/local/bin/host-agent") mv -f "$HOST_BIN/.host-agent.new" "$HOST_BIN/host-agent" ;;
  *) echo "unexpected: sudo $*"; exit 99 ;;
esac
SH
chmod +x "$fixture/host/sudo"
export SENT="$fixture/sent" HOST_BIN="$fixture/host-bin"
{ echo 'set -e'; sed -n '/BEGIN agent-staged/,/END agent-staged/p; /rm -rf \/tmp\/pt-staging/p; /BEGIN gpu-scrub/,/END gpu-scrub/p; /BEGIN agent-binary/,/END agent-binary/p' "$remote"; echo 'echo ROLLED ON'; } > "$fixture/block.sh"
block() { # a roll of a host that runs the old agent, with what was sent to it
  rm -rf "$SENT" "$HOST_BIN"; mkdir -p "$SENT/dist" "$HOST_BIN"; echo old > "$HOST_BIN/host-agent"
  [ -n "${NOT_SENT:-}" ] || echo new > "$SENT/dist/host-agent"
  PATH="$fixture/host:$PATH" bash "$fixture/block.sh" 2>&1
}
runs() { cat "$HOST_BIN/host-agent"; }
rc=0; out="$(block)" || rc=$?
[ "$rc" = 0 ] && [ "$out" = '    gpu-scrub: said something
ROLLED ON' ] || fail "a good build ($rc): $out"
[ "$(runs)" = new ] || fail 'the roll went on and the host still has the old agent'
rc=0; out="$(BUILD_RC=1 block)" || rc=$?
[ "$rc" = 41 ] && grep -q 'GATE FAIL: no GPU scrub image' <<<"$out" && ! grep -q 'ROLLED ON' <<<"$out" || fail "rolled on without an image ($rc): $out"
[ "$(runs)" = old ] || fail 'the new agent is in place without its image'
rc=0; out="$(NOT_SENT=1 block)" || rc=$?
[ "$rc" != 0 ] && ! grep -q 'ROLLED ON' <<<"$out" || fail "rolled on without a new agent: $out"

# --if-used: which hosts build. A host that goes on is stopped by its guest kernel.
used() { # what is on vfio-pci (a class, or nothing); what host.env says
  rm -rf "$fixture/sys"; mkdir -p "$fixture/sys/bus/pci/drivers/vfio-pci/0000:01:00.0"
  [ -z "$1" ] || echo "$1" > "$fixture/sys/bus/pci/drivers/vfio-pci/0000:01:00.0/class"
  printf '%s\n' "$2" > "$fixture/host.env"
  PT_GPU_SYSFS="$fixture/sys" PT_HOST_ENV="$fixture/host.env" bash "$ROOT/infra/gpu-scrub/build-image.sh" --if-used "$fixture/data/builds" 2>&1 || true
}
[ -z "$(used '' 'A=1')" ] || fail 'a host with nothing on vfio-pci'
[ -z "$(used 0x020000 'A=1')" ] || fail 'a host with a NIC on vfio-pci'
grep -q 'the guest kernel here' <<<"$(used 0x030200 'A=1')" || fail 'a GPU host builds nothing'
grep -q 'the guest kernel here' <<<"$(used 0x030200 'PT_GPU_SCRUB_CMD=')" || fail 'an empty PT_GPU_SCRUB_CMD is none'
grep -q 'the guest kernel here' <<<"$(used 0x120000 'GPU_PCIS=01:00.0')" || fail 'a device GPU_PCIS names'
grep -q 'its own PT_GPU_SCRUB_CMD' <<<"$(used 0x030200 'PT_GPU_SCRUB_CMD=/usr/local/sbin/x')" || fail 'a host with its own command'
echo 'deploy-hosts gpu scrub: ok'
