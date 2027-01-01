#!/usr/bin/env bash
# CACHE_NODES is a protected Environment variable: node-id=public-ip entries.
# Never accept SSH addresses, usernames or shell fragments from a browser.
set -euo pipefail
case "${DEPLOY_ENVIRONMENT:-}:${DEPLOY_REF:-}" in
  Development:refs/heads/main|Staging:refs/heads/staging|Production:refs/heads/prod) ;;
  *) echo 'environment does not match release branch' >&2; exit 1 ;;
esac
python3 - <<'PYTHON'
import ipaddress, os, re, sys
try:
    entries = os.environ.get('CACHE_NODES', '').split()
    selected = os.environ.get('CACHE_NODE_ID', '')
    valid_id = lambda value: re.fullmatch(r'[A-Za-z0-9_-]{1,128}', value)
    if selected and not valid_id(selected):
        raise ValueError('invalid cache-node ID')
    if not entries:
        raise ValueError('CACHE_NODES must map registered node IDs to public SSH IPs')
    nodes = {}
    for entry in entries:
        node, address = entry.split('=', 1)
        if not valid_id(node) or node in nodes:
            raise ValueError('invalid or duplicate node ID in CACHE_NODES')
        # Canonical literal addresses only; no SSH options, aliases or commands.
        target = str(ipaddress.IPv4Address(address))
        if target in nodes.values():
            raise ValueError('duplicate SSH target in CACHE_NODES')
        nodes[node] = target
    if selected and selected not in nodes:
        raise ValueError('requested node is not configured in this GitHub Environment')
    targets = [nodes[selected]] if selected else list(nodes.values())
    print('targets=' + ' '.join(targets))
except ValueError as error:
    print(str(error), file=sys.stderr)
    sys.exit(1)
PYTHON
