# ESLint result cache wiring for run-job.sh, sourced after the image's base
# environment is merged into the runner .env, so what it writes is what the
# job sees. A no-op unless the controller set CI_ESLINT_CACHE (safe | local |
# all) for this VM's repository and the host's runner cache answered
# (CI_CACHE_URL, from ci_runner_cache). Never fatal.
#
#   . /opt/ci/run-job.eslint.sh
#
# With the preload in the template, the runner .env gets
#   NODE_OPTIONS=<what it had> --require /opt/ci/eslint-cache.cjs
#   CI_ESLINT_CACHE=<mode>
#   CI_ESLINT_CACHE_URL=<the runner cache>/eslint/v1
# A step that sets NODE_OPTIONS itself replaces the line, and so runs without
# the cache; CI_ESLINT_CACHE=0 in a step's env turns it off explicitly.
# RUN_JOB_ROOT prefixes every absolute path (empty in a VM).

ci_eslint_cache() {
  local root="${RUN_JOB_ROOT:-}" mode="${CI_ESLINT_CACHE:-}" url="${CI_CACHE_URL:-}"
  local envf="$root/home/runner/actions-runner/.env" preload="/opt/ci/eslint-cache.cjs" prev opts
  case "$mode" in safe|local|all) ;; *) return 0 ;; esac
  [ -f "$root$preload" ] || { echo "run-job: warn: no ESLint cache preload in this template; ESLint cache off" >&2; return 0; }
  # The preload talks to the host's cache: without one answering, nothing to point it at.
  [ -n "$url" ] || { echo "run-job: warn: no runner cache; ESLint cache off" >&2; return 0; }
  url="${url%/}"
  touch "$envf"
  prev="$(sed -n 's/^NODE_OPTIONS=//p' "$envf" | tail -n 1)"
  case " $prev " in
    *" --require $preload "*) opts="$prev" ;;
    *) opts="${prev:+$prev }--require $preload" ;;
  esac
  { grep -vE '^(NODE_OPTIONS|CI_ESLINT_CACHE|CI_ESLINT_CACHE_URL)=' "$envf" || true; } > "$envf.eslint" || return 1
  printf '%s\n' "NODE_OPTIONS=$opts" "CI_ESLINT_CACHE=$mode" "CI_ESLINT_CACHE_URL=$url/eslint/v1" >> "$envf.eslint"
  mv -f "$envf.eslint" "$envf"
}

ci_eslint_cache || echo "run-job: warn: ESLint cache setup failed; continuing without it" >&2
unset CI_ESLINT_CACHE
