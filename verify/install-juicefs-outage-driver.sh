#!/usr/bin/env bash
# Explicit operator installation for the Development outage harness. Never run
# from host-install or a rollout: this test capability is intentionally opt-in.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo 'requires root' >&2; exit 2; }
src=${1:?usage: install-juicefs-outage-driver.sh REPO_ROOT}
test -f "$src/verify/juicefs-outage-driver.py" && test ! -L "$src/verify/juicefs-outage-driver.py" || exit 2
install -d -m 0700 -o root -g root /opt/platinum/verify /var/lib/platinum/juicefs-outage
# A new active manifest must not replace the executable a live rollback timer
# will invoke.  Treat malformed state as active rather than guessing.
python3 - <<'PY'
import json
from pathlib import Path

root = Path('/var/lib/platinum/juicefs-outage')
terminal = {'rolled_back', 'rolled_back_before_activation'}
for path in root.glob('*.json'):
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
    except Exception:
        raise SystemExit(f'refusing install: invalid outage state {path}')
    if data.get('status') not in terminal:
        raise SystemExit(f'refusing install: nonterminal outage state {path.name}')
PY
digest=$(sha256sum "$src/verify/juicefs-outage-driver.py" | awk '{print $1}')
case "$digest" in (*[!0-9a-f]*|'') exit 2;; esac
target=/opt/platinum/verify/juicefs-outage-driver-"$digest".py
python3 - "$src/verify/juicefs-outage-driver.py" "$target" "$digest" <<'PY'
import hashlib, json, os, stat, sys, tempfile
from pathlib import Path

source, target, digest = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
directory = target.parent
payload = source.read_bytes()
if hashlib.sha256(payload).hexdigest() != digest:
    raise SystemExit('source digest changed during outage-driver install')

def fsync_dir() -> None:
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try: os.fsync(fd)
    finally: os.close(fd)

def write_all(fd: int, payload: bytes) -> None:
    offset = 0
    while offset < len(payload):
        written = os.write(fd, payload[offset:])
        if written <= 0:
            raise OSError('short immutable outage-driver write')
        offset += written

try:
    # O_EXCL makes the content-addressed target immutable: an existing path is
    # verified and reused, never overwritten by an installer race.
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o700)
except FileExistsError:
    st = os.stat(target, follow_symlinks=False)
    if not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_gid != 0 or (st.st_mode & 0o777) != 0o700 or hashlib.sha256(target.read_bytes()).hexdigest() != digest:
        raise SystemExit('existing content-addressed outage driver is not the verified immutable executable')
else:
    try:
        write_all(fd, payload)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.chown(target, 0, 0)
    os.chmod(target, 0o700)
    fsync_dir()

active = directory / 'juicefs-outage-driver.active.json'
tmp_fd, tmp_name = tempfile.mkstemp(prefix='.juicefs-outage-active.', dir=directory)
try:
    os.fchmod(tmp_fd, 0o600)
    write_all(tmp_fd, (json.dumps({'path': str(target), 'sha256': digest}, sort_keys=True) + '\n').encode())
    os.fsync(tmp_fd)
finally:
    os.close(tmp_fd)
os.chown(tmp_name, 0, 0)
os.replace(tmp_name, active)
fsync_dir()
st = os.stat(active, follow_symlinks=False)
if not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_gid != 0 or (st.st_mode & 0o777) != 0o600:
    raise SystemExit('active outage-driver manifest is not root-only durable state')
PY
