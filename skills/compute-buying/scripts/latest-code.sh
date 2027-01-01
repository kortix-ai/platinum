#!/usr/bin/env bash
# Print ONLY the verification code from the newest matching mail in the
# agent@kortix.ai inbox (Gmail connector "Agent@kortix.ai", Kortix Company project).
# Never prints, logs or stores the mail body.
#
#   latest-code.sh <gmail query>       e.g. latest-code.sh 'from:hetzner newer_than:1h'
#
# Exit 0 + the code on stdout; exit 3 when no mail or no code matches.
set -euo pipefail
QUERY="${1:?usage: latest-code.sh '<gmail query, e.g. from:hetzner newer_than:1h>'}"
: "${KORTIX_PROJECT_ID:?set KORTIX_PROJECT_ID to the Kortix Company project id (kortix projects list)}"
export KORTIX_PROJECT_ID
ARGS=$(python3 -I -c 'import json,sys; print(json.dumps({"query": sys.argv[1], "max_results": 5, "verbose": True, "include_payload": True}))' "$QUERY")
kortix connectors call gmail fetch_emails "$ARGS" --account "Agent@kortix.ai" --json 2>/dev/null | python3 -I -c '
import json, re, sys
raw = sys.stdin.read()
try:
    d = json.loads(raw)
except Exception:
    sys.exit("gmail call failed (no JSON)")
def find(o):
    if isinstance(o, dict):
        if "messages" in o and isinstance(o["messages"], list): return o["messages"]
        for v in o.values():
            r = find(v)
            if r is not None: return r
    return None
msgs = find(d) or []
# fetch_emails does not sort by recency: sort on messageTimestamp (ISO 8601).
msgs.sort(key=lambda m: str(m.get("messageTimestamp") or ""), reverse=True)
for m in msgs[:1]:
    text = " ".join(str(m.get(k) or "") for k in ("subject", "messageText"))
    codes = re.findall(r"(?<![\d#])(\d{6})(?!\d)", text)
    if codes:
        print(codes[0]); sys.exit(0)
sys.exit(3)
'
