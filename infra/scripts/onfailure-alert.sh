#!/bin/sh
# Posted by platinum-host-agent-alert.service's ExecStart when the host-agent
# unit enters the failed state (OnFailure=). Kept as a standalone script — NOT
# inline in the unit's ExecStart — because systemd applies its own C-style
# unescaping to ExecStart lines (\" becomes ") BEFORE handing the command to
# /bin/sh, which silently collapsed the JSON's quotes into a malformed body.
# A plain script file has no such layer, so the quotes survive verbatim.
#
# Two destinations, each optional, each independent of the other:
#
#   PT_SENTRY_DSN     Better Stack: the DSN and dashboard every other Platinum
#                     error already uses, and where alert-cron raises its alerts.
#   PT_ONFAILURE_URL  a webhook, if one is set.
#
# Better Stack exists because the webhook alone failed silently. Prod 2026-11-06:
# PT_ONFAILURE_URL on the CP and on every host was a revoked Slack hook, so each
# unit's failure alert was a 404 in that unit's own journal and reached nobody.
# Each destination that is unset is skipped, so a box with neither exits 0, and
# the trailing `|| true` on curl means a failed POST never turns this oneshot
# itself into a failed unit.
#
# Both variables come from the unit's EnvironmentFile= lines.
#
# Optional $1 = the failed unit's name (e.g. platinum-edge-proxy). Defaults to
# platinum-host-agent so the original host-agent alert (which calls this with no
# argument) is unchanged. This lets one script serve every OnFailure= unit.
#
# Optional $2 = the message, for a unit that is not reporting its own failure
# (platinum-edge-watchdog reports a hung edge it restarted). Quotes and
# backslashes are dropped so it cannot break the JSON. Default: "<unit> entered
# failed state on <host>", as before.
unit="${1:-platinum-host-agent}"
h=$(hostname)
msg=$(printf '%s' "${2:-${unit} entered failed state on ${h}}" | tr -d '"\\' | tr '\n' ' ')

if [ -n "${PT_SENTRY_DSN:-}" ]; then
  # https://<key>@<host>/<project>. curl reads the URL and the auth header from
  # stdin, so the key never appears in a process listing.
  scheme=${PT_SENTRY_DSN%%://*}
  rest=${PT_SENTRY_DSN#*://}
  key=${rest%%@*}
  rest=${rest#*@}
  id=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
  # Grouped per unit and host: a crash loop is one issue, not one a minute.
  event="{\"event_id\":\"${id}\",\"timestamp\":$(date -u +%s),\"platform\":\"other\",\"level\":\"error\""
  event="${event},\"logger\":\"onfailure-alert\",\"server_name\":\"${h}\",\"environment\":\"${PT_SENTRY_ENV:-production}\""
  event="${event},\"message\":\"${msg}\""
  event="${event},\"tags\":{\"unit\":\"${unit}\",\"source\":\"onfailure-alert\"}"
  event="${event},\"fingerprint\":[\"onfailure-alert\",\"${unit}\",\"${h}\"]}"
  printf 'url = "%s://%s/api/%s/envelope/"\nheader = "X-Sentry-Auth: Sentry sentry_version=7, sentry_client=platinum-onfailure/1, sentry_key=%s"\nheader = "Content-Type: application/x-sentry-envelope"\n' \
    "$scheme" "${rest%%/*}" "${rest##*/}" "$key" \
    | curl -fsS --max-time 10 -o /dev/null -K - \
      --data-binary "$(printf '{"event_id":"%s"}\n{"type":"event"}\n%s\n' "$id" "$event")" \
    || true
fi

if [ -n "${PT_ONFAILURE_URL:-}" ]; then
  curl -fsS --max-time 10 -X POST "$PT_ONFAILURE_URL" \
    -H 'Content-Type: application/json' \
    -d "{\"text\":\"🚨 ${msg}\",\"host\":\"${h}\",\"unit\":\"${unit}\",\"state\":\"failed\"}" \
    || true
fi
