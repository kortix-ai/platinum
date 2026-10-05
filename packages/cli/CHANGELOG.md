# @platinum-dev/cli changelog

## Unreleased

### Added
- `pt sandbox expose <id> <port> --tcp` exposes a raw TCP port and prints its public `host:port`; `--proxy-protocol` sends the guest the client address.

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
