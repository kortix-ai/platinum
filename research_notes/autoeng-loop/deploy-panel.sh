#!/bin/sh
# Ship ascent + benchloop + benchboard to the prod observability sandbox and
# (re)start both as managed processes.  Usage: deploy-panel.sh [sim|live] [extra loop env as K=V ...]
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
python3 -c "import re,sys; sys.path.insert(0,'$SRC'); import benchboard; open('$S/board.js','w').write(chr(10).join(re.findall(r'<script>(.*?)</script>', benchboard.HTML, re.S)))"
node --check "$S/board.js"
echo '{}' > "$S/board-empty.json"
node "$SRC/board_check.js" "$S/board-empty.json" "$S/board.js" >/dev/null
[ -s "$S/panel-data.json" ] && node "$SRC/board_check.js" "$S/panel-data.json" "$S/board.js" >/dev/null
echo "board render check ok"
# The Load Lab page (loadlab_panel.py) gets the same treatment: parse, then render against mock fixtures.
python3 -c "import re,sys; sys.path.insert(0,'$SRC'); import loadlab_panel; open('$S/loadlab.js','w').write(chr(10).join(re.findall(r'<script>(.*?)</script>', loadlab_panel.HTML, re.S)))"
node --check "$S/loadlab.js"
(cd "$SRC" && python3 loadlab_fixtures.py "$S/loadlab-fixtures.json")
node "$SRC/loadlab_check.js" "$S/loadlab-fixtures.json" "$S/loadlab.js" >/dev/null
# and against real finished runs captured from the engine, when the scratch dir holds them
[ -s "$S/loadlab-real.json" ] && node "$SRC/loadlab_check.js" "$S/loadlab-real.json" "$S/loadlab.js" >/dev/null
echo "loadlab render check ok"
tar --exclude='*.db' --exclude='__pycache__' --exclude='*.pyc' -czf "$S/benchkit.tgz" ascent benchloop.py benchboard.py loadlab_panel.py stress_cp.py \
  panel_labels.py labels.json check_docs.json findings.json
# The org write limit (429, 20/s) refuses a request before it runs, so every sandbox call is retried.
retry() { for i in $(seq 1 20); do "$@" 2>/dev/null && return 0; sleep 3; done; echo "FAILED after 20 tries: $2 $3" >&2; return 1; }
retry pt --profile prod sandbox cp "$S/benchkit.tgz" "$SB:/root/benchkit.tgz" >/dev/null
# [p]ython: the pattern must not match this exec's own shell command line
retry pt --profile prod sandbox exec "$SB" 'set -e
pkill -f "[p]ython3 -u benchboard.py" || true; [ "'"$MODE"'" = board ] || pkill -f "[p]ython3 -u benchloop.py" || true; sleep 1
rm -rf /root/kit.new && mkdir -p /root/kit.new && tar xzf /root/benchkit.tgz -C /root/kit.new
mv /root/kit.new/benchloop.py /root/kit.new/benchboard.py /root/kit.new/loadlab_panel.py /root/kit.new/stress_cp.py \
   /root/kit.new/panel_labels.py /root/kit.new/labels.json /root/kit.new/check_docs.json /root/kit.new/findings.json /root/kit.new/ascent/
rm -rf /root/kit && mv /root/kit.new /root/kit && echo "kit unpacked"'
[ -s "$S/.bench-admin-token" ] || ssh -i ~/.ssh/pt_bench_ed25519 root@78.232.61.137 'set -a; . /etc/platinum/control-plane.env; printf %s "$ADMIN_TOKEN"' > "$S/.bench-admin-token"
[ -s "$S/.bench-api-key" ] || ssh -i ~/.ssh/pt_bench_ed25519 root@78.232.61.137 'cat /root/bench-api-key' > "$S/.bench-api-key"
# The Load Lab engine's bearer token: a mode-600 file in the sandbox, read server-side by the
# panel's proxy; it never goes into the page or a process command line.
[ -s "$S/.loadlab-token" ] || ssh -i ~/.ssh/pt_bench_ed25519 root@78.232.61.137 'cat /etc/giga/loadlab.token 2>/dev/null' > "$S/.loadlab-token" || true
if [ -s "$S/.loadlab-token" ]; then
  retry pt --profile prod sandbox cp "$S/.loadlab-token" "$SB:/root/.loadlab-token" >/dev/null
  retry pt --profile prod sandbox exec "$SB" 'chmod 600 /root/.loadlab-token && echo "loadlab token in place"'
else
  echo "loadlab token not on the bench CP yet: the Load Lab page will say the engine token is missing" >&2
fi
python3 - "$S" "$MODE" "$@" <<'EOF'
import json, sys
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
         "LOADLAB_URL": "http://78.232.61.137:8090/v1", "LOADLAB_TOKEN_FILE": "/root/.loadlab-token",
         "BENCH_FIDELITY_NOTE": "The test machine is an AMD EPYC 8024P (the same family as production's 8434P) with 8 cores, 64 GB of memory and fast NVMe disks, "
                                "running production's kernel and code. Create times were the same from 8 to 32 cores, and a 32-core version matched production on all 7 compared steps. "
                                "Its host is empty while production hosts carry hundreds of sandboxes, so its times run about 15-20% below production's and do not show production's rare multi-second delays. "
                                "Per-customer limits are lifted here to find the real capacity (production allows 10, 25 or 50 starts at once by plan, and 5 per second per address)."}
json.dump({"cmd": loop_cmd, "cwd": "/root/kit/ascent", "timeout_ms": 0, "env": loop},
          open(f"{S}/.proc-loop.json", "w"))
json.dump({"cmd": "exec python3 -u benchboard.py", "cwd": "/root/kit/ascent", "timeout_ms": 0, "env": board},
          open(f"{S}/.proc-board.json", "w"))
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
start board "$S/.proc-board.json"
rm -f "$S/.proc-loop.json" "$S/.proc-board.json"
echo "deployed mode=$MODE"
