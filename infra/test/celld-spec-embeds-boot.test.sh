#!/usr/bin/env bash
# THE CELL TEMPLATE SHIPS THE BOOT SCRIPT IN THE REPO — byte for byte.
# pt-celld.spec.json carries celld-boot.sh as content_b64. Edit the script and
# forget the spec, and every new cell boots the OLD entrypoint (2026-09-05: the
# supervisor fix would have reached no cell at all). This fails until the spec
# is regenerated.
set -u
cd "$(dirname "$0")/.."
python3 - <<'PY'
import json, base64, hashlib, sys
spec = json.load(open('celld/pt-celld.spec.json'))
steps = [s for s in spec['steps'] if s.get('op') == 'copy' and s.get('dst') == '/usr/local/bin/celld-boot']
if len(steps) != 1:
    print(f"  FAIL expected one copy step for /usr/local/bin/celld-boot, found {len(steps)}"); sys.exit(1)
emb = base64.b64decode(steps[0]['content_b64']); src = open('celld/celld-boot.sh', 'rb').read()
if emb != src:
    print(f"  FAIL pt-celld.spec.json embeds celld-boot sha {hashlib.sha256(emb).hexdigest()[:12]}, the file is {hashlib.sha256(src).hexdigest()[:12]} — regenerate content_b64"); sys.exit(1)
print(f"  PASS pt-celld.spec.json embeds celld-boot.sh byte for byte (sha {hashlib.sha256(src).hexdigest()[:12]}, {len(src)} bytes)")
if steps[0].get('mode') != '0755':
    print(f"  FAIL the embedded entrypoint must be executable (mode {steps[0].get('mode')})"); sys.exit(1)
print("  PASS and it is installed executable (0755) at the spec's entrypoint path")
if spec.get('entrypoint') != '/usr/local/bin/celld-boot':
    print(f"  FAIL entrypoint is {spec.get('entrypoint')}"); sys.exit(1)
print("  PASS the spec's entrypoint is that path")
PY
