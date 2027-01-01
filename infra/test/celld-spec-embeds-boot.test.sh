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
# celld-stop is what the host runs before a cell's VM goes down
# (hosts/host-agent/cmd/host-agent/cell_stop.go). Drift here ships a stop path
# nobody reviewed, or none: the host then stops every cell as a crash.
stops = [s for s in spec['steps'] if s.get('op') == 'copy' and s.get('dst') == '/usr/local/bin/celld-stop']
stop_src = open('celld/celld-stop.sh', 'rb').read()
if len(stops) != 1 or base64.b64decode(stops[0]['content_b64']) != stop_src or stops[0].get('mode') != '0755':
    print("  FAIL pt-celld.spec.json must embed celld-stop.sh byte for byte, mode 0755, at /usr/local/bin/celld-stop — regenerate content_b64"); sys.exit(1)
print(f"  PASS and celld-stop.sh too, executable, where the host runs it (sha {hashlib.sha256(stop_src).hexdigest()[:12]})")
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
# request.url IS THE PUBLIC URL, as on Cloudflare. A cell sits behind the edge,
# which rewrites Host to <port>-<id>.aec.local; celld builds request.url from the
# forwarded headers only when told to trust them. They are trustworthy here: the
# edge SETS both (apps/edge/src/forwardHeaders.ts) — measured 2026-10-19 on a
# dev cell, a client's own `X-Forwarded-Host: evil.example` and
# `X-Forwarded-Proto: gopher` arrived as the public host and `https`.
if env.get('CELLD_TRUST_FORWARDED_HEADERS') != '1':
    print("  FAIL CELLD_TRUST_FORWARDED_HEADERS=1 is not set — a Worker's request.url would be http://<port>-<id>.aec.local, not the URL the client used"); sys.exit(1)
print("  PASS the template trusts the edge's forwarded headers: request.url is the public URL")
# NO RSS CAP — celld already has one: 80% of the guest's memory, by default.
#
# On celld 0.3.0 a shed WEDGED the node (2026-09-05: CELLD_MAX_RSS_MB=110, 40
# sessions, /health 200 while every cell request hung for 12+ minutes). On
# 0.6.2 it does not (2026-10-19, local node): with a 400 MiB cap and 200
# sessions holding ~600 MiB, three rounds served 593 of 600 requests, RSS stayed
# under the cap and 558 cells were shed and woken again.
#
# A HAND-SET cap is still the wrong default, for a 0.6 reason: the node itself
# idles at ~90 MiB, so a cap near that keeps it `pressured` forever — the same
# 110 MiB run on 0.6.2 ended with every new activation refused
# (CapacityExhausted after 15 s). The default tracks the guest's RAM, so it
# cannot be set below the runtime by accident.
if 'CELLD_MAX_RSS_MB' in env:
    print(f"  FAIL CELLD_MAX_RSS_MB={env['CELLD_MAX_RSS_MB']} is set — celld already sheds at 80% of guest memory, and a cap near its ~90 MiB baseline pins the node pressured (measured on 0.6.2, 2026-10-19)"); sys.exit(1)
print("  PASS and sets no CELLD_MAX_RSS_MB — celld sheds at 80% of guest memory on its own, and recovers (0.6.2)")
PY
