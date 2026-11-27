# @platinum-dev/cli changelog

## 0.9.0

### Added
- `pt browser profile create|list|get|rm|upload|download`, `pt browser save-profile <id> <profile>`, and
  `pt browser create --browser-profile bpf_…`: saved cookies and localStorage that a new browser starts with.
- `pt mcp start` serves the browser tools: an agent creates a browser and drives it (navigate, read, click, type,
  screenshot, tabs) without CDP code. The default `read,exec,write` grant has 39 tools.
- `pt vol create --type block`, and `--bucket` to start a volume from a bucket. `pt vol source show|connect|test|sync|runs|disconnect`
  manages a volume's connected bucket. `pt vol mode NAME [drive|git]` shows or switches a volume's sync mode.
- `pt secret create --mode placeholder`: the sandbox env holds a `pt_secret_…` placeholder that the egress proxy swaps for the value.

### Fixed
- `-q` printed the full table on `pt sandbox snapshot`, `fork` and `clone`. It now prints only the new id, as `create -q` does,
  and `pt sandbox egress -q` prints nothing.
- `pt sandbox egress --help` had the two modes swapped. `--mode allow` reaches everything except `--cidrs`;
  `--mode deny` reaches only `--cidrs`. The CLI always sent what you typed; only the help text was wrong.
- `pt sandbox start|stop|pause|resume --timeout N` gave up after about 60 s, the most the API holds one wait, so a start of
  an archived sandbox returned still `starting`. They now keep polling until the target state or `--timeout`.
- `pt vol cp -r ./dataset data:/dataset` into an existing `/dataset` wrote `/dataset/dataset`. A directory upload now lands
  at the path you give, so a re-upload updates it in place; end the path in `/` to put the directory inside.
- `pt audit list --status` sent any value, and the API ignores one it does not know, so a typo listed every event. Values
  other than `ok`, `denied` and `error` are now refused.

## 0.8.2

### Fixed
- `pt sandbox network <id> --no-internet` did nothing: the CLI's flag parser reads `--no-x` as `x: false`, so the flag never
  reached the request and the CLI sent an empty policy, which clears it and leaves the sandbox open. It now sends
  `allow_internet_access: false`. `pt login --no-browser`, `pt init --no-browser` and the global `--no-input` had the same bug.
- `pt sandbox stop|start|pause|resume` printed `stopped` (or `started`) while the sandbox was still on its way there. They now
  wait for the target state, as `create` does (`--no-wait` and `--timeout` work the same), and print the state reached.
- `pt sandbox create` showed `-` for cpu, ram_mb and template; it now shows what the sandbox got.
- A command that hit the organization's rate limit failed at once with `429 too many write requests`. The CLI now
  retries a 429 up to 3 times, waiting as long as the server's `Retry-After` says (at most 10 s) or 0.5 s, 1 s, 2 s,
  like the SDKs. The limiter refuses before running anything, so a retried write runs once.

## 0.8.1

### Fixed
- The npm page linked only to the source repository, which is private, so the link returned 404 for every visitor and the
  page had no link to the docs. `homepage` now points at platinum.dev/docs/cli, and the README links to platinum.dev.
- The README command table now lists `pt browser`, `pt vol`, `pt secret` and `pt sandbox events`.

## 0.8.0

### Added
- `pt browser create|list|get|pause|resume|cdp-url|rm` manages browsers: headless Chromium
  driven over a CDP URL. `create` and `resume` print the CDP URL, which is a credential;
  `cdp-url --rotate` invalidates every earlier URL.
- `pt sandbox events <id>` shows what happened to a sandbox (failed starts, retries, disk
  pressure), newest first. `--limit` and `--before` page through it.
- `pt sandbox create --residential-proxy on|<country>` and `pt sandbox network
  --residential-proxy` send the sandbox's web traffic out through a residential IP;
  `--residential-bypass` names hosts that are dialed directly.
- `pt vol du NAME:/folder` shows a folder's size and whether a `sub_path` mount of it fits the
  folder-mount cap.

### Changed
- `pt sandbox create` waits on the server instead of polling, and `pt sandbox wait` no longer
  answers up to 0.75 s late.
- `pt sandbox get` and `pt sandbox list` show `memory_saved` once a stop reported it.
- `pt sandbox list -o json` prints the same fields as the table view.

### Fixed
- `pt sandbox cp` to a directory (a trailing slash, or an existing directory) writes the file
  under its own name, as cp(1) does.
- `pt secret get|update|rotate|rm` take a secret's name as well as its id.
- `pt sandbox create` and `pt sandbox shell` with no `-t`, in an organization with no ready
  template yet, create from the API's default instead of refusing: the first one builds the
  default template.
- `pt sandbox wait` on a stopped or archived sandbox fails at once (start it first) instead of
  spinning to `--timeout`, as the SDK's `waitState` does. `--state paused` waits for the `stopped`
  the API reports, and an unknown `--state` is refused with the list of states.

## 0.7.0

### Added
- `pt worker deploy` runs stock `celld deploy` against the Worker's storage, so a Worker deploys exactly as it does upstream.
- `pt worker credentials <name>` prints scoped storage credentials; `--env` exports them with the fleet, so `celld r2` and `celld cell list` work after an `eval`.
- `pt worker rm <name>` deletes a Worker's folder. It is refused, with the reason, while the Worker still has cells.
- `pt sandbox expose <id> <port> --tcp` exposes a raw TCP port and prints its public `host:port`; `--proxy-protocol` sends the guest the client address.

### Fixed
- `pt worker deploy --no-activate` now uploads without changing the active version, including an unchanged-code redeploy. With celld installed, the flag is refused before credentials are requested or celld runs.
- `pt api -d -` and `pt api --data -` now read piped stdin instead of sending an empty body. Literal, file and stdin bodies are sent unchanged (including JSON strings and `null`), and stdin read errors fail before the request.
- `pt api <absolute-url>` no longer sends your API key to an origin other than the configured API. It refuses instead; use a path, or `--api-url` to target another control plane.
- `--debug` no longer prints credentials from request bodies: env var values, tokens, passwords, keys and secret `value` fields show as `[redacted]`, and a non-JSON body is logged as its size only.
- `pt shell` / `pt sandbox terminal` open the terminal at the sandbox's `api_url` only when it passes the SDK's origin rule (see the SDK changelog); otherwise they stay on the configured API.

## 0.6.0

### Added
- `pt login --org <slug|id>` picks which of your organizations the new key belongs to.
- `pt vol mode NAME [drive|git]` shows or switches a volume's sync mode; `pt vol create --mode`.
- `pt vol stat`, `pt vol attach` and `pt vol detach`.
- `pt sandbox exec --timeout <secs>` sets the command deadline (capped by the API).

### Changed
- Sandbox and template commands take a name as well as an id (`exec`, `get`, `template get/rm`).
- `pt sandbox get` / `create`, `pt template get/list/build/update` and `pt sandbox snapshots`
  print user-facing fields only, in every output format. Host paths, host ids, guest IPs,
  object-store keys, signatures and env values are no longer shown.

### Fixed
- An exec that hits its deadline prints its output, says it timed out and exits 124
  (was a silent 255); other failures exit with the command's status or 1.
- `pt sandbox fs write ID PATH 'text'` writes the text argument (it used to write stdin).
- Large volume uploads go through the block upload protocol, retry over slow links, and
  Ctrl-C cancels the upload cleanly (exit 130).
