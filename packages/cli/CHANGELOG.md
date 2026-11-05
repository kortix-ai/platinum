# @platinum-dev/cli changelog

## Unreleased

### Changed
- `pt sandbox create` waits on the server and answers the moment the sandbox is running, instead of polling every 1.5 s. On prod (2026-11-03, 5 runs each from Belgrade) the median create went from 2,436 ms with 0.7.0 to 1,205 ms.

### Fixed
- `pt sandbox start` and `resume` wait until the sandbox is running, and `stop` and `pause` wait until it is stopped. Before, `start` printed "started" while the sandbox was still starting, and the next `pt sandbox exec` could get 409 `sandbox_not_running`. The API holds the call for up to 60 s; a longer `--timeout` polls the rest. `--no-wait` returns at once, as before.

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
