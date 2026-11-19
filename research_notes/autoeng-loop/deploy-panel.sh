#!/bin/sh
# Ship the board alone, or the full loop kit, to the existing observability sandbox.
# Usage: deploy-panel.sh [board|sim|live] [extra loop env as K=V ...]
# Optional LOADLAB_BASELINE_URL selects the read-only native viewer by default.
# Its private $PANEL_SCRATCH/.loadlab-baseline-token is installed mode 600 at
# /root/.loadlab-baseline-token; only that file path enters the board environment.
set -e
MODE="${1:-sim}"; shift 2>/dev/null || true
S=${PANEL_SCRATCH:?set PANEL_SCRATCH to a private dir holding prod-panel-pass.txt}
SB=sbx_01M4VPT5H44XHDSNBHHFN6JXHW
SRC=$(cd "$(dirname "$0")" && pwd)
umask 077
cd "$SRC"
# Plain names for check ids come from the checks' own docstrings: refresh them when the source is here.
[ -d "$SRC/../../verify/giga" ] && python3 "$SRC/gen_check_docs.py" "$SRC/../../verify/giga" "$SRC/check_docs.json" >/dev/null
# Never ship a board that cannot render: parse its script, then run one tick
# against empty data and against the last real /data payload (board_check.js).
python3 -c "import re,sys; sys.path.insert(0,'$SRC'); import benchboard; open('$S/board.js','w').write(chr(10).join(re.findall(r'<script\b[^>]*>(.*?)</script>', benchboard.HTML, re.S)))"
node --check "$S/board.js"
echo '{}' > "$S/board-empty.json"
node "$SRC/board_check.js" "$S/board-empty.json" "$S/board.js" >/dev/null
[ -s "$S/panel-data.json" ] && node "$SRC/board_check.js" "$S/panel-data.json" "$S/board.js" >/dev/null
echo "board render check ok"
# The Load Lab page (loadlab_panel.py) gets the same treatment: parse, then render against mock fixtures.
python3 -c "import re,sys; sys.path.insert(0,'$SRC'); import loadlab_panel; open('$S/loadlab.js','w').write(chr(10).join(re.findall(r'<script\b[^>]*>(.*?)</script>', loadlab_panel.HTML, re.S)))"
node --check "$S/loadlab.js"
(cd "$SRC" && python3 loadlab_fixtures.py "$S/loadlab-fixtures.json")
node "$SRC/loadlab_check.js" "$S/loadlab-fixtures.json" "$S/loadlab.js" >/dev/null
# and against real finished runs captured from the engine, when the scratch dir holds them
[ -s "$S/loadlab-real.json" ] && node "$SRC/loadlab_check.js" "$S/loadlab-real.json" "$S/loadlab.js" >/dev/null
echo "loadlab render check ok"
# Board-only releases never replace the running loop's code or working directory.
retry() { for i in $(seq 1 20); do "$@" 2>/dev/null && return 0; sleep 3; done; echo "FAILED after 20 tries: $2 $3" >&2; return 1; }
if [ "$MODE" = board ]; then
  PANEL_BOARD_DIR="/root/panel-releases/$(date -u +%Y%m%dT%H%M%SZ)"
  export PANEL_BOARD_DIR
  tar -czf "$S/benchkit.tgz" benchboard.py loadlab_panel.py panel_evidence.py panel_shell.py panel_charts.py panel_labels.py labels.json check_docs.json findings.json assets/IoskeleyMono-Regular.woff2 assets/IoskeleyMono-SemiBold.woff2 assets/IoskeleyMono-LICENSE.txt
  retry pt --profile prod sandbox cp "$S/benchkit.tgz" "$SB:/root/benchkit.tgz" >/dev/null
  retry pt --profile prod sandbox exec "$SB" "set -e; mkdir -p '$PANEL_BOARD_DIR'; tar xzf /root/benchkit.tgz -C '$PANEL_BOARD_DIR'; echo 'board staged'"
else
  tar --exclude='*.db' --exclude='__pycache__' --exclude='*.pyc' -czf "$S/benchkit.tgz" ascent benchloop.py benchboard.py loadlab_panel.py stress_cp.py \
    panel_evidence.py panel_shell.py panel_charts.py panel_labels.py labels.json check_docs.json findings.json assets/IoskeleyMono-Regular.woff2 assets/IoskeleyMono-SemiBold.woff2 assets/IoskeleyMono-LICENSE.txt
  retry pt --profile prod sandbox cp "$S/benchkit.tgz" "$SB:/root/benchkit.tgz" >/dev/null
  retry pt --profile prod sandbox exec "$SB" 'set -e
pkill -f "[p]ython3 -u benchboard.py" || true; pkill -f "[p]ython3 -u benchloop.py" || true; sleep 1
rm -rf /root/kit.new && mkdir -p /root/kit.new && tar xzf /root/benchkit.tgz -C /root/kit.new
mv /root/kit.new/benchloop.py /root/kit.new/benchboard.py /root/kit.new/loadlab_panel.py /root/kit.new/stress_cp.py \
   /root/kit.new/panel_evidence.py /root/kit.new/panel_shell.py /root/kit.new/panel_charts.py /root/kit.new/panel_labels.py /root/kit.new/labels.json /root/kit.new/check_docs.json /root/kit.new/findings.json /root/kit.new/assets /root/kit.new/ascent/
rm -rf /root/kit && mv /root/kit.new /root/kit && echo "kit unpacked"'
fi
[ -s "$S/.bench-admin-token" ] || ssh -i ~/.ssh/pt_bench_ed25519 root@78.232.61.137 'set -a; . /etc/platinum/control-plane.env; printf %s "$ADMIN_TOKEN"' > "$S/.bench-admin-token"
[ -s "$S/.bench-api-key" ] || ssh -i ~/.ssh/pt_bench_ed25519 root@78.232.61.137 'cat /root/bench-api-key' > "$S/.bench-api-key"
# The Load Lab engine's bearer token: a mode-600 file in the sandbox, read server-side by the
# panel's proxy; it never goes into the page or a process command line.
[ -s "$S/.loadlab-token" ] || ssh -i ~/.ssh/pt_bench_ed25519 root@78.232.61.137 'cat /etc/giga/loadlab.token 2>/dev/null' > "$S/.loadlab-token" || true
if [ -s "$S/.loadlab-token" ]; then
  retry pt --profile prod sandbox cp "$S/.loadlab-token" "$SB:/root/.loadlab-token" >/dev/null
  retry pt --profile prod sandbox exec "$SB" 'chmod 600 /root/.loadlab-token && echo "loadlab token in place"'
  if [ -n "${LOADLAB_CAMPAIGN_URL:-}" ]; then
    [ -s "$S/.loadlab-campaign-token" ] || { echo "missing private campaign viewer token" >&2; exit 1; }
    retry pt --profile prod sandbox cp "$S/.loadlab-campaign-token" "$SB:/root/.loadlab-campaign-token" >/dev/null
    retry pt --profile prod sandbox exec "$SB" 'chmod 600 /root/.loadlab-campaign-token'
  fi
else
  echo "loadlab token not on the bench CP yet: the Load Lab page will say the engine token is missing" >&2
fi
# The live native baseline uses a distinct disk-only viewer, even without canonical credentials.
if [ -n "${LOADLAB_BASELINE_URL:-}" ]; then
  [ -s "$S/.loadlab-baseline-token" ] || { echo "missing private baseline viewer token" >&2; exit 1; }
  retry pt --profile prod sandbox cp "$S/.loadlab-baseline-token" "$SB:/root/.loadlab-baseline-token" >/dev/null
  retry pt --profile prod sandbox exec "$SB" 'chmod 600 /root/.loadlab-baseline-token'
fi
python3 - "$S" "$MODE" "$@" <<'EOF'
import json, os, shlex, sys
S, mode, extra = sys.argv[1], sys.argv[2], sys.argv[3:]
tok = open(f"{S}/.bench-admin-token").read().strip()
key = open(f"{S}/.bench-api-key").read().strip()
pw = open(f"{S}/prod-panel-pass.txt").read().strip()
base = {"PYTHONPATH": "/root/kit/ascent", "BENCH_STATE": "/root/benchstate.json",
        "BENCH_LEDGER": "/root/benchruns.jsonl", "BENCH_KNEE": "/root/kneestate.json"}
bench = {"BENCH_API": "http://78.232.61.137:3000", "BENCH_API_KEY": key, "BENCH_ADMIN_TOKEN": tok,
         "BENCH_ALLOWED_HOSTS": "78.232.61.137", "BENCH_TEMPLATE": "pt-base"}
loop = {**base, "BENCH_MODE": "sim" if mode == "sim" else "live", "BENCH_PACE": "0.4",
        "BENCH_DB": "/root/benchloop.db" if mode == "sim" else "/root/benchloop-live.db"}
if mode in ("live", "knee"):
    loop.update(bench)
loop_cmd = "exec python3 -u benchloop.py knee" if mode == "knee" else "exec python3 -u benchloop.py"
for kv in extra:
    k, _, v = kv.partition("="); loop[k] = v
board = {**base, "BENCH_USER": "admin", "BENCH_PASS": pw, "PORT": "8080",
         "CP_URL": "http://78.232.61.137:3000", "BENCH_ADMIN_TOKEN": tok,
         "LOADLAB_URL": os.environ.get("LOADLAB_URL", "http://78.232.61.137:8090/v1"), "LOADLAB_TOKEN_FILE": "/root/.loadlab-token",
         "LOADLAB_CAMPAIGN_URL": os.environ.get("LOADLAB_CAMPAIGN_URL", ""),
         "LOADLAB_CAMPAIGN_TOKEN_FILE": "/root/.loadlab-campaign-token",
         "LOADLAB_BASELINE_URL": os.environ.get("LOADLAB_BASELINE_URL", ""),
         "LOADLAB_BASELINE_TOKEN_FILE": "/root/.loadlab-baseline-token",
         "BENCH_FIDELITY_NOTE": "The test machine is an AMD EPYC 8024P (the same family as production's 8434P) with 8 cores, 64 GB of memory and fast NVMe disks, "
                                "running production's kernel and code. Create times were the same from 8 to 32 cores, and a 32-core version matched production on all 7 compared steps. "
                                "Its host is empty while production hosts carry hundreds of sandboxes, so its times run about 15-20% below production's and do not show production's rare multi-second delays. "
                                "Per-customer limits are lifted here to find the real capacity (production allows 10, 25 or 50 starts at once by plan, and 5 per second per address)."}
json.dump({"cmd": loop_cmd, "cwd": "/root/kit/ascent", "timeout_ms": 0, "env": loop},
          open(f"{S}/.proc-loop.json", "w"))
board_dir = os.environ.get("PANEL_BOARD_DIR", "/root/kit/ascent")
json.dump({"cmd": "exec python3 -u " + shlex.quote(board_dir + "/benchboard.py"), "cwd": board_dir, "timeout_ms": 0, "env": board},
          open(f"{S}/.proc-board.json", "w"))
stop_board = """import os,pathlib,signal
for path in pathlib.Path('/proc').iterdir():
    if not path.name.isdigit(): continue
    try:
        args=(path/'cmdline').read_bytes().split(b'\\0')
        if not any(arg.rsplit(b'/',1)[-1]==b'benchboard.py' for arg in args): continue
        env=dict(x.split(b'=',1) for x in (path/'environ').read_bytes().split(b'\\0') if b'=' in x)
        if env.get(b'PORT',b'8080')==b'8080': os.kill(int(path.name),signal.SIGTERM)
    except (FileNotFoundError,ProcessLookupError,PermissionError): continue
print('prior board stopped; loop untouched')
"""
json.dump({"cmd": "python3 -c " + shlex.quote(stop_board), "timeout_ms": 15000},
          open(f"{S}/.stop-board.json", "w"))
EOF
# The org write limit (429, 20/s) can refuse a start AFTER the old process was
# killed; a refused start must be retried, never reported as deployed.
start() {  # $1 = label, $2 = spec file
  for i in $(seq 1 30); do
    pid=$(pt --profile prod api POST "/v1/sandboxes/$SB/processes" -d @"$2" 2>/dev/null | grep -o '"pid": [0-9]*') && [ -n "$pid" ] && { echo "$1 $pid"; return 0; }
    sleep 3
  done
  echo "FAILED to start $1 after 30 tries" >&2; return 1
}
[ "$MODE" = "board" ] || start loop "$S/.proc-loop.json"
retry pt --profile prod api POST "/v1/sandboxes/$SB/exec" -d @"$S/.stop-board.json" >/dev/null
start board "$S/.proc-board.json"
rm -f "$S/.proc-loop.json" "$S/.proc-board.json" "$S/.stop-board.json"
echo "deployed mode=$MODE"
