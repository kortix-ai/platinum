#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
python3 - "$ROOT" <<'PY'
import importlib.util
import io
import os
from pathlib import Path
import subprocess
import sys
from unittest.mock import patch
from contextlib import redirect_stdout

root = Path(sys.argv[1])
def load(name, file):
    spec = importlib.util.spec_from_file_location(name, root / file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

selection = load('selection', 'infra/scripts/select-cp-targets.py')
runtime = load('runtime', 'infra/scripts/cp-runtime-read.py')
configured = 'eu=root@192.0.2.1 us=root@192.0.2.2'
assert selection.select_targets(configured) == configured
assert selection.select_targets(configured, 'us') == 'us=root@192.0.2.2'
for config, alias in [('', ''), (configured, 'root@192.0.2.3'), (configured, 'us eu'),
                      ('us=root@192.0.2.2 us=root@192.0.2.3', 'us'),
                      ('us=-oProxyCommand=bad', 'us'), ('us=root@192.0.2.2;bad', 'us')]:
    try:
        selection.select_targets(config, alias)
    except ValueError:
        pass
    else:
        raise AssertionError('unsafe or ambiguous target accepted')

active = {'DATABASE_URL': 'postgres://app:fixture%40password@regional.example:5433/region?sslmode=verify-full',
          'PT_REGION': 'us-east', 'PT_PUBLIC_API_URL': 'https://us.example', 'PT_SOURCE_VERSION': 'git:0123456789ab'}
with patch.dict(os.environ, {'PGHOST': 'wrong-home.example', 'PGOPTIONS': '-c default_transaction_read_only=off'}):
    env = runtime.database_environment(active)
assert env['PGHOST'] == 'regional.example' and env['PGDATABASE'] == 'region'
assert env['PGPORT'] == '5433' and env['PGPASSWORD'] == 'fixture@password'
assert env['PGSSLMODE'] == 'verify-full' and env['PGSSLROOTCERT'] == 'system'
assert 'default_transaction_read_only=on' in env['PGOPTIONS']
assert 'statement_timeout=15000' in env['PGOPTIONS']
with patch.object(runtime, 'read_runtime', return_value=active), \
     patch.object(runtime.sys, 'stdin') as stdin, \
     patch.object(runtime.subprocess, 'run') as run:
    stdin.read.return_value = 'SELECT 1'
    run.return_value = subprocess.CompletedProcess([], 0, '', '')
    runtime.main('query')
    args, kwargs = run.call_args
    assert 'fixture' not in str(args) and 'postgres://' not in str(args)
    assert kwargs['input'] == 'SELECT 1' and kwargs['env']['PGHOST'] == 'regional.example'
    run.return_value = subprocess.CompletedProcess([], 1, '', 'sensitive query error')
    try:
        runtime.main('query')
    except ValueError as error:
        assert 'sensitive' not in str(error)
    else:
        raise AssertionError('failed database query accepted')
with patch.object(runtime.Path, 'read_text', side_effect=['green', 'DATABASE_URL=runtime-only\0PT_REGION=us-east\0']) as read, \
     patch.object(runtime.subprocess, 'check_output', return_value='42\n') as systemctl:
    assert runtime.read_runtime()['DATABASE_URL'] == 'runtime-only'
    assert 'platinum-control-plane@green' in systemctl.call_args.args[0]
with patch.object(runtime, 'read_runtime', return_value=active):
    output = io.StringIO()
    with redirect_stdout(output):
        runtime.main('metadata')
    assert 'regional.example' not in output.getvalue() and 'password' not in output.getvalue()
print('ok   regional target selection and active-runtime read-only database transport')
PY

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cat > "$TMP/ssh" <<'FAKE'
#!/usr/bin/env bash
set -euo pipefail
target=''
for arg in "$@"; do case "$arg" in root@192.0.2.*) target="$arg";; esac; done
case "${*: -1}" in
  *"'metadata'")
    if [ "$target" = root@192.0.2.1 ]; then
      echo '{"region":"eu-west","origin":"https://eu.example","version":"git:0123456789ab"}'
    else
      echo '{"region":"us-east","origin":"https://us.example","version":"git:0123456789ab"}'
    fi ;;
  *)
    query=$(cat)
    [[ "$query" == *"public_ip = '192.0.2.10'"* ]] || exit 1
    case "${FAKE_OWNER:-us}:$target" in
      none:*) ;;
      both:root@192.0.2.1) echo eu-west ;;
      duplicate:root@192.0.2.2) printf 'us-east\nus-east\n' ;;
      *:root@192.0.2.2|*:root@192.0.2.3) echo us-east ;;
    esac ;;
esac
FAKE
chmod +x "$TMP/ssh"
export SSH_BIN="$TMP/ssh"
export CP_HOSTS='eu=root@192.0.2.1 us=root@192.0.2.2'
owner=$(bash "$ROOT/infra/scripts/resolve-host-cp.sh" 192.0.2.10)
[ "$(printf '%s' "$owner" | jq -r .target)" = root@192.0.2.2 ]
[ "$(printf '%s' "$owner" | jq -r .origin)" = https://us.example ]
for bad in none both duplicate; do
  if FAKE_OWNER="$bad" bash "$ROOT/infra/scripts/resolve-host-cp.sh" 192.0.2.10 >"$TMP/out" 2>&1; then
    echo "accepted invalid regional ownership: $bad" >&2; exit 1
  fi
done
if CP_HOSTS='eu=root@192.0.2.1' bash "$ROOT/infra/scripts/resolve-host-cp.sh" 192.0.2.10 >"$TMP/out" 2>&1; then
  echo 'accepted a US host under an EU-only target selection' >&2; exit 1
fi
CP_HOSTS='us=root@192.0.2.2 us-ha=root@192.0.2.3' \
  bash "$ROOT/infra/scripts/resolve-host-cp.sh" 192.0.2.10 >/dev/null
echo 'ok   regional ownership, wrong-region refusal and shared-database HA listeners'
