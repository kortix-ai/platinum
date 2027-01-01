# Resolve a usable template id/name for an e2e run, against WHATEVER environment
# the suite was pointed at.
#
# WHY THIS EXISTS. 23 suites under verify/ hardcoded "pt-base" (two used
# "kortix-computer"). Both are DEV fixtures. Production has never had either:
# on 2026-09-23 its template list was eight inline-<hash> build artefacts,
# outage-probe and pt-celld. So every one of those suites answered
#
#   {"error":"template not found","template":"pt-base","code":"not_found"}  404
#
# on its first create and reported "✗ could not create sandbox" — a suite
# failing on its own fixture, phrased as a product defect. The whole e2e net was
# inoperable against the one environment where it matters most, and had been for
# as long as prod lacked the fixture.
#
# Order is deliberate:
#   1. $PT_TEMPLATE, if the operator named one — never second-guess that, but
#      fail loudly if it does not exist rather than silently substituting.
#   2. a NAMED ready template (pt-base, kortix-computer, … if present) — dev and
#      staging keep these, so their runs are unchanged.
#   3. any ready template that is not an inline-<hash> build artefact.
#   4. any ready template at all.
# Inline templates are last because they are per-build and vanish; pinning one
# reintroduces exactly this bug with a different name.
# CALL IT IN THE CURRENT SHELL, NOT A SUBSTITUTION:
#     resolve_template "$API" "$H" >/dev/null || exit 1
#     TPL=$PT_RESOLVED_TEMPLATE
# `TPL=$(resolve_template ...)` runs the whole function in a subshell, so the
# PT_TPL_* exports it sets are discarded and the next `set -u` line dies on
# "PT_TPL_CPU: unbound variable". The stdout echo is kept only for humans.
resolve_template() {
  local api="$1" auth="$2" want="${PT_TEMPLATE:-}"
  local list hosts
  list=$(curl -fsS "$api/v1/templates?limit=100" -H "$auth" 2>/dev/null) || {
    echo "resolve_template: cannot list templates at $api" >&2; return 1; }
  # Regions that actually have a ready host. Production carries eight
  # inline-<hash> templates pinned to us-east with no us-east host behind them,
  # so a create against one answers {"error":"no capacity","region":"us-east"} —
  # a template that exists and can never schedule. Region-filtering here is what
  # stops the resolver handing back one of those.
  hosts=$(curl -fsS "$api/v1/admin/hosts?limit=100" -H "$auth" 2>/dev/null || echo '[]')
  export PT_HOST_JSON="$hosts"
  local out
  out=$(printf '%s' "$list" | python3 -c '
import json,sys,os
want=os.environ.get("PT_TEMPLATE","").strip()
try:
    hs=json.loads(os.environ.get("PT_HOST_JSON") or "[]")
    if isinstance(hs,dict): hs=hs.get("hosts",[])
    live={h.get("region") for h in hs if h.get("state")=="ready"}
except Exception:
    live=set()
ts=[t for t in json.load(sys.stdin) if t.get("state")=="ready"]
if live: ts=[t for t in ts if not t.get("region") or t["region"] in live] or ts
by={t["name"]:t for t in ts}
pick=None
if want:
    pick=by.get(want)
else:
    for pref in ("pt-base","kortix-computer"):
        if pref in by: pick=by[pref]; break
    if pick is None:
        named=[t for t in ts if not t["name"].startswith("inline-")]
        pick=(named or ts or [None])[0]
if not pick: print(""); sys.exit(0)
# Emit the template AND its own minimums: suites hardcoded ram_mb=256/cpu=1,
# which is below pt-celld defaults (cpu 2) and 400s with "below the template
# minimum". Clamping to the template is what makes a suite portable.
print("%s %s %s %s" % (pick["name"], pick.get("defaultCpu") or 1,
                       pick.get("defaultRamMb") or 512, pick.get("defaultDiskGb") or 2))
')
  [ -z "$out" ] && { echo "resolve_template: no schedulable ready template at $api" >&2; return 1; }
  set -- $out
  PT_RESOLVED_TEMPLATE=$1; PT_TPL_CPU=$2; PT_TPL_RAM_MB=$3; PT_TPL_DISK_GB=$4
  export PT_RESOLVED_TEMPLATE PT_TPL_CPU PT_TPL_RAM_MB PT_TPL_DISK_GB
  printf '%s' "$PT_RESOLVED_TEMPLATE"
}
