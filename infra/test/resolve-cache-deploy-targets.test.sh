#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
python3 - <<'PYTHON'
import os, subprocess

def check(lane, ref, mapping, selected, expected):
    env = dict(os.environ, DEPLOY_ENVIRONMENT=lane, DEPLOY_REF=ref, CACHE_NODES=mapping, CACHE_NODE_ID=selected)
    result = subprocess.run(['bash', 'infra/scripts/resolve-cache-deploy-targets.sh'], env=env, capture_output=True, text=True)
    if expected is None:
        assert result.returncode != 0, (lane, ref, mapping, selected, result.stdout)
        assert not result.stdout, result.stdout
    else:
        assert result.returncode == 0, result.stderr
        assert result.stdout == 'targets=' + expected + '\n', result.stdout

mapping = 'a=192.0.2.1 b=192.0.2.2'
for lane, ref in [('Development', 'main'), ('Staging', 'staging'), ('Production', 'prod')]:
    check(lane, 'refs/heads/' + ref, mapping, 'b', '192.0.2.2')
    check(lane, 'refs/heads/' + ref, mapping, '', '192.0.2.1 192.0.2.2')
    for other in ['main', 'staging', 'prod', 'feature']:
        if other != ref: check(lane, 'refs/heads/' + other, mapping, 'a', None)
for mapping, selected in [('', ''), ('a=192.0.2.1', 'unknown'), ('a=192.0.2.1;id', 'a'),
                          ('a=-oProxyCommand=id', 'a'), ('a=ubuntu@192.0.2.1', 'a'),
                          ('a=192.0.2.1 a=192.0.2.2', 'a'), ('a=192.0.2.1 b=192.0.2.1', ''),
                          ('a=192.0.2.1', 'a\ntargets=192.0.2.2')]:
    check('Production', 'refs/heads/prod', mapping, selected, None)
check('Production', 'refs/heads/prod', 'v6=2001:db8::1', 'v6', None)
print('cache deploy target admission: pass')
PYTHON
