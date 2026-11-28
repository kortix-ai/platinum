#!/usr/bin/env bash
# Refresh the Azure Storage IPv4 prefix list from Microsoft's published
# Service Tags JSON and load it into the host's nft set.
#
#   azure-prefixes.sh refresh            # download, write the list, load it
#   azure-prefixes.sh refresh --from-json FILE   # use a local JSON instead
#                     [--github-meta-from-json FILE]   # local api.github.com/meta
#   azure-prefixes.sh load               # (re)load the saved list(s) into nft
#
# AZR_SERVICE_TAG picks the tag(s): "Storage" (all regions, default) or e.g.
# "Storage.EastUS,Storage.EastUS2,Storage.NorthEurope" to relay only the
# regions GitHub's results storage uses. On any failure the previous list
# stays in place, so a broken download never empties the routing set.
#
# Opt-in: AZR_RELAY_GITHUB=1 (host-setup.sh install --relay-github on) also
# relays GitHub's own front ends (github.com, codeload) from the "git" and
# "web" lists of https://api.github.com/meta (AZR_GITHUB_META_KEYS). They go
# into the same nft set. A failed GitHub download keeps the previous GitHub
# list and never fails the Storage refresh. With the flag off the GitHub
# list is deleted on the next refresh.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=infra/runner-relay/lib.sh
. "$here/lib.sh"
load_conf "$AZR_ETC/host.conf"

DOWNLOAD_PAGE="https://www.microsoft.com/en-us/download/details.aspx?id=56519"
GITHUB_META="https://api.github.com/meta"

json_url() {
  curl -fsSL --max-time 30 -A 'Mozilla/5.0 (X11; Linux x86_64) azure-relay' "$DOWNLOAD_PAGE" \
    | grep -oE 'https://download\.microsoft\.com/download/[^"]+/ServiceTags_Public_[0-9]+\.json' \
    | head -n 1
}

# extract JSON TAGS -> IPv4 prefixes on stdout, "# changeNumber ..." first.
extract() {
  python3 -I - "$1" "$2" <<'PY'
import ipaddress, json, sys
doc = json.load(open(sys.argv[1]))
want = {t.strip() for t in sys.argv[2].split(",") if t.strip()}
nets, found = [], set()
for v in doc.get("values", []):
    if v.get("name") in want:
        found.add(v["name"])
        for p in v.get("properties", {}).get("addressPrefixes", []):
            n = ipaddress.ip_network(p, strict=False)
            if n.version == 4:
                nets.append(n)
missing = want - found
if missing:
    sys.exit("service tag(s) not found: " + ", ".join(sorted(missing)))
print(f"# Service Tags changeNumber {doc.get('changeNumber')} cloud {doc.get('cloud')} tags {','.join(sorted(want))}")
for n in ipaddress.collapse_addresses(nets):
    print(n)
PY
}

# extract_github JSON KEYS -> IPv4 prefixes on stdout, "# github meta ..." first.
extract_github() {
  python3 -I - "$1" "$2" <<'PY'
import ipaddress, json, sys
doc = json.load(open(sys.argv[1]))
keys = [k.strip() for k in sys.argv[2].split(",") if k.strip()]
nets = []
for k in keys:
    if not isinstance(doc.get(k), list):
        sys.exit(f"api.github.com/meta has no list {k!r}")
    for p in doc[k]:
        n = ipaddress.ip_network(p, strict=False)
        if n.version == 4:
            nets.append(n)
print(f"# github meta {','.join(keys)}")
for n in ipaddress.collapse_addresses(nets):
    print(n)
PY
}

# Every list we relay, merged and collapsed (Storage and GitHub can overlap).
relayed_prefixes() {
  local files=("$AZR_PREFIX_FILE")
  if [ "$AZR_RELAY_GITHUB" = 1 ] && [ -s "$AZR_GITHUB_PREFIX_FILE" ]; then files+=("$AZR_GITHUB_PREFIX_FILE"); fi
  python3 -I -c '
import ipaddress, sys
nets = [ipaddress.ip_network(l.strip()) for f in sys.argv[1:] for l in open(f) if l.strip() and not l.lstrip().startswith("#")]
print("\n".join(str(n) for n in ipaddress.collapse_addresses(nets)))' "${files[@]}"
}

load() {
  [ -s "$AZR_PREFIX_FILE" ] || die "no prefix list at $AZR_PREFIX_FILE (run refresh)"
  nft_table_exists || die "nft table inet $AZR_NFT_TABLE is not loaded"
  local elems count all
  all="$(relayed_prefixes)" || die "could not merge prefix lists"
  elems="$(printf '%s\n' "$all" | paste -sd, -)"
  count="$(printf '%s\n' "$all" | grep -c .)"
  # One transaction: the set is never observed empty.
  nft -f - <<EOF
flush set inet $AZR_NFT_TABLE azure4
add element inet $AZR_NFT_TABLE azure4 { $elems }
EOF
  log "loaded $count prefixes into inet $AZR_NFT_TABLE azure4"
}

# Refresh the GitHub list into AZR_GITHUB_PREFIX_FILE. Never fatal.
refresh_github() {
  local gh_json="$1" tmp="$2" count
  if [ "$AZR_RELAY_GITHUB" != 1 ]; then
    if [ -e "$AZR_GITHUB_PREFIX_FILE" ]; then rm -f "$AZR_GITHUB_PREFIX_FILE"; log "GitHub relaying off: removed $AZR_GITHUB_PREFIX_FILE"; fi
    return 0
  fi
  if [ -n "$gh_json" ]; then
    cp "$gh_json" "$tmp/gh.json"
  elif ! curl -fsSL --max-time 30 -H 'Accept: application/vnd.github+json' -o "$tmp/gh.json" "$GITHUB_META"; then
    warn "GitHub meta download failed; keeping the previous GitHub list"; return 0
  fi
  if ! extract_github "$tmp/gh.json" "$AZR_GITHUB_META_KEYS" >"$tmp/gh.list"; then
    warn "could not parse GitHub meta; keeping the previous GitHub list"; return 0
  fi
  count="$(grep -cvE '^\s*(#|$)' "$tmp/gh.list")"
  if [ "$count" -lt "$AZR_GITHUB_MIN_PREFIXES" ]; then
    warn "only $count GitHub prefixes (< AZR_GITHUB_MIN_PREFIXES=$AZR_GITHUB_MIN_PREFIXES); keeping the previous GitHub list"; return 0
  fi
  install -m 0644 "$tmp/gh.list" "$AZR_GITHUB_PREFIX_FILE.new"
  mv -f "$AZR_GITHUB_PREFIX_FILE.new" "$AZR_GITHUB_PREFIX_FILE"
  log "wrote $count GitHub prefixes ($AZR_GITHUB_META_KEYS) to $AZR_GITHUB_PREFIX_FILE"
}

refresh() {
  local from_json="" gh_json="" tmp url count
  while [ $# -gt 0 ]; do
    case "$1" in
      --from-json) from_json="$2"; shift 2 ;;
      --github-meta-from-json) gh_json="$2"; shift 2 ;;
      *) die "unknown flag: $1" ;;
    esac
  done
  need_cmd python3
  tmp="$(mktemp -d)"
  # shellcheck disable=SC2064
  trap "rm -f '$tmp/st.json' '$tmp/list' '$tmp/gh.json' '$tmp/gh.list'; rmdir '$tmp'" EXIT
  if [ -n "$from_json" ]; then
    cp "$from_json" "$tmp/st.json"
  else
    need_cmd curl
    url="$(json_url)" || true
    [ -n "$url" ] || die "could not find the Service Tags JSON link on $DOWNLOAD_PAGE"
    curl -fsSL --max-time 120 -o "$tmp/st.json" "$url" || die "download failed: $url"
  fi
  extract "$tmp/st.json" "$AZR_SERVICE_TAG" >"$tmp/list" || die "could not parse Service Tags JSON"
  count="$(grep -cvE '^\s*(#|$)' "$tmp/list")"
  [ "$count" -ge "$AZR_MIN_PREFIXES" ] || die "only $count prefixes for $AZR_SERVICE_TAG (< AZR_MIN_PREFIXES=$AZR_MIN_PREFIXES); keeping the old list"
  mkdir -p "$(dirname "$AZR_PREFIX_FILE")"
  install -m 0644 "$tmp/list" "$AZR_PREFIX_FILE.new"
  mv -f "$AZR_PREFIX_FILE.new" "$AZR_PREFIX_FILE"
  log "wrote $count prefixes to $AZR_PREFIX_FILE ($(head -n 1 "$AZR_PREFIX_FILE" | cut -c3-))"
  refresh_github "$gh_json" "$tmp"
  if nft_table_exists; then load; fi
}

need_root
case "${1:-}" in
  refresh) shift; refresh "$@" ;;
  load) load ;;
  *) echo "usage: $0 refresh [--from-json FILE] [--github-meta-from-json FILE] | load" >&2; exit 2 ;;
esac
