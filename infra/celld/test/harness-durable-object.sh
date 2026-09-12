#!/usr/bin/env bash
# THE MINIMAL HARNESS: does a cell behave like a Durable Object under Platinum?
#
# Everything else in this directory tests celld's STORAGE and PEERING. Nothing
# tested the shape an actual consumer needs. The consumer is a pi-worker session
# (kortix-ai/suna@pi-worker, apps/kortix-worker): a durable transcript per
# session, resumable, served over HTTP, with no filesystem of its own. That maps
# onto a cell exactly — an isolate with private SQLite, hibernated and woken —
# and none of it had ever been exercised through Platinum.
#
# Four things, in the order they build on each other:
#
#   a. INBOUND HTTP reaches the cell at all
#      (preview URL -> CP sandboxProxy -> host edge-proxy -> guest:8080)
#   b. Durable Object state survives ACROSS REQUESTS through that path
#   c. Durable Object state survives a sandbox STOP then START  <- session resume
#   d. the cell can make an OUTBOUND call (an LLM gateway, for pi)
#
# (c) is the one that matters most: it is "a resumed session comes back with its
# conversation", which is the property pi-worker exists to provide.
#
# The worker is infra/celld/testdata/worker — a Counter Durable Object with
# new_sqlite_classes, so its state is real celld storage rather than memory.
#
# ── KNOWN BLOCKER, measured 2026-08-30 ──────────────────────────────────────
# This cannot run against Development, and NOT because of the cell runtime:
# Caddy on the dev control plane has no vhost for the sandbox domain at all —
# no certificate AND no route to the CP's sandboxProxy.
#
# Two independent measurements, both against 151.115.144.133:
#
#   TLS, by SNI:
#     api-dev.platinum.dev        -> subject=CN=api-dev.platinum.dev (valid LE)
#     probe.sbx-dev.platinum.dev  -> tlsv1 alert internal error,
#                                    no peer certificate available
#
#   HTTP, borrowing the API's cert and overriding only the Host header
#   (SNI and Host are independent, so this reaches the listener regardless
#   of the missing sandbox cert):
#     Host: api-dev.platinum.dev            -> 200, 47 bytes, answered by the CP
#     Host: <port>-<id>.eu-west.sbx-dev...  -> 200, `server: Caddy`, EMPTY
#
# The second pair is what settles it. `server: Caddy` on an empty 200 is
# Caddy's default for an unknown vhost — the request never reaches the CP, so
# sandboxProxy never runs. It is not on-demand issuance failing (the first
# reading), and it is not routing inside the CP: matchSandboxHost() even
# tolerates the extra region label the generated URL carries.
#
# The probe hostname in the first pair is NOT a sandbox, which rules out
# anything sandbox- or cell-specific. Every sandbox preview URL on dev is
# unreachable from outside, microVM included.
#
# What it needs: a Caddy vhost for *.<PT_SBX_DOMAIN> on the CP that terminates
# TLS and proxies to the control plane, which is what sandboxProxy.ts documents
# as its front end ("client -> Caddy (:443, *.sbx.<dom>) -> Bun CP").
#
# usage: harness-durable-object.sh <sandbox-id> <preview-url>
set -euo pipefail
SBX="${1:?usage: harness-durable-object.sh <sandbox-id> <preview-url>}"
URL="${2:?usage: harness-durable-object.sh <sandbox-id> <preview-url>}"
API="${PT_API:-https://api-dev.platinum.dev}"
: "${ADMIN_TOKEN:?ADMIN_TOKEN must be set}"
CELL="${PT_HARNESS_CELL:-harness}"
FAILED=0
pass() { echo "  ok   $1"; }
fail() { echo "  FAIL $1"; echo "     $2"; FAILED=1; }
api() { curl -s -m 60 -H "Authorization: Bearer $ADMIN_TOKEN" "$@"; }
n_of() { curl -s -m 20 "$URL/$1?c=$CELL" | sed -n 's/.*"n":\([0-9]*\).*/\1/p'; }

echo "── cell durable-object harness ($SBX)"

# (a) inbound. Retried: the guest is up before celld has finished loading its
# deployment, and a cold isolate is a first-request cost, not a failure.
got=""
for _ in $(seq 1 15); do got="$(n_of '' || true)"; [ -n "$got" ] && break; sleep 4; done
[ -n "$got" ] && pass "inbound HTTP reaches the cell (n=$got)" \
             || { fail "inbound" "no JSON from $URL — preview TLS/routing, see the header"; exit 1; }

# (b) state across requests. Three increments must be visible to the fourth
# read, which only holds if the DO is the SAME object across requests.
base="$(n_of '')"
for _ in 1 2 3; do n_of inc >/dev/null; done
after="$(n_of '')"
[ "$after" = "$((base + 3))" ] \
  && pass "durable state survives across requests ($base -> $after)" \
  || fail "state across requests" "expected $((base + 3)), got $after"

# (c) THE ONE THAT MATTERS: state survives stop/start = session resume.
api -X POST "$API/v1/sandboxes/$SBX/stop" >/dev/null || true
for _ in $(seq 1 30); do
  s="$(api "$API/v1/sandboxes/$SBX" | sed -n 's/.*"state":"\([a-z-]*\)".*/\1/p')"
  [ "$s" = stopped ] && break; sleep 4
done
api -X POST "$API/v1/sandboxes/$SBX/start" >/dev/null || true
for _ in $(seq 1 45); do
  s="$(api "$API/v1/sandboxes/$SBX" | sed -n 's/.*"state":"\([a-z-]*\)".*/\1/p')"
  [ "$s" = running ] && break; sleep 4
done
resumed=""
for _ in $(seq 1 20); do resumed="$(n_of '' || true)"; [ -n "$resumed" ] && break; sleep 5; done
[ "$resumed" = "$after" ] \
  && pass "state survives stop/start — a resumed session keeps its conversation ($resumed)" \
  || fail "session resume" "before stop=$after, after start=${resumed:-<unreachable>}"

exit $FAILED
