# Install and sign in

> **Private beta**: enabled per organization by Platinum; ask an admin. The installer and releases are served only to members of an enabled organization.

## Install

`ptxp` is one binary for macOS and Linux. The installer downloads the release
for this computer, checks it against the release's `SHA256SUMS` and puts it in
`~/.local/bin/ptxp`.

It is private, so the download needs a Platinum API key of your organization
in `PLATINUM_API_KEY`. Keep the key out of command arguments; this sends it on
stdin:

```bash
printf 'Authorization: Bearer %s\n' "$PLATINUM_API_KEY" | curl -fsSL -H @- https://www.platinum.dev/ptxp/install.sh | sh
ptxp --version
```

If `~/.local/bin` is not on your `PATH`, the installer says so; add it in your shell's startup file.

## Sign in

```bash
ptxp login     # opens the browser: click Authorize
ptxp whoami    # who you are, which org
```

- `ptxp login` shares its login with the `pt` CLI (`~/.config/platinum`).
- No browser here: `ptxp login --no-browser` asks for a key on the terminal, and `ptxp login --token -` reads one from stdin. Never put a key in an argument.
- Several orgs: `ptxp login --org <org>`.
- `ptxp logout` revokes this computer's key; `ptxp logout --everywhere` also revokes the key your machines use.

## First run

- `ptxp` with no command sets up your computer on Platinum the first time, and shows it after that.
- `ptxp plan` shows what setup would move (agents, logins, shell, repositories) and the machine it would create. It changes nothing.
- `ptxp migrate` hands the setup to your coding agent; `ptxp migrate --print` prints its prompt.
- `ptxp onboard` runs the setup here, without an agent.

## Update

```bash
ptxp update --check   # is a newer ptxp out?
ptxp update           # install it (and the machine builds kept beside it)
ptxp version
```

A machine is never downgraded to an older `ptxp`. If `ptxp update` or the installer answers 404,
private downloads are not available to your account yet: ask an admin.

## Uninstall

```bash
ptxp hook uninstall     # the hook out of your rc files (ptxp hook off keeps it, switched off)
ptxp skill uninstall    # the ptxp skill, from your coding agents
ptxp logout             # revokes this computer's key
printf 'Authorization: Bearer %s\n' "$PLATINUM_API_KEY" | curl -fsSL -H @- https://www.platinum.dev/ptxp/install.sh | sh -s -- --uninstall
```
