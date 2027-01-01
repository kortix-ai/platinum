#!/usr/bin/env bash
# M6 (supply chain): what installs Cloud Hypervisor onto a host is pinned.
#
#   infra/ch/install.sh           upstream release downloads -> /usr/local/bin as
#                                 root (+ CAP_NET_ADMIN). Used to install whatever
#                                 bytes the URL returned.
#   infra/ch/build-patched-ch.sh  the fleet's CH. Used to build whatever the fork
#                                 BRANCH pointed at, in whatever `rust:latest` was
#                                 that day (Docker Hub re-pushed it 2026-10-21,
#                                 three days after the fleet binary was built).
#
# Nothing here downloads or builds anything: curl, mv, docker and friends are
# stubs, and every refusal must happen before the first install step.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
INSTALL="$REPO/infra/ch/install.sh"
BUILD="$REPO/infra/ch/build-patched-ch.sh"
FAILED=0
pass() { echo "  ok   $1"; }
fail() { echo "  FAIL $1"; echo "     $2"; FAILED=1; }

T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"
# id: the installer insists on root. curl: writes a fake asset named after its
# URL and counts calls. mv/install/setcap/docker/podman: any call means the
# script got past the point where it must have refused.
cat > "$T/bin/id" <<'SH'
#!/usr/bin/env bash
echo 0
SH
cat > "$T/bin/curl" <<'SH'
#!/usr/bin/env bash
out=''; url=''
while [ "$#" -gt 0 ]; do
  case "$1" in -o) out="$2"; shift 2 ;; http*) url="$1"; shift ;; *) shift ;; esac
done
echo x >> "$PT_TEST_CURLS"
printf 'fake asset %s\n' "$url" > "$out"
SH
for b in mv install setcap docker podman cargo; do
  printf '#!/usr/bin/env bash\necho "%s $*" >> "$PT_TEST_REACHED"\nexit 97\n' "$b" > "$T/bin/$b"
done
chmod +x "$T/bin/"*
export PT_TEST_CURLS="$T/curls" PT_TEST_REACHED="$T/reached"
reset() { : > "$PT_TEST_CURLS"; : > "$PT_TEST_REACHED"; }
curls() { wc -l < "$PT_TEST_CURLS" | tr -d ' '; }
run_install() { set +e; env PATH="$T/bin:$PATH" "$@" bash "$INSTALL" > "$T/out" 2>&1; rc=$?; set -e; }
fake_sha() { printf 'fake asset %s\n' "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/$1/$2" | sha256sum | cut -c1-64; }

echo "── infra/ch/install.sh verifies the upstream downloads"
reset; run_install
if [ "$rc" = 2 ] && grep -q 'refusing to install' "$T/out" && [ ! -s "$PT_TEST_REACHED" ]; then
  pass "a download that is not the pinned v52.0 asset is refused before anything is installed"
else
  fail "tampered download" "rc=$rc, reached: $(tr '\n' ';' < "$PT_TEST_REACHED"), out: $(tail -2 "$T/out" | tr '\n' ' ')"
fi
grep -q 'pinned 829af01ff075bb96c4f183905134c453a88d68cbabdc6b87df21098842581ee9' "$T/out" \
  && pass "the v52.0 cloud-hypervisor-static pin is the one enforced" \
  || fail "pin" "expected the v52.0 cloud-hypervisor-static digest in the refusal: $(tail -1 "$T/out")"

reset; run_install CH_VERSION=v99.0
if [ "$rc" = 2 ] && grep -q 'no pinned sha256' "$T/out" && [ "$(curls)" = 0 ]; then
  pass "a version with no pin is refused before downloading"
else
  fail "unpinned version" "rc=$rc curls=$(curls): $(tail -1 "$T/out")"
fi

# With the digests of the (fake) assets supplied, verification passes and the
# script goes on to install — so the checksum, not something else, was the gate.
reset; run_install CH_VERSION=v99.0 CH_SHA256="$(fake_sha v99.0 cloud-hypervisor-static)" CH_REMOTE_SHA256="$(fake_sha v99.0 ch-remote-static)"
if [ "$rc" = 97 ] && grep -q '^mv cloud-hypervisor ch-remote' "$PT_TEST_REACHED"; then
  pass "matching digests (CH_SHA256 / CH_REMOTE_SHA256) proceed to the install"
else
  fail "matching digests" "rc=$rc reached=$(tr '\n' ';' < "$PT_TEST_REACHED"): $(tail -1 "$T/out")"
fi
reset; run_install CH_VERSION=v99.0 CH_SHA256="$(fake_sha v99.0 cloud-hypervisor-static)" CH_REMOTE_SHA256=0000000000000000000000000000000000000000000000000000000000000000
if [ "$rc" = 2 ] && grep -q '^\[!\] ch-remote .*refusing' "$T/out" && [ ! -s "$PT_TEST_REACHED" ]; then
  pass "ch-remote is verified too, not only cloud-hypervisor"
else
  fail "ch-remote" "rc=$rc: $(tail -1 "$T/out")"
fi

echo "── infra/ch/build-patched-ch.sh builds pinned inputs"
grep -Eq '^CH_REF="\$\{CH_REF:-[0-9a-f]{40}\}"$' "$BUILD" \
  && pass "the default fork ref is a commit sha" \
  || fail "default CH_REF" "$(grep -n '^CH_REF=' "$BUILD")"
grep -Eq '^RUST_IMAGE="\$\{RUST_IMAGE:-[^}]*@sha256:[0-9a-f]{64}\}"$' "$BUILD" \
  && pass "the default build image is pinned by digest" \
  || fail "default RUST_IMAGE" "$(grep -n '^RUST_IMAGE=' "$BUILD")"

# A local stand-in for the fork: the commit we pin, then the branch moves on.
FORK="$T/fork"
git init -q "$FORK"
git -C "$FORK" config uploadpack.allowReachableSHA1InWant true   # as GitHub serves
gc() { git -C "$FORK" -c user.email=t@example.com -c user.name=t commit -q --allow-empty -m "$1"; }
gc pinned; PINNED="$(git -C "$FORK" rev-parse HEAD)"
git -C "$FORK" branch -M moving
gc "pushed later"; MOVED="$(git -C "$FORK" rev-parse HEAD)"
run_build() { set +e; env PATH="$T/bin:$PATH" CH_REPO="file://$FORK" WORK="$T/work" RUNTIME=docker "$@" bash "$BUILD" > "$T/out" 2>&1; rc=$?; set -e; }

mkdir -p "$T/work"; touch "$T/work/sentinel"
reset; run_build CH_REF=moving
if [ "$rc" = 2 ] && grep -q 'must be a full 40-hex commit' "$T/out" && [ -e "$T/work/sentinel" ]; then
  pass "a branch name is refused, before the work tree is touched"
else
  fail "branch ref" "rc=$rc: $(grep -m1 -E '\[!\]|Fetching|Cloning' "$T/out")"
fi

reset; run_build CH_REF="$PINNED" RUST_IMAGE=docker.io/library/rust:latest
if [ "$rc" = 2 ] && grep -q 'pinned by digest' "$T/out" && [ ! -s "$PT_TEST_REACHED" ]; then
  pass "a tag-only RUST_IMAGE (rust:latest) is refused"
else
  fail "tag image" "rc=$rc: $(grep -m1 -E '\[!\]' "$T/out")"
fi

# The pinned commit is what gets built even after the branch moved. The fake
# fork carries none of the patch markers, so the hard gates stop the script
# right after checkout — before any build runtime is invoked.
reset; run_build CH_REF="$PINNED"
head="$(git -C "$T/work" rev-parse HEAD 2>/dev/null || echo none)"
if [ "$head" = "$PINNED" ] && [ "$head" != "$MOVED" ] && grep -q 'FATAL' "$T/out" && [ ! -s "$PT_TEST_REACHED" ]; then
  pass "the exact pinned commit is checked out although the branch moved on"
else
  fail "pinned fetch" "rc=$rc head=$head pinned=$PINNED: $(grep -m1 -E '\[!\]' "$T/out")"
fi

echo "── every Cloud Hypervisor release download under infra/ is verified"
while IFS= read -r f; do
  rel="${f#"$REPO/"}"
  grep -q 'sha256sum' "$f" && pass "$rel checks sha256" \
    || fail "$rel" "downloads a cloud-hypervisor release asset without a sha256 check"
done < <(grep -rl --include='*.sh' 'cloud-hypervisor/cloud-hypervisor/releases/download' "$REPO/infra" | grep -v '/infra/test/' | sort)

echo "── nothing under infra/ pipes a download into a shell"
piped="$(grep -rnE --include='*.sh' '\b(curl|wget)\b[^|#]*\|[[:space:]]*(sudo[[:space:]]+)?(ba|z)?sh\b' "$REPO/infra" \
  | grep -v '/infra/test/' | grep -vE ':[0-9]+:[[:space:]]*#' || true)"
[ -z "$piped" ] && pass "no curl|sh / wget|bash" || fail "piped download" "$piped"

[ "$FAILED" = 0 ] && echo "ch-supply-pins: pass" || { echo "ch-supply-pins: FAIL"; exit 1; }
