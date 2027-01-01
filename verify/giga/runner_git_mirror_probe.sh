#!/bin/bash
# runners.git_mirror_checkout (checks_runners.py), in a runner VM as root: run-job.git.sh ($1)
# under a scratch root against a stand-in runner cache on loopback, then two checkouts made the
# way actions/checkout makes one (git init with the runner's GIT_TEMPLATE_DIR, the remote, the
# token as an extraheader, a depth-1 fetch). Prints key=value lines; exits non-zero with a
# "fail:" line when the git warm cache does not behave as a user's job would need.
set -u
script="$1"
w="$(mktemp -d)"
trap 'kill "$srv" 2>/dev/null; rm -rf "$w"' EXIT
cd "$w" || exit 1
fail() { echo "fail: $*"; exit 1; }
export GIT_AUTHOR_NAME=giga GIT_AUTHOR_EMAIL=giga@example.invalid GIT_COMMITTER_NAME=giga GIT_COMMITTER_EMAIL=giga@example.invalid

# The repository the cache mirrors: two commits, one pack. Another repository on the same forge.
git init -q -b main src && (cd src && for i in $(seq 1 40); do head -c 16384 /dev/urandom | base64 > "f$i"; done \
  && git add . && git commit -qm one && echo two > b && git add b && git commit -qm two && git repack -qad) || fail "source repository"
head="$(git -C src rev-parse HEAD)"
mkdir -p forge/acme && git clone -q --bare src forge/acme/app.git && git clone -q --bare src forge/acme/other.git || fail "forge"

# The stand-in runner cache: /git/v1/manifest and /git/v1/pack/<name>, every request logged with its token header.
mkdir -p cache/git/v1/pack && cp src/.git/objects/pack/pack-*.pack src/.git/objects/pack/pack-*.idx cache/git/v1/pack/
{ echo 'runner-git-mirror 1'
  for f in cache/git/v1/pack/*; do echo "pack $(basename "$f") $(stat -c %s "$f")"; done
  echo "ref $head refs/heads/main"; } > cache/git/v1/manifest
: > req.log
python3 - "$w/cache" "$w/req.log" > port <<'PY' &
import http.server, os, sys
root, log = sys.argv[1], open(sys.argv[2], "a", buffering=1)
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(s):
        p, _, q = s.path.partition("?")
        log.write(f"{p} {q} {s.headers.get('x-ci-git-authorization')}\n")
        f = os.path.join(root, p.lstrip("/"))
        if ".." in p or not os.path.isfile(f):
            s.send_response(404); s.end_headers(); return
        d = open(f, "rb").read()
        s.send_response(200); s.send_header("content-length", str(len(d))); s.end_headers(); s.wfile.write(d)
    def log_message(s, *a): pass
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
print(srv.server_address[1], flush=True)
srv.serve_forever()
PY
srv=$!
for _ in $(seq 1 50); do [ -s port ] && break; sleep 0.1; done
port="$(cat port)"; [ -n "$port" ] || fail "stand-in cache did not start"

# Boot: run-job.sh sources run-job.git.sh with CI_GIT_MIRROR=job. Nothing may be downloaded here.
mkdir -p root/home/runner/actions-runner && : > root/home/runner/actions-runner/.env
RUN_JOB_ROOT="$w/root" CI_GIT_MIRROR=job CI_CACHE_URL="http://127.0.0.1:$port" CI_CACHE_BRIDGE_URL= bash -c ". '$script'" >boot.out 2>&1
tpl="$(sed -n 's/^GIT_TEMPLATE_DIR=//p' root/home/runner/actions-runner/.env)"
[ -n "$tpl" ] && [ -d "$tpl" ] || fail "the runner's .env names no git template: $(tail -c 300 boot.out)"
echo "asked_at_boot=$(wc -l < req.log)"
[ -s req.log ] && fail "the cache was asked at boot: $(head -n 3 req.log)"

export GITHUB_SERVER_URL="file://$w/forge" GITHUB_REPOSITORY=acme/app GITHUB_REPOSITORY_ID=4242
authz="basic $(printf 'x-access-token:ghs_giga' | base64)"
checkout() {   # $1 workspace, $2 remote repository
  mkdir -p "$1" && cd "$1" || return 1
  GIT_TEMPLATE_DIR="$tpl" git init -q . && git remote add origin "$GITHUB_SERVER_URL/$2" \
    && git config --local "http.$GITHUB_SERVER_URL/.extraheader" "AUTHORIZATION: $authz" \
    && git -c protocol.version=2 fetch --no-tags --prune --depth=1 origin "+$head:refs/remotes/origin/main" 2> "$w/$(basename "$1").err"
  local rc=$?; cd "$w"; return $rc
}

# A fetch of another repository, even with a token, asks the cache nothing.
checkout "$w/ws-other" acme/other.git || fail "fetch of another repository: $(tail -c 300 ws-other.err)"
echo "asked_by_other_repo=$(wc -l < req.log)"
[ -s req.log ] && fail "a fetch of another repository asked the cache: $(head -n 3 req.log)"

# The job's own checkout asks for the mirror of its repository id, with its token, and ends self-contained.
t0=$(date +%s%N)
checkout "$w/ws" acme/app.git || fail "the checkout's fetch: $(tail -c 300 ws.err)"
echo "checkout_ms=$(( ($(date +%s%N) - t0) / 1000000 ))"
summary="$(grep -m1 'Git warm cache:' ws.err)"
echo "summary=$summary"
first="$(head -n 1 req.log)"
echo "first_request=${first%% basic*}"
[[ "$summary" =~ Git\ warm\ cache:\ 1\ refs,\ [0-9]+\ packs ]] || fail "the checkout got no mirror: ${summary:-no warm cache line} / $(tail -c 300 ws.err)"
[ "$first" = "/git/v1/manifest wait=8&repo=4242 $authz" ] || fail "the first request was $first"
awk -v a="$authz" '{ if ($3 " " $4 != a) bad = 1 } END { exit bad }' req.log || fail "a request went without the checkout's token"
[ -e ws/.git/objects/info/alternates ] && fail "the checkout still borrows the mirror"
git -C ws fsck --no-progress --connectivity-only >/dev/null 2>&1 || fail "the checkout is not self-contained"
[ "$(git -C ws rev-parse refs/remotes/origin/main)" = "$head" ] || fail "the checkout is not at $head"
echo "requests=$(wc -l < req.log)"
echo ok
