# @platinum-dev/cli changelog

## Unreleased

### Fixed
- `pt sandbox create` and `pt sandbox shell` with no `-t`, in an organization with no ready
  template yet, create from the API's default instead of refusing: the first one builds the
  default template.
- `pt sandbox wait` on a stopped or archived sandbox fails at once (start it first) instead of
  spinning to `--timeout`, as the SDK's `waitState` does. `--state paused` waits for the `stopped`
  the API reports, and an unknown `--state` is refused with the list of states.
- `pt box` wake: a `lost` or `failed-provision` box fails at once instead of after 180 s; a box
  that is stopping, archiving or migrating is waited out and then started, instead of always
  failing with "still archiving".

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
