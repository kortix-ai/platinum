#!/bin/bash
# What a person's X-level keys and clicks can reach, with and without the lockdown policy.
#   policytest.sh on|off
P=/etc/opt/chrome_for_testing/policies/managed/pt-live-test.json
export DISPLAY=:1
restart() {
  for d in /proc/[0-9]*; do case "$(cat $d/comm 2>/dev/null)" in chromium*|chrome*) kill -9 ${d#/proc/} 2>/dev/null;; esac; done
  for i in $(seq 1 150); do curl -sf -m 1 http://127.0.0.1:9222/json/version >/dev/null && break; sleep 0.1; done
  for i in $(seq 1 100); do xdotool search --onlyvisible --class chromium >/dev/null 2>&1 && break; sleep 0.1; done
  sleep 2
}
if [ "$1" = on ]; then
  mkdir -p $(dirname $P)
  cat > $P <<'J'
{"AllowFileSelectionDialogs": false,
 "URLBlocklist": ["chrome://*", "devtools://*", "file://*", "view-source:*", "chrome-untrusted://*"],
 "URLAllowlist": ["chrome://newtab", "chrome://new-tab-page", "chrome://top-chrome"]}
J
else rm -f $P; fi
restart
pages() { curl -s http://127.0.0.1:9222/json/list | python3 -c 'import json,sys; print([(t["type"], t["url"][:60]) for t in json.load(sys.stdin)])'; }
echo "policy $1; CDP version: $(curl -s http://127.0.0.1:9222/json/version | python3 -c 'import json,sys; print(json.load(sys.stdin)["Browser"])')"
W=$(xdotool search --onlyvisible --class chromium | head -1); xdotool windowactivate --sync $W 2>/dev/null
xdotool mousemove 960 600 click 1; sleep 0.5
xdotool key F12; sleep 2; echo "after F12: $(pages)"; xdotool key F12; sleep 0.5
xdotool key ctrl+shift+i; sleep 2; echo "after ctrl+shift+i: $(pages)"
xdotool key ctrl+l; sleep 0.3; xdotool type --delay 20 'chrome://settings/passwords'; xdotool key Return; sleep 2
echo "after typing chrome://settings/passwords: $(pages)"
xdotool key ctrl+l; sleep 0.3; xdotool type --delay 20 'file:///var/lib/platinum-browser/'; xdotool key Return; sleep 2
echo "after typing file:///: $(pages)"
xdotool key ctrl+o; sleep 2; echo "windows after ctrl+o: $(xdotool search --onlyvisible --name . 2>/dev/null | while read w; do xdotool getwindowname $w; done | sort | uniq | tr '\n' '|')"
xdotool key Escape
