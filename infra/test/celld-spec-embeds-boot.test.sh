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
# celld DISABLES idle eviction by default and keeps every cell resident until
# memory pressure. The template must say otherwise, or a cell on the platform
# never hibernates (dev, 2026-09-05: the probe cell's log had 0 evictions over
# a night — only process restarts rebuilt anything) and its celld grows until
# the microVM runs out of memory.
env = {x['key']: x['value'] for x in spec['steps'] if x.get('op') == 'env'}
idle = env.get('CELLD_IDLE_EVICT_S')
if not (idle and idle.isdigit() and 30 <= int(idle) <= 3600):
    print(f"  FAIL CELLD_IDLE_EVICT_S must be set to 30..3600 seconds in the template, got {idle!r} — cells never scale to zero without it"); sys.exit(1)
print(f"  PASS the template enables idle eviction: CELLD_IDLE_EVICT_S={idle}")
# NO RSS CAP. Measured 2026-09-05 on celld 0.3.0 (local node, CELLD_MAX_RSS_MB=110,
# 40 sessions): one `shedding reason="memory"` and the node was WEDGED — /health
# 200 in 3 ms, every cell request hanging (500 after 15 s), for 12+ minutes,
# RSS still above the cap. An OOM-killed celld is restarted by the entrypoint
# in seconds with its state in the bucket; a shed wedge is never noticed. So the
# template must not set the cap until celld sheds without wedging.
if 'CELLD_MAX_RSS_MB' in env:
    print(f"  FAIL CELLD_MAX_RSS_MB={env['CELLD_MAX_RSS_MB']} is set — on celld 0.3.0 a memory shed wedges the node (measured 2026-09-05); an OOM restart recovers, a wedge does not"); sys.exit(1)
print("  PASS and sets no CELLD_MAX_RSS_MB — a memory shed wedges celld 0.3.0; the OOM restart path recovers")
PY
