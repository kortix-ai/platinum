#!/usr/bin/env bash
# Canonical, non-secret JuiceFS identity helpers shared by the root-only
# bootstrap unit and shell tests. Do not execute this file directly: callers
# source it after setting their own strict shell options.

juicefs_metadata_identity() {
  local raw="$1" scheme rest authority_path authority userinfo role hostport host port database query part key value sslmode= sslrootcert= max_open= max_idle= max_life= count=0
  # JuiceFS CE 1.4.1 names its PostgreSQL metadata driver `postgres`.
  # Do not accept the generic postgresql URI alias and then fail at mount time.
  case "$raw" in postgres://*) ;; *) return 1;; esac
  scheme=${raw%%://*}
  scheme=$(printf '%s' "$scheme" | tr '[:upper:]' '[:lower:]')
  rest=${raw#*://}
  case "$rest" in *$'\r'*|*$'\n'*|*'#'*|*'?'*'?'*) return 1;; esac
  case "$rest" in *'?'*) authority_path=${rest%%\?*}; query=${rest#*\?};; *) return 1;; esac
  case "$authority_path" in */*) ;; *) return 1;; esac
  authority=${authority_path%%/*}
  database=${authority_path#*/}
  case "$database" in juicefs_dev|juicefs_staging|juicefs_prod) ;; *) return 1;; esac
  case "$authority" in *@*) ;; *) return 1;; esac
  userinfo=${authority%@*}
  hostport=${authority##*@}
  [ -n "$userinfo" ] && [ -n "$hostport" ] || return 1
  role=${userinfo%%:*} # the password intentionally does not enter identity
  [ -n "$role" ] || return 1
  case "$role" in *[@/:$'\r'$'\n']*) return 1;; esac
  case "$hostport" in *'/'*|*'@'*|*'['*|*']'*|*$'\r'*|*$'\n'*) return 1;; esac
  host=$hostport
  port=
  case "$hostport" in
    *:*) host=${hostport%:*}; port=${hostport##*:}; case "$port" in ''|*[!0-9]*) return 1;; esac ;;
  esac
  [ -n "$host" ] || return 1
  host=$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')
  [ "$port" != 5432 ] || port=
  while [ -n "$query" ]; do
    part=${query%%&*}
    if [ "$part" = "$query" ]; then query=; else query=${query#*&}; fi
    key=${part%%=*}; value=${part#*=}
    [ "$key" != "$part" ] && [ -n "$value" ] || return 1
    count=$((count + 1))
    case "$key" in
      sslmode) [ -z "$sslmode" ] || return 1; case "$value" in verify-ca|verify-full) sslmode=$value;; *) return 1;; esac ;;
      sslrootcert) [ -z "$sslrootcert" ] && [ "$value" = /etc/platinum/juicefs-meta-ca.pem ] || return 1; sslrootcert=$value ;;
      max_open_conns) [ -z "$max_open" ] || return 1; max_open=$value ;;
      max_idle_conns) [ -z "$max_idle" ] || return 1; max_idle=$value ;;
      max_life_time) [ -z "$max_life" ] || return 1; max_life=$value ;;
      *) return 1 ;;
    esac
  done
  [ "$count" = 5 ] && [ -n "$sslmode" ] && [ -n "$sslrootcert" ] && [ -n "$max_open" ] && [ -n "$max_idle" ] && [ -n "$max_life" ] || return 1
  case "$max_open" in 0|0*|*[!0-9]*) return 1;; esac
  # Keep the shell canonical spelling identical to Go/TypeScript.  Accept the
  # one canonical zero, but reject alternate spellings that would otherwise
  # hash differently on a joining host (for example 00 versus 0).
  case "$max_idle" in 0) ;; 0*|*[!0-9]*) return 1;; esac
  case "$max_life" in 0|0*|*[!0-9]*) return 1;; esac
  # Two Development mount clients plus bounded maintenance commands share one
  # small metadata-role connection budget. Keep one client at four open / one
  # idle connection; larger pools can starve another healthy host.
  [ "$max_open" -le 4 ] && [ "$max_idle" -le "$max_open" ] && [ "$max_life" -le 86400 ] || return 1
  printf '%s://%s@%s%s/%s?sslmode=%s&sslrootcert=%s&max_open_conns=%s&max_idle_conns=%s&max_life_time=%s' "$scheme" "$role" "$host" "${port:+:$port}" "$database" "$sslmode" "$sslrootcert" "$max_open" "$max_idle" "$max_life"
}

juicefs_canonical_endpoint() {
  local raw="$1" scheme rest host port
  case "$raw" in https://*|http://*) ;; *) return 1;; esac
  scheme=${raw%%://*}
  scheme=$(printf '%s' "$scheme" | tr '[:upper:]' '[:lower:]')
  rest=${raw#*://}
  while [ "${rest%/}" != "$rest" ]; do rest=${rest%/}; done
  case "$rest" in ''|*'/'*|*'@'*|*'?'*|*'#'*|*'['*|*']'*|*$'\r'*|*$'\n'*) return 1;; esac
  host=$rest
  port=
  case "$rest" in
    *:*) host=${rest%:*}; port=${rest##*:}; case "$port" in ''|*[!0-9]*) return 1;; esac ;;
  esac
  [ -n "$host" ] || return 1
  host=$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')
  if { [ "$scheme" = https ] && [ "$port" = 443 ]; } || { [ "$scheme" = http ] && [ "$port" = 80 ]; }; then port=; fi
  printf '%s://%s%s' "$scheme" "$host" "${port:+:$port}"
}

juicefs_framed_sha256() {
  local framed= field bytes first=1
  for field in "$@"; do
    case "$field" in ''|*$'\r'*|*$'\n'*) return 1;; esac
    bytes=$(LC_ALL=C printf '%s' "$field" | wc -c | tr -d '[:space:]')
    if [ "$first" = 1 ]; then first=0; else framed+='|'; fi
    framed+="${bytes}:${field}"
  done
  printf '%s' "$framed" | sha256sum | awk '{print $1}'
}

juicefs_bootstrap_fingerprint() {
  local meta_url="$1" filesystem_name="$2" endpoint="$3" region="$4" bucket="$5" prefix="$6" ca_sha256="$7" meta_identity meta_hash
  meta_identity=$(juicefs_metadata_identity "$meta_url") || return 1
  meta_hash=$(printf '%s' "$meta_identity" | sha256sum | awk '{print $1}')
  endpoint=$(juicefs_canonical_endpoint "$endpoint") || return 1
  prefix=${prefix#/}
  prefix=${prefix%/}
  [[ "$ca_sha256" =~ ^[0-9a-f]{64}$ ]] || return 1
  [ -n "$filesystem_name" ] && [ -n "$region" ] && [ -n "$bucket" ] && [ -n "$prefix" ] || return 1
  juicefs_framed_sha256 "juicefs-bootstrap-v=2" "$filesystem_name" "$meta_hash" "$endpoint" "$region" "$bucket" "$prefix" "$ca_sha256"
}
