#!/usr/bin/env bash
# Platinum env management — one entry point for the dotenvx profiles.
#
#   apps/api/.env.dev      encrypted profile for the DEVELOPMENT control plane
#   apps/api/.env.staging  encrypted profile for the STAGING control plane
#   apps/api/.env.prod     encrypted profile for the PRODUCTION control plane
#   apps/api/.env.local  plaintext, gitignored, YOUR machine only
#   apps/api/.env.keys   private decryption keys, gitignored, NEVER commit
#
# The encrypted files are the source of truth for /etc/platinum.env on the
# control planes. `render` is what closes the loop: it decrypts a profile and
# installs it on the box. Full runbook: docs/env-management.md
#
# Commands
#   check                  every profile decrypts, keypairs are distinct
#   ls      <profile>      key names in a profile (never values)
#   get     <profile> KEY  print one value (the only command that prints one)
#   set     <profile> KEY VALUE   encrypt a new value into the profile
#   pull    <profile>      write apps/api/.env.local from a profile (plaintext)
#   diff    <profile>      compare the profile against the LIVE box (names only)
#   render  <profile> [--apply]   install the profile as /etc/platinum.env
#   host-volume <profile> <file>  render the six host-only volume keys (0600)
#   host-juicefs <profile> <file> render a lane-specific JuiceFS carrier
#   keys    push|pull [profile]  share keys through the team vault (Dotenv Armor)
#   keys    <dev|staging|prod|all>  print/copy a raw key — only when Armor isn't an option
#
# `diff` and `render` need SSH to the target host; everything else is local.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
API="$ROOT/apps/api"
# Always the version pinned in apps/api — `bunx dotenvx` from the repo root
# resolves a different release whose flags differ, so pin the binary, not the
# name. CI checks out without installing, so fall back to a PINNED download.
DOTENVX_BIN="$API/node_modules/.bin/dotenvx"
DOTENVX_PINNED="@dotenvx/dotenvx@2.18.0"

# Armor (dotenvx's hosted key vault) is how the TEAM shares keys: a teammate
# runs `dotenvx-armor login`, and dotenvx fetches the private key at decrypt
# time — no .env.keys on their disk at all. So Armor must stay ENABLED for
# people. CI is the opposite case: it has no Armor session, must never prompt,
# and gets its key from the DOTENV_PRIVATE_KEY_* secret — so it runs hermetic.
# (Forcing --no-armor everywhere is what locked an Armor-only teammate out of
# pull/diff/render entirely.)
if [ -n "${CI:-}" ] || [ "${PT_ENV_NO_ARMOR:-0}" = "1" ]; then
  DOTENVX_ISOLATION=(--no-armor --no-native)
else
  DOTENVX_ISOLATION=()
fi
# -fk is explicit because dotenvx resolves .env.keys relative to the CWD for
# some verbs: without it, `decrypt` from the repo root fails on files it can
# `get` fine. Pass the key file when there is one and the CWD stops mattering.
# The arg list is assembled with length guards, never "${arr[@]:-}": on bash 3.2
# that expands an EMPTY array into one EMPTY ARGUMENT, which dotenvx parses as a
# bogus flag — it silently stopped resolving keys from Armor.
dx() {
  local verb="$1"; shift
  local args=("$verb")
  [ ${#DOTENVX_ISOLATION[@]} -gt 0 ] && args=("${args[@]}" "${DOTENVX_ISOLATION[@]}")
  [ -f "$API/.env.keys" ] && args=("${args[@]}" -fk "$API/.env.keys")
  args=("${args[@]}" "$@")
  if [ -x "$DOTENVX_BIN" ]; then
    "$DOTENVX_BIN" "${args[@]}"
  else
    bunx "$DOTENVX_PINNED" "${args[@]}"
  fi
}

# Machine- or deploy-managed keys: they live ON the box, never in a profile.
# PT_SOURCE_VERSION is stamped by deploy-bundle.sh; PUBLIC_HOST_IP is per node.
PRESERVE=(PT_SOURCE_VERSION PT_HOST_SOURCE_VERSIONS PUBLIC_HOST_IP)

die() { echo "error: $*" >&2; exit 1; }

# Temp files are tracked globally and cleaned once, on EXIT. A `trap … RETURN`
# inside a function looked tidier but under bash 5 it survives past that
# function: the trap fired again on the CALLER's return, where its `local`
# temp vars no longer exist, and `set -u` turned that into a fatal
# "tmp_live: unbound variable" — which aborted a CI deploy before the swap.
# macOS bash 3.2 does not reproduce it, so this only shows up on the runner.
TMPS=()
cleanup_tmps() { [ ${#TMPS[@]} -eq 0 ] || rm -f "${TMPS[@]}"; }
trap cleanup_tmps EXIT
mktmp() { local f; f="$(mktemp)"; TMPS+=("$f"); printf '%s' "$f"; }

# profile name → env file + ssh target of the control plane it configures
profile_file() {
  case "$1" in
    dev)     echo "$API/.env.dev" ;;
    staging) echo "$API/.env.staging" ;;
    prod)    echo "$API/.env.prod" ;;
    *)       die "unknown profile '$1' (dev|staging|prod)" ;;
  esac
}
profile_host() {
  case "$1" in
    dev)     echo "${PT_DEV_CP_SSH:-dev-cp}" ;;
    staging) echo "${PT_STAGING_CP_SSH:-staging-cp}" ;;
    prod)    echo "${PT_PROD_CP_SSH:-pt-cp}" ;;
    *)       die "unknown profile '$1' (dev|staging|prod)" ;;
  esac
}
# Probe rather than assume: dnah-cp logs in as a sudo user, pt-cp as root, and
# a new node could be either. One round trip settles it.
remote_sudo() {
  local host; host="$(profile_host "$1")"
  [ "$(ssh "$host" 'id -u' 2>/dev/null)" = "0" ] && echo "" || echo "sudo "
}

# Can we actually decrypt this profile? PROBE it — don't reason about where the
# key ought to live. It can come from three places and only the probe knows
# which one answered: an exported DOTENV_PRIVATE_KEY_* (CI), apps/api/.env.keys
# (local file), or Armor (team vault, no file on disk).
can_decrypt() {
  local p="$1" n
  n="$(dx get -f "$(profile_file "$p")" --format json 2>/dev/null | grep -oE '"[A-Z_0-9]+":' | wc -l | tr -d ' ')"
  [ "${n:-0}" -gt 1 ]
}
need_key() {
  local p="$1" var="DOTENV_PRIVATE_KEY_$(echo "$p" | tr '[:lower:]' '[:upper:]')"
  can_decrypt "$p" && return 0
  die "cannot decrypt the $p profile. Either log in to the team key vault
       (dotenvx-armor login), put $var in apps/api/.env.keys, or export it.
       See docs/env-management.md"
}

# Two tiers, on purpose. The FILE checks need no private key, so CI can run
# them on every PR and prove nothing plaintext was committed. The DECRYPT
# checks need a key and are skipped where there isn't one.
cmd_check() {
  local profiles=(dev staging prod) pub=() have_keys=1
  for p in "${profiles[@]}"; do
    local f; f="$(profile_file "$p")"
    [ -f "$f" ] || die "$f is missing"
    grep -q '^[A-Z_0-9]*="\?encrypted:' "$f" || die "$f has no encrypted values — run: bunx dotenvx encrypt -f $f"
    # No ${pub[-1]}: macOS ships bash 3.2, which has no negative subscripts.
    local this_pub; this_pub="$(grep -oE 'DOTENV_PUBLIC_KEY_[A-Z]+="[0-9a-f]+"' "$f" | head -1)"
    [ -n "$this_pub" ] || die "$f has no DOTENV_PUBLIC_KEY — it was never encrypted"
    pub+=("$this_pub")
  done
  [ "${pub[0]#*=}" != "${pub[1]#*=}" ] || die "dev and staging share a keypair — they must be distinct"
  [ "${pub[0]#*=}" != "${pub[2]#*=}" ] || die "dev and prod share a keypair — they must be distinct"
  [ "${pub[1]#*=}" != "${pub[2]#*=}" ] || die "staging and prod share a keypair — they must be distinct"
  echo "ok   keypairs are present and distinct"
  # A plaintext value in a committed profile is the failure this whole scheme
  # exists to prevent — fail loud, not quietly. The public key is the one line
  # that is meant to be readable.
  for p in "${profiles[@]}"; do
    local bad; bad="$(grep -E '^[A-Z_0-9]+=' "$(profile_file "$p")" \
      | grep -vE '^DOTENV_PUBLIC_KEY_[A-Z]+=' | grep -vE '^[A-Z_0-9]+="?encrypted:' | cut -d= -f1 || true)"
    [ -z "$bad" ] || die "$p profile has UNENCRYPTED values: $(echo "$bad" | tr '\n' ' ')— run: bunx dotenvx encrypt -f $(profile_file "$p")"
  done
  echo "ok   no plaintext values committed"

  # FILE POLICY over the whole repo, not just the two known profiles. gitleaks
  # matches credential SHAPES, so a .env full of custom-named 64-hex secrets
  # sails past it — that is precisely what happened with apps/api/.env.uitest on
  # 2026-07-25 (30 plaintext values, gitleaks: no leaks found). This check does
  # not care what a value looks like: if git TRACKS a .env* that is not one of
  # the allow-listed ciphertext/example files, it fails. Deterministic, and it
  # runs in CI with no key.
  local tracked_env allowed bad_files=""
  allowed=" apps/api/.env.dev apps/api/.env.staging apps/api/.env.prod apps/api/.env.example .env.example "
  tracked_env="$(git -C "$ROOT" ls-files 2>/dev/null | grep -E '(^|/)\.env($|\.)' || true)"
  for f in $tracked_env; do
    case "$allowed" in *" $f "*) continue ;; esac
    bad_files="$bad_files $f"
  done
  if [ -n "$bad_files" ]; then
    die "these .env files are TRACKED by git and are not allow-listed:$bad_files
       An env file in git must be dotenvx-CIPHERTEXT and listed in this check,
       or it must be gitignored. See docs/env-management.md."
  fi
  echo "ok   no unexpected .env files tracked by git"

  # Decrypt checks: whichever key source answers (Armor, .env.keys, exported
  # secret) is fine — CI has none of them and still passes the file checks.
  local decrypted=()
  for p in "${profiles[@]}"; do
    # Count output only after dotenvx exits successfully. On a missing key it
    # can print a JSON-shaped partial result before returning non-zero; counting
    # that stream used to mistake "40 encrypted fields" for a successful
    # decrypt, then the second invocation failed the keyless PR secret scan.
    local json; json="$(mktmp)"
    if dx get -f "$(profile_file "$p")" --format json > "$json" 2>/dev/null; then
      local n; n="$(grep -oE '"[A-Z_0-9]+":' "$json" | wc -l | tr -d ' ' || true)"
    else
      local n=0
    fi
    if [ "${n:-0}" -gt 1 ]; then
      echo "ok   $p — $((n - 1)) keys decrypt"
      decrypted+=("$json")
    else
      have_keys=0
    fi
  done
  if [ "$have_keys" = 1 ]; then
    node - "${decrypted[@]}" <<'NODE'
const fs = require('fs');
const names = ['dev', 'staging', 'prod'];
const envs = process.argv.slice(2).map((path) => JSON.parse(fs.readFileSync(path, 'utf8')));
const expected = {
  dev: {
    PT_PUBLIC_API_URL: 'https://api-dev.platinum.dev',
    PT_AUTH_BASE_URL: 'https://api-dev.platinum.dev',
    PT_PUBLIC_APP_ORIGIN: 'https://dev.platinum.dev',
    PT_SBX_DOMAIN: 'sbx-dev.platinum.dev',
    PT_SENTRY_ENV: 'dev',
  },
  staging: {
    PT_PUBLIC_API_URL: 'https://api-staging.platinum.dev',
    PT_AUTH_BASE_URL: 'https://api-staging.platinum.dev',
    PT_PUBLIC_APP_ORIGIN: 'https://staging.platinum.dev',
    PT_SBX_DOMAIN: 'sbx-staging.platinum.dev',
    PT_SENTRY_ENV: 'staging',
  },
  prod: {
    PT_PUBLIC_API_URL: 'https://api.platinum.dev',
    PT_AUTH_BASE_URL: 'https://api.platinum.dev',
    PT_PUBLIC_APP_ORIGIN: 'https://platinum.dev',
    PT_SBX_DOMAIN: 'sbx.platinum.dev',
    PT_SENTRY_ENV: 'production',
  },
};
const errors = [];
for (let i = 0; i < envs.length; i++) {
  const name = names[i], env = envs[i];
  for (const [key, want] of Object.entries(expected[name])) {
    if (env[key] !== want) errors.push(`${name}.${key} must be ${want}`);
  }
  if (env.PT_PRODUCTION !== '1') errors.push(`${name}.PT_PRODUCTION must be 1 for a hosted control plane`);
  const trusted = new Set(String(env.PT_AUTH_TRUSTED_ORIGINS || '').split(',').map((v) => v.trim()).filter(Boolean));
  for (const key of ['PT_PUBLIC_API_URL', 'PT_AUTH_BASE_URL', 'PT_PUBLIC_APP_ORIGIN']) {
    if (!trusted.has(env[key])) errors.push(`${name}.PT_AUTH_TRUSTED_ORIGINS must contain ${env[key]}`);
  }
}
const distinctKeys = [
  'DATABASE_URL', 'ADMIN_TOKEN', 'PT_BAUTH_SECRET', 'PT_SECRETS_KEY',
  'PT_SIG_PRIVATE_KEY', 'EDGE_HMAC_SECRET', 'PT_VSOCK_PROXY_TOKEN',
];
for (const key of distinctKeys) {
  const values = envs.map((env) => env[key]).filter(Boolean);
  if (values.length !== envs.length || new Set(values).size !== envs.length) {
    errors.push(`${key} must be present and distinct in dev, staging, and prod`);
  }
}
const storageNamespaces = envs.map((env) => `${env.PT_S3_ENDPOINT}/${env.PT_S3_BUCKET}/${env.PT_S3_PREFIX}`);
if (new Set(storageNamespaces).size !== envs.length) {
  errors.push('PT_S3 endpoint/bucket/prefix namespace must be distinct in dev, staging, and prod');
}
const volumeKeys = ['PT_VOLUME_S3_ENDPOINT', 'PT_VOLUME_S3_REGION', 'PT_VOLUME_S3_BUCKET', 'PT_VOLUME_S3_PREFIX', 'PT_VOLUME_S3_ACCESS_KEY', 'PT_VOLUME_S3_SECRET_KEY'];
const validVolumeBucket = (raw) => {
  const name = String(raw || '').trim();
  return name.length >= 3 && name.length <= 63
    && /^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(name)
    && !name.includes('..')
    && !/^\d+\.\d+\.\d+\.\d+$/.test(name);
};
const volumeNamespaces = [];
for (let i = 0; i < envs.length; i++) {
  const configured = volumeKeys.filter((key) => Boolean(envs[i][key]));
  if (configured.length !== 0 && configured.length !== volumeKeys.length) {
    errors.push(`${names[i]}.PT_VOLUME_S3_* must be either entirely unset or a complete configuration`);
    continue;
  }
  if (configured.length === volumeKeys.length) {
    if (!validVolumeBucket(envs[i].PT_VOLUME_S3_BUCKET)) {
      errors.push(`${names[i]}.PT_VOLUME_S3_BUCKET is not a valid DNS-compatible S3 bucket name`);
    }
    const volumePrefix = String(envs[i].PT_VOLUME_S3_PREFIX || '').trim().replace(/^\/+|\/+$/g, '');
    const casPrefix = String(envs[i].PT_S3_PREFIX || '').trim().replace(/^\/+|\/+$/g, '');
    if (!volumePrefix) errors.push(`${names[i]}.PT_VOLUME_S3_PREFIX must be nonempty`);
    const sameStore = envs[i].PT_VOLUME_S3_ENDPOINT === envs[i].PT_S3_ENDPOINT
      && envs[i].PT_VOLUME_S3_BUCKET === envs[i].PT_S3_BUCKET;
    const overlapsCas = volumePrefix && casPrefix && (
      volumePrefix === casPrefix
      || volumePrefix.startsWith(`${casPrefix}/`)
      || casPrefix.startsWith(`${volumePrefix}/`)
    );
    if (sameStore && overlapsCas) {
      errors.push(`${names[i]}.PT_VOLUME_S3_PREFIX must not equal, contain, or be contained by PT_S3_PREFIX in the same bucket`);
    }
    volumeNamespaces.push(`${envs[i].PT_VOLUME_S3_ENDPOINT}/${envs[i].PT_VOLUME_S3_BUCKET}/${volumePrefix}`);
  }
}
// Shared Volumes roll out one environment at a time. Requiring all three
// profiles to gain credentials simultaneously defeats that isolation and
// encourages copying a production storage boundary into lower lanes. Each
// configured lane must be complete above, and configured namespaces must
// remain distinct from one another.
if (new Set(volumeNamespaces).size !== volumeNamespaces.length) {
  errors.push('PT_VOLUME_S3 endpoint/bucket/prefix namespace must be distinct in dev, staging, and prod');
}
// JuiceFS CE 1.4.1 does not honor a synthetic third `--bucket` path segment:
// its real physical object namespace is the formatted filesystem name. Check
// that representation where the decrypted lane profile is available,
// and reject overlap with the CAS or object-FUSE namespace in the same store.
const overlapsNamespace = (a, b) => !!a && !!b && (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`));
// The optional per-host storage-node read-through. All four or none of them,
// and the endpoint is tailnet-only and TLS-only: the node presents a
// self-signed leaf pinned by _CA_FILE, so `http://` would silence the pin, and
// an address outside 100.64.0.0/10 is one no compute host has a private path
// to. See infra/scripts/juicefs-mount.sh for what the override actually does.
const juicefsReadViaKeys = [
  'PT_JUICEFS_S3_READ_VIA', 'PT_JUICEFS_S3_READ_VIA_ACCESS_KEY',
  'PT_JUICEFS_S3_READ_VIA_SECRET_KEY', 'PT_JUICEFS_S3_READ_VIA_CA_FILE', // gitleaks:allow -- configuration key names only
];
const JUICEFS_READ_VIA_RE = /^https:\/\/100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]+\.[0-9]+:[0-9]{4,5}$/;
const JUICEFS_READ_VIA_CA_RE = /^(\/[A-Za-z0-9._-]+)+$/;
const juicefsKeys = [
  'PT_JUICEFS_ENVIRONMENT', 'PT_JUICEFS_META_URL', 'PT_JUICEFS_META_PASSWORD',
  'PT_JUICEFS_META_TLS_CA_BASE64', 'PT_JUICEFS_META_TLS_CA_SHA256',
  'PT_JUICEFS_S3_ENDPOINT', 'PT_JUICEFS_S3_REGION', 'PT_JUICEFS_S3_BUCKET', 'PT_JUICEFS_S3_PROJECT_ID',
  'PT_JUICEFS_S3_PREFIX', 'PT_JUICEFS_S3_ACCESS_KEY', 'PT_JUICEFS_S3_SECRET_KEY', // gitleaks:allow -- configuration key names only
  'PT_JUICEFS_MOUNT_ROOT', 'PT_JUICEFS_CACHE_DIR', 'PT_JUICEFS_CACHE_SIZE_MIB',
  'PT_JUICEFS_FREE_SPACE_RATIO', 'PT_JUICEFS_LOG_DIR', 'PT_JUICEFS_FILESYSTEM_NAME',
];
for (let i = 0; i < envs.length; i++) {
  const env = envs[i], name = names[i];
  const enabled = String(env.PT_JUICEFS_VOLUMES_ENABLED ?? '0');
  if (!['0', '1'].includes(enabled)) errors.push(`${name}.PT_JUICEFS_VOLUMES_ENABLED must be 0 or 1`);
  if (enabled !== '1') continue;
  if (env.PT_JUICEFS_ENVIRONMENT !== ({dev: 'development', staging: 'staging', prod: 'production'})[name]) {
    errors.push(`${name}.JuiceFS environment must match its profile`);
    continue;
  }
  const missing = juicefsKeys.filter((key) => !String(env[key] ?? ''));
  if (missing.length) {
    errors.push(`dev.JuiceFS configuration is incomplete: ${missing.join(', ')}`);
    continue;
  }
  const physicalPrefix = String(env.PT_JUICEFS_S3_PREFIX).trim().replace(/^\/+|\/+$/g, '');
  const filesystemName = String(env.PT_JUICEFS_FILESYSTEM_NAME).trim();
  if (!/^[a-z0-9]([a-z0-9-]{1,61}[a-z0-9])$/.test(filesystemName)) {
    errors.push('dev.PT_JUICEFS_FILESYSTEM_NAME must be 3-63 lowercase letters, digits, or hyphens');
    continue;
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(String(env.PT_JUICEFS_S3_PROJECT_ID).trim())) {
    errors.push('dev.PT_JUICEFS_S3_PROJECT_ID must be a lowercase Scaleway project UUID');
    continue;
  }
  if (!physicalPrefix || physicalPrefix !== filesystemName) {
    errors.push('dev.PT_JUICEFS_S3_PREFIX must equal PT_JUICEFS_FILESYSTEM_NAME because it is the CE physical object namespace');
    continue;
  }
  const readViaPresent = juicefsReadViaKeys.filter((key) => String(env[key] ?? '').trim());
  if (readViaPresent.length && readViaPresent.length !== juicefsReadViaKeys.length) {
    errors.push(`${name}.PT_JUICEFS_S3_READ_VIA_* is all-or-none: supply ${juicefsReadViaKeys.join(', ')} together, or none of them`);
  } else if (readViaPresent.length) {
    if (!JUICEFS_READ_VIA_RE.test(String(env.PT_JUICEFS_S3_READ_VIA).trim())) {
      errors.push(`${name}.PT_JUICEFS_S3_READ_VIA must be an https tailnet (100.64.0.0/10) host:port`);
    }
    if (!JUICEFS_READ_VIA_CA_RE.test(String(env.PT_JUICEFS_S3_READ_VIA_CA_FILE).trim())) {
      errors.push(`${name}.PT_JUICEFS_S3_READ_VIA_CA_FILE must be an absolute path`);
    }
  }
  if (env.PT_JUICEFS_S3_BUCKET === env.PT_S3_BUCKET) {
    errors.push('dev.PT_JUICEFS_S3_BUCKET must differ from PT_S3_BUCKET');
  }
  const sameCAS = env.PT_JUICEFS_S3_ENDPOINT === env.PT_S3_ENDPOINT && env.PT_JUICEFS_S3_BUCKET === env.PT_S3_BUCKET;
  const casPrefix = String(env.PT_S3_PREFIX ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (sameCAS && overlapsNamespace(physicalPrefix, casPrefix)) {
    errors.push('dev.JuiceFS filesystem-name namespace must not overlap PT_S3_PREFIX in the same bucket');
  }
  const volumeComplete = volumeKeys.every((key) => Boolean(env[key]));
  if (volumeComplete && env.PT_JUICEFS_S3_BUCKET === env.PT_VOLUME_S3_BUCKET) {
    errors.push('dev.PT_JUICEFS_S3_BUCKET must differ from PT_VOLUME_S3_BUCKET');
  }
  const sameVolume = volumeComplete && env.PT_JUICEFS_S3_ENDPOINT === env.PT_VOLUME_S3_ENDPOINT && env.PT_JUICEFS_S3_BUCKET === env.PT_VOLUME_S3_BUCKET;
  const volumePrefix = String(env.PT_VOLUME_S3_PREFIX ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (sameVolume && overlapsNamespace(physicalPrefix, volumePrefix)) {
    errors.push('dev.JuiceFS filesystem-name namespace must not overlap PT_VOLUME_S3_PREFIX in the same bucket');
  }
}
if (errors.length) {
  for (const error of errors) console.error(`error: ${error}`);
  process.exit(1);
}
console.log('ok   decrypted profiles have isolated databases, secrets, URLs, domains, and storage namespaces');
NODE
  else
    echo "note cannot decrypt all profiles here — no key vault session, key file or exported key (file checks passed)"
  fi
}

cmd_ls()  { dx get -f "$(profile_file "$1")" --format json | grep -oE '"[A-Z_0-9]+":' | tr -d '":' | sort; }
cmd_get() { dx get "$2" -f "$(profile_file "$1")"; }
cmd_set() {
  local f; f="$(profile_file "$1")"
  dx set "$2" "$3" -f "$f" >/dev/null
  echo "set $2 in $(basename "$f") — commit the ciphertext, then deploy to apply"
}

# Onboarding a teammate. The repo gives them the ciphertext; the private key
# reaches them through Dotenv Armor, the team key vault dotenvx ships with:
# they run `dotenvx-armor login` and decrypt with NO key file on disk at all
# (this is how the Kortix repo works — it has no .env.keys anywhere).
#   keys push        put all profiles' keys into the team vault (one-time)
#   keys pull        fetch them onto this machine as apps/api/.env.keys
# The raw form (`keys dev`) stays for the case Armor can't cover — a machine
# with no vault session — and is per profile on purpose: `keys dev` runs
# everything locally, so only people who deploy ever need prod.
PT_ARMOR_TEAM="${PT_ARMOR_TEAM:-kortix}"
cmd_keys() {
  local which="${1:-}" mode="${2:-}" vars=()
  case "$which" in
    push|pull)
      local verb="$which" p profiles=(dev staging prod)
      [ -n "$mode" ] && profiles=("$mode")
      # NOT through dx(): it injects -fk, which `armor` has no option for and
      # answers by printing its help instead of doing anything.
      for p in "${profiles[@]}"; do
        if [ -x "$DOTENVX_BIN" ]; then "$DOTENVX_BIN" armor "$verb" -f "$(profile_file "$p")" --team "$PT_ARMOR_TEAM"
        else bunx "$DOTENVX_PINNED" armor "$verb" -f "$(profile_file "$p")" --team "$PT_ARMOR_TEAM"; fi
      done
      [ "$verb" = pull ] && [ -f "$API/.env.keys" ] && chmod 600 "$API/.env.keys"
      return 0 ;;
  esac
  case "$which" in
    dev)  vars=(DOTENV_PRIVATE_KEY_DEV) ;;
    staging) vars=(DOTENV_PRIVATE_KEY_STAGING) ;;
    prod) vars=(DOTENV_PRIVATE_KEY_PROD) ;;
    all)  vars=(DOTENV_PRIVATE_KEY_DEV DOTENV_PRIVATE_KEY_STAGING DOTENV_PRIVATE_KEY_PROD) ;;
    *)    die "usage: env.sh keys push|pull [profile]   (team vault — the normal way)
              env.sh keys <dev|staging|prod|all> [--print]  (raw key, no vault available)" ;;
  esac
  [ -f "$API/.env.keys" ] || die "no apps/api/.env.keys on this machine — ask a teammate to send you one"
  local out="" v
  for v in "${vars[@]}"; do
    local line; line="$(grep -m1 "^$v=" "$API/.env.keys" || true)"
    [ -n "$line" ] || die "$v is not in .env.keys"
    out="${out}${line}"$'\n'
  done
  # Clipboard by DEFAULT, never the terminal. A key echoed to a TTY ends up in
  # scrollback, screen shares, tmux logs and agent transcripts — which is
  # exactly how this command leaked a key the first time it ran. --print is the
  # deliberate override for a machine with no clipboard.
  local clip=""
  command -v pbcopy   >/dev/null 2>&1 && clip="pbcopy"
  [ -z "$clip" ] && command -v wl-copy >/dev/null 2>&1 && clip="wl-copy"
  [ -z "$clip" ] && command -v xclip   >/dev/null 2>&1 && clip="xclip -selection clipboard"
  if [ "$mode" != "--print" ] && [ -n "$clip" ]; then
    printf '%s' "$out" | $clip
    echo "copied $which key(s) to the clipboard — paste into their apps/api/.env.keys"
  else
    [ "$mode" = "--print" ] || echo "no clipboard tool found; printing (mind your scrollback)" >&2
    printf '%s' "$out"
  fi
  {
    echo "send it through a password manager (1Password), never chat or email"
    echo "they then run: cd apps/api && bun install && bun run env:check"
    [ "$which" = dev ] && echo "dev alone runs everything locally — hand over prod only to deployers"
  } >&2
}

cmd_pull() {
  local p="$1" f; f="$(profile_file "$p")"
  need_key "$p"
  umask 077
  { echo "# generated by infra/env.sh pull $p — plaintext, gitignored, do not commit"
    dx decrypt -f "$f" --stdout | grep -vE '^(#|DOTENV_PUBLIC_KEY)' | grep -vE '^\s*$' | filter_cp_juicefs
  } > "$API/.env.local"
  echo "wrote apps/api/.env.local from the $p profile ($(grep -c '^[A-Z]' "$API/.env.local") keys)"
}

# Decrypted profile → the exact bytes /etc/platinum.env should contain.
# JuiceFS has a split carrier by design: the control plane receives only a
# Deployment marker, display name and precomputed bootstrap fingerprint. Raw
# metadata/object-store/mount/cache configuration—and especially passwords and
# access keys—are rendered solely by `host-juicefs` into the root-only host
# carrier. Keep this filter at the deploy boundary, not just in TypeScript.
filter_cp_juicefs() {
  awk -F= '
    /^PT_JUICEFS_/ {
      if ($1 == "PT_JUICEFS_ENVIRONMENT" || $1 == "PT_JUICEFS_FILESYSTEM_NAME" || $1 == "PT_JUICEFS_BOOTSTRAP_CONFIG_FINGERPRINT") print;
      next;
    }
    { print; }
  '
}

render_body() {
  local p="$1"
  echo "# Rendered by infra/env.sh from apps/api/.env.$p — DO NOT EDIT ON THE BOX."
  echo "# Change values in the repo profile (bun run env:set) and redeploy."
  dx decrypt -f "$(profile_file "$p")" --stdout \
    | grep -vE '^(#|DOTENV_PUBLIC_KEY)' | grep -vE '^\s*$' | filter_cp_juicefs
}

cmd_diff() {
  local p="$1" host sudo_ tmp_live tmp_new
  host="$(profile_host "$p")"; sudo_="$(remote_sudo "$p")"
  need_key "$p"
  tmp_live="$(mktmp)"; tmp_new="$(mktmp)"
  ssh "$host" "${sudo_}cat /etc/platinum.env" > "$tmp_live"
  render_body "$p" > "$tmp_new"
  # Names + a changed/added/removed verdict. Values NEVER printed: a drift
  # report that leaks the secret it is reporting on is worse than no report.
  TMPS+=("$tmp_live.json" "$tmp_new.json")
  dx get -f "$tmp_live" --format json > "$tmp_live.json"
  dx get -f "$tmp_new"  --format json > "$tmp_new.json"
  PRESERVE="${PRESERVE[*]}" node -e '
    const live = require(process.argv[1]), want = require(process.argv[2]);
    const skip = new Set((process.env.PRESERVE || "").split(" "));
    const names = [...new Set([...Object.keys(live), ...Object.keys(want)])].sort();
    let drift = 0;
    for (const k of names) {
      if (skip.has(k) || k.startsWith("DOTENV_PUBLIC_KEY")) continue;
      const inLive = k in live, inWant = k in want;
      if (inLive && !inWant)      { console.log(`  on box only  ${k}`); drift++; }
      else if (!inLive && inWant) { console.log(`  profile only ${k}`); drift++; }
      else if (String(live[k]) !== String(want[k])) { console.log(`  differs      ${k}`); drift++; }
    }
    console.log(drift ? `\n${drift} key(s) drift between the profile and the box` : "in sync — the box runs exactly what the profile says");
    process.exit(0);
  ' "$tmp_live.json" "$tmp_new.json"
}

cmd_render() {
  local p="$1" apply="${2:-}" host sudo_ tmp
  host="$(profile_host "$p")"; sudo_="$(remote_sudo "$p")"
  need_key "$p"
  tmp="$(mktmp)"
  render_body "$p" > "$tmp"
  echo "── $p → $host:/etc/platinum.env"
  cmd_diff "$p"
  if [ "$apply" != "--apply" ]; then
    echo "(dry run — pass --apply to install)"
    return 0
  fi
  # Preflight ON THE BOX: never silently drop a key the running CP relies on.
  # PT_ENV_ALLOW_REMOVE=1 is the deliberate escape hatch for a real removal.
  local keys_new; keys_new="$(grep -oE '^[A-Z_0-9]+' "$tmp" | sort -u | tr '\n' ' ')"
  ssh "$host" "${sudo_}bash -s" <<REMOTE
set -euo pipefail
missing=""
for k in \$(${sudo_}grep -oE '^[A-Z_0-9]+' /etc/platinum.env | sort -u); do
  case " $keys_new ${PRESERVE[*]} " in *" \$k "*) ;; *) missing="\$missing \$k" ;; esac
done
# Unescaped on purpose: the LOCAL value is interpolated into the remote script.
# \${PT_ENV_ALLOW_REMOVE} would read the ssh session's env, which never has it.
if [ -n "\$missing" ] && [ "${PT_ENV_ALLOW_REMOVE:-0}" != "1" ]; then
  echo "refusing: these keys exist on the box but not in the profile:\$missing" >&2
  echo "add them to the profile, or re-run with PT_ENV_ALLOW_REMOVE=1 to drop them" >&2
  exit 1
fi
REMOTE
  # Carry the machine-managed keys over, then install atomically at 0600.
  local preserved; preserved="$(ssh "$host" "${sudo_}grep -hE '^($(IFS='|'; echo "${PRESERVE[*]}"))=' /etc/platinum.env || true")"
  { cat "$tmp"; [ -n "$preserved" ] && { echo; echo "# machine-managed — preserved from the box"; echo "$preserved"; }; } \
    | ssh "$host" "${sudo_}bash -c 'umask 077; cat > /etc/platinum.env.new
      ${sudo_}cp -a /etc/platinum.env /etc/platinum.env.bak.\$(date +%Y%m%d-%H%M%S)
      ${sudo_}chmod 600 /etc/platinum.env.new && ${sudo_}mv /etc/platinum.env.new /etc/platinum.env'"
  echo "installed. restart the CP to pick it up (deploy does this for you)."
}

# Render only the host data-plane configuration. This deliberately writes to a
# caller-supplied 0600 file and never stdout, so Actions logs cannot capture the
# credentials. Exit 3 means the lane has no Shared Volume storage configured;
# a partial configuration is always fatal.
cmd_host_volume() {
  local p="$1" out="$2" json rc
  need_key "$p"
  json="$(mktmp)"
  dx get -f "$(profile_file "$p")" --format json > "$json"
  umask 077
  if node - "$json" "$out" <<'NODE'
const fs = require('fs');
const [input, output] = process.argv.slice(2);
const env = JSON.parse(fs.readFileSync(input, 'utf8'));
const keys = [
  'PT_VOLUME_S3_ENDPOINT', 'PT_VOLUME_S3_REGION', 'PT_VOLUME_S3_BUCKET',
  'PT_VOLUME_S3_PREFIX', 'PT_VOLUME_S3_ACCESS_KEY', 'PT_VOLUME_S3_SECRET_KEY',
];
const present = keys.filter((key) => String(env[key] ?? '').length > 0);
if (present.length === 0) process.exit(3);
if (present.length !== keys.length) {
  console.error(`error: partial Shared Volume host config; missing ${keys.filter((key) => !present.includes(key)).join(', ')}`);
  process.exit(1);
}

for (const key of keys) {
  const value = String(env[key]);
  if (/[\r\n\0]/.test(value)) {
    console.error(`error: ${key} contains an unsafe control character`);
    process.exit(1);
  }
}
fs.writeFileSync(output, keys.map((key) => `${key}=${env[key]}\n`).join(''), { mode: 0o600 });
fs.chmodSync(output, 0o600);
NODE
  then
    echo "rendered six Shared Volume host keys to a 0600 carrier (values redacted)"
    return 0
  else
    rc=$?
    rm -f "$out"
    return "$rc"
  fi
}

# Keep JuiceFS credentials in their own root-only carrier. The bootstrap owner
# is always zero here: exactly one owner is selected by a CP lease command,
# never by a fleet-wide environment file.
cmd_host_juicefs() {
  local p="$1" out="$2" json rc
  case "$p" in dev|staging|prod) ;; *) die "unknown JuiceFS profile";; esac
  need_key "$p"
  json="$(mktmp)"
  dx get -f "$(profile_file "$p")" --format json > "$json"
  umask 077
  if node - "$json" "$out" "$p" <<'NODE'
const fs = require('fs');
const [input, output, profile] = process.argv.slice(2);
const env = JSON.parse(fs.readFileSync(input, 'utf8'));
const enabled = String(env.PT_JUICEFS_VOLUMES_ENABLED ?? '0');
if (!['0', '1'].includes(enabled)) throw new Error('PT_JUICEFS_VOLUMES_ENABLED must be 0 or 1');
if (enabled === '0') {
  fs.writeFileSync(output, 'PT_JUICEFS_VOLUMES_ENABLED=0\n', { mode: 0o600 });
  fs.chmodSync(output, 0o600);
  process.exit(0);
}
const keys = [
  'PT_JUICEFS_VOLUMES_ENABLED', 'PT_JUICEFS_ENVIRONMENT', 'PT_JUICEFS_META_URL',
  'PT_JUICEFS_META_PASSWORD', 'PT_JUICEFS_META_TLS_CA_BASE64', 'PT_JUICEFS_META_TLS_CA_SHA256',
  'PT_JUICEFS_S3_ENDPOINT', 'PT_JUICEFS_S3_REGION',
  'PT_JUICEFS_S3_PROJECT_ID',
  'PT_JUICEFS_S3_BUCKET', 'PT_JUICEFS_S3_PREFIX', 'PT_JUICEFS_S3_ACCESS_KEY', // gitleaks:allow -- configuration key names only
  'PT_JUICEFS_S3_SECRET_KEY', 'PT_JUICEFS_MOUNT_ROOT', 'PT_JUICEFS_CACHE_DIR',
  'PT_JUICEFS_CACHE_SIZE_MIB', 'PT_JUICEFS_FREE_SPACE_RATIO', 'PT_JUICEFS_LOG_DIR',
  'PT_JUICEFS_FILESYSTEM_NAME',
];
const missing = keys.filter((key) => !String(env[key] ?? ''));
if (missing.length) throw new Error(`incomplete JuiceFS config; missing ${missing.join(', ')}`);
if (String(env.PT_JUICEFS_ENVIRONMENT) !== ({dev: 'development', staging: 'staging', prod: 'production'})[profile]) throw new Error('JuiceFS environment must match the deployment profile');
if (String(env.PT_JUICEFS_MOUNT_ROOT) !== `/var/lib/platinum/juicefs/${profile}` || !String(env.PT_JUICEFS_META_URL).includes(`/juicefs_${profile}?`)) throw new Error('JuiceFS database and mount root must match the deployment profile');
if (String(env.PT_JUICEFS_BOOTSTRAP_OWNER ?? '0') !== '0') throw new Error('PT_JUICEFS_BOOTSTRAP_OWNER must be 0 in the shared carrier');
if (!['', '0', '1'].includes(String(env.PT_JUICEFS_GIT_WORKSPACES_ENABLED ?? ''))) throw new Error('PT_JUICEFS_GIT_WORKSPACES_ENABLED must be 0 or 1');
// JuiceFS Trash retention is optional in the profile: omitting it takes the
// declared default (1 day) that juicefs-bootstrap.sh and the host agent share.
// It is validated here so a typo cannot reach a host and silently widen the
// window in which deleted tenant bytes sit outside every volume's quota.
if (!/^(|0|[1-9]|[12][0-9]|30)$/.test(String(env.PT_JUICEFS_TRASH_DAYS ?? ''))) throw new Error('PT_JUICEFS_TRASH_DAYS must be an integer between 0 and 30');
// The apply gate is never rendered into the shared carrier: re-configuring a
// live filesystem's retention is a deliberate, operator-run action on the
// bootstrap owner, not fleet configuration.
if (String(env.PT_JUICEFS_TRASH_DAYS_APPLY ?? '')) throw new Error('PT_JUICEFS_TRASH_DAYS_APPLY must not be set in the shared carrier');
// The metadata backup: optional in the profile, off unless explicitly enabled.
// The OWNER flag is deliberately NOT renderable, for the same reason
// PT_JUICEFS_BOOTSTRAP_OWNER is forced to 0 below — which host takes the
// authoritative dump is a per-host designation, and the backup script already
// defaults it to the bootstrap owner.
if (String(env.PT_JUICEFS_META_BACKUP_OWNER ?? '')) throw new Error('PT_JUICEFS_META_BACKUP_OWNER must not be set in the shared carrier; it follows PT_JUICEFS_BOOTSTRAP_OWNER');
if (!['', '0', '1'].includes(String(env.PT_JUICEFS_META_BACKUP_ENABLED ?? ''))) throw new Error('PT_JUICEFS_META_BACKUP_ENABLED must be 0 or 1');
if (!/^(|0|[1-9][0-9]{0,3})$/.test(String(env.PT_JUICEFS_META_BACKUP_RETENTION_DAYS ?? '')) || Number(env.PT_JUICEFS_META_BACKUP_RETENTION_DAYS ?? 0) > 3650) {
  throw new Error('PT_JUICEFS_META_BACKUP_RETENTION_DAYS must be an integer between 0 and 3650');
}
if (!/^(|[1-9][0-9]{0,3})$/.test(String(env.PT_JUICEFS_META_BACKUP_RETENTION_MIN ?? '')) || Number(env.PT_JUICEFS_META_BACKUP_RETENTION_MIN ?? 1) > 1000) {
  throw new Error('PT_JUICEFS_META_BACKUP_RETENTION_MIN must be an integer between 1 and 1000');
}
if (String(env.PT_JUICEFS_S3_PREFIX).trim().replace(/^\/+|\/+$/g, '') !== String(env.PT_JUICEFS_FILESYSTEM_NAME).trim()) {
  throw new Error('PT_JUICEFS_S3_PREFIX must equal PT_JUICEFS_FILESYSTEM_NAME for JuiceFS CE physical object isolation');
}
if (!/^[a-z0-9]([a-z0-9-]{1,61}[a-z0-9])$/.test(String(env.PT_JUICEFS_FILESYSTEM_NAME).trim())) {
  throw new Error('PT_JUICEFS_FILESYSTEM_NAME must be 3-63 lowercase letters, digits, or hyphens');
}
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(String(env.PT_JUICEFS_S3_PROJECT_ID).trim())) {
  throw new Error('PT_JUICEFS_S3_PROJECT_ID must be a lowercase Scaleway project UUID');
}
// The per-host storage-node read-through: optional, all-or-none, tailnet-only.
// Rendered into the carrier when present so pointing one host's mount at a node
// is a configuration change rather than a hand-edit of /etc/platinum.
const readViaKeys = [
  'PT_JUICEFS_S3_READ_VIA', 'PT_JUICEFS_S3_READ_VIA_ACCESS_KEY',
  'PT_JUICEFS_S3_READ_VIA_SECRET_KEY', 'PT_JUICEFS_S3_READ_VIA_CA_FILE', // gitleaks:allow -- configuration key names only
];
const readViaPresent = readViaKeys.filter((key) => String(env[key] ?? '').trim());
if (readViaPresent.length && readViaPresent.length !== readViaKeys.length) {
  throw new Error(`PT_JUICEFS_S3_READ_VIA_* is all-or-none: supply ${readViaKeys.join(', ')} together, or none of them`);
}
if (readViaPresent.length) {
  if (!/^https:\/\/100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]+\.[0-9]+:[0-9]{4,5}$/.test(String(env.PT_JUICEFS_S3_READ_VIA).trim())) {
    throw new Error('PT_JUICEFS_S3_READ_VIA must be an https tailnet (100.64.0.0/10) host:port');
  }
  if (!/^(\/[A-Za-z0-9._-]+)+$/.test(String(env.PT_JUICEFS_S3_READ_VIA_CA_FILE).trim())) {
    throw new Error('PT_JUICEFS_S3_READ_VIA_CA_FILE must be an absolute path');
  }
}
const trimPrefix = (value) => String(value ?? '').trim().replace(/^\/+|\/+$/g, '');
const namespacesOverlap = (a, b) => !!a && !!b && (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`));
const jfsPrefix = trimPrefix(env.PT_JUICEFS_S3_PREFIX);
const sameStore = (endpoint, bucket) => String(endpoint ?? '').replace(/\/+$/, '') === String(env.PT_JUICEFS_S3_ENDPOINT).replace(/\/+$/, '')
  && String(bucket ?? '') === String(env.PT_JUICEFS_S3_BUCKET);
if (String(env.PT_JUICEFS_S3_BUCKET) === String(env.PT_S3_BUCKET) && String(env.PT_S3_BUCKET)) {
  throw new Error('JuiceFS bucket must differ from the CAS bucket');
}
if (sameStore(env.PT_S3_ENDPOINT, env.PT_S3_BUCKET) && namespacesOverlap(jfsPrefix, trimPrefix(env.PT_S3_PREFIX))) {
  throw new Error('JuiceFS physical filesystem-name prefix overlaps the CAS namespace');
}
// A metadata backup stored inside the namespace it describes shares that
// namespace's blast radius, which is the whole reason it is written elsewhere.
const metaBackupPrefix = trimPrefix(env.PT_JUICEFS_META_BACKUP_PREFIX);
const metaBackupBucket = String(env.PT_JUICEFS_META_BACKUP_BUCKET ?? '') || String(env.PT_JUICEFS_S3_BUCKET);
if (metaBackupPrefix) {
  if (metaBackupBucket === String(env.PT_JUICEFS_S3_BUCKET) && namespacesOverlap(metaBackupPrefix, jfsPrefix)) {
    throw new Error('PT_JUICEFS_META_BACKUP_PREFIX overlaps the JuiceFS object-data namespace');
  }
  if (String(env.PT_S3_BUCKET ?? '') && metaBackupBucket === String(env.PT_S3_BUCKET)) {
    throw new Error('JuiceFS metadata backups must not be written to the CAS bucket');
  }
  if (String(env.PT_VOLUME_S3_BUCKET ?? '') && metaBackupBucket === String(env.PT_VOLUME_S3_BUCKET)) {
    throw new Error('JuiceFS metadata backups must not be written to the object-FUSE Shared Volume bucket');
  }
}
const volumeKeys = ['PT_VOLUME_S3_ENDPOINT', 'PT_VOLUME_S3_BUCKET', 'PT_VOLUME_S3_PREFIX'];
const configuredVolume = volumeKeys.filter((key) => String(env[key] ?? '')).length;
if (configuredVolume !== 0 && configuredVolume !== volumeKeys.length) throw new Error('PT_VOLUME_S3 namespace is incomplete while rendering JuiceFS carrier');
if (configuredVolume === volumeKeys.length && String(env.PT_JUICEFS_S3_BUCKET) === String(env.PT_VOLUME_S3_BUCKET)) {
  throw new Error('JuiceFS bucket must differ from the object-FUSE Shared Volume bucket');
}
if (configuredVolume === volumeKeys.length && sameStore(env.PT_VOLUME_S3_ENDPOINT, env.PT_VOLUME_S3_BUCKET) && namespacesOverlap(jfsPrefix, trimPrefix(env.PT_VOLUME_S3_PREFIX))) {
  throw new Error('JuiceFS physical filesystem-name prefix overlaps the object-FUSE Shared Volume namespace');
}
const metaBackupKeys = ['PT_JUICEFS_META_BACKUP_ENABLED', 'PT_JUICEFS_META_BACKUP_BUCKET', 'PT_JUICEFS_META_BACKUP_PREFIX', 'PT_JUICEFS_META_BACKUP_RETENTION_DAYS', 'PT_JUICEFS_META_BACKUP_RETENTION_MIN'];
for (const key of [...keys, 'PT_JUICEFS_FILESYSTEM_UUID', 'PT_JUICEFS_TRASH_DAYS', ...metaBackupKeys, ...readViaKeys]) {
  const value = String(env[key] ?? '');
  if (value && /[\r\n\0]/.test(value)) throw new Error(`${key} contains an unsafe control character`);
}
const lines = keys.map((key) => `${key}=${env[key]}`);
lines.splice(2, 0, 'PT_JUICEFS_BOOTSTRAP_OWNER=0');
if (String(env.PT_JUICEFS_FILESYSTEM_UUID ?? '')) lines.push(`PT_JUICEFS_FILESYSTEM_UUID=${env.PT_JUICEFS_FILESYSTEM_UUID}`);
if (String(env.PT_JUICEFS_GIT_WORKSPACES_ENABLED ?? '')) lines.push(`PT_JUICEFS_GIT_WORKSPACES_ENABLED=${env.PT_JUICEFS_GIT_WORKSPACES_ENABLED}`);
if (String(env.PT_JUICEFS_TRASH_DAYS ?? '')) lines.push(`PT_JUICEFS_TRASH_DAYS=${env.PT_JUICEFS_TRASH_DAYS}`);
for (const key of metaBackupKeys) { if (String(env[key] ?? '')) lines.push(`${key}=${env[key]}`); }
for (const key of readViaKeys) { if (String(env[key] ?? '')) lines.push(`${key}=${env[key]}`); }
fs.writeFileSync(output, `${lines.join('\n')}\n`, { mode: 0o600 });
fs.chmodSync(output, 0o600);
NODE
  then
    echo "rendered lane-specific JuiceFS carrier to a 0600 file (values redacted)"
    return 0
  else
    rc=$?
    rm -f "$out"
    return "$rc"
  fi
}

case "${1:-}" in
  check)  cmd_check ;;
  ls)     cmd_ls "${2:?profile}" ;;
  get)    cmd_get "${2:?profile}" "${3:?KEY}" ;;
  set)    cmd_set "${2:?profile}" "${3:?KEY}" "${4:?VALUE}" ;;
  pull)   cmd_pull "${2:?profile}" ;;
  keys)   cmd_keys "${2:-}" ;;
  diff)   cmd_diff "${2:?profile}" ;;
  render) cmd_render "${2:?profile}" "${3:-}" ;;
  host-volume) cmd_host_volume "${2:?profile}" "${3:?output file}" ;;
  host-juicefs) cmd_host_juicefs "${2:?profile}" "${3:?output file}" ;;
  *)      sed -n '2,30p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
