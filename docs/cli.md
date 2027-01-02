---
icon: TerminalWindow
title: CLI
description: The pt command manages sandboxes, volumes, templates, browsers, secrets and webhooks from your terminal.
---

The Platinum CLI is the `pt` command. It manages sandboxes, volumes, templates, browsers, secrets and webhooks from a terminal, a script or CI.

```bash
npm install -g @platinum-dev/cli
pt init
pt sandbox create -t pt-base
```

The CLI needs Node 18 or later. `pt update` installs the latest published version.

## Authenticate

`pt login` opens the dashboard in your browser. You approve the request, and the dashboard sends a new API key back to the CLI. The CLI stores the key in `~/.config/platinum/credentials`, with mode `0600`.

| Command | What it does |
| --- | --- |
| `pt init` | Logs in when needed, then prints the next steps |
| `pt login [--org org] [--no-browser] [--token pt_live_…]` | Logs in. `--no-browser` asks you to paste a key from the dashboard. `--token` saves a key you already have |
| `pt configure [--token pt_live_…] [--region r]` | Saves a key and a default region for a profile, without a browser. It checks the key first |
| `pt logout` | Removes the stored key of the current profile |
| `pt whoami` | Shows the user, organization, role, profile, API URL and enabled features |

In CI, set the key in the environment. The environment wins over the stored key, and nothing is written to disk.

```bash
export PLATINUM_API_KEY=pt_live_…
pt sandbox list
```

Create a key with fewer scopes for automation, for example `pt key create --name ci --scope sandboxes:read --expires-in 30`. See [API keys](api-keys.md).

A CI job can log in with its own OIDC token instead of a stored key. `pt auth oidc exchange` trades the token for a short-lived key and stores it for the profile.

| Command | What it does |
| --- | --- |
| `pt auth oidc exchange --token <jwt\|@file\|$ENV\|->` | Trades a GitHub Actions, GitLab or Buildkite job token for a short-lived key. `--print-key` prints the key instead of storing it |
| `pt auth oidc exchange --github [--audience aud]` | Does the same in GitHub Actions, and fetches the job's token itself. The job needs `permissions: id-token: write` |
| `pt auth oidc exchange … --org-id org` | Picks the organization when the token matches trusts of more than one. Without it, the API answers 409 `ambiguous_org` |
| `pt auth oidc trusts create --issuer url --audience aud --subject glob --scope s [--claim k=glob] [--ttl 15m] [--name label]` / `ls` / `rm <id>` | For organization admins. Sets which tokens the organization accepts, and the scopes and lifetime of the keys they get. `rm` revokes every key the trust minted and prints how many |

## Set flags, environment and profiles

Every command takes these flags.

| Flag | Meaning |
| --- | --- |
| `-o, --output table\|json\|yaml` | Output format. The default is `table` |
| `-q, --quiet` | Minimal output. `pt sandbox create -q` prints only the id |
| `--profile <name>` | The profile to use |
| `--api-url <url>` | The API base URL |
| `--no-input` | Never prompt |
| `--debug` | Log each HTTP request to stderr |

| Variable | Meaning |
| --- | --- |
| `PLATINUM_API_KEY` | The API key. `PT_TOKEN` also works |
| `PLATINUM_API_URL` | The API base URL. `PT_API_URL` also works. The default is `https://api.platinum.dev` |
| `PLATINUM_PROFILE` | The profile to use |
| `PLATINUM_OUTPUT` | The default output format |
| `PLATINUM_REGION` | The default region |
| `PLATINUM_WEB_URL` | The dashboard URL for `pt login` and `pt open`. The default is the API URL without its `api` label |
| `XDG_CONFIG_HOME` | Moves the config folder from `~/.config/platinum` |
| `NO_COLOR` | Turns off color in tables |

A flag wins over a variable, a variable wins over the profile, and the profile wins over the default.

The key in the environment wins over the stored one. When you pass `--profile` for a profile that has a different key of its own, the command is refused before it sends anything. Unset `PLATINUM_API_KEY` to use the profile's key, or drop `--profile` to use the key in the environment. `pt login`, `pt logout`, `pt configure` and `pt config` are not affected.

A profile keeps its own key, API URL, dashboard URL, region and output format. Use one profile for each organization.

| Command | What it does |
| --- | --- |
| `pt config get` | Shows the settings of the current profile |
| `pt config list` | Lists the profiles |
| `pt config use <profile>` | Makes a profile the default |
| `pt config set <url\|web\|region\|output> <value>` | Sets one setting of the current profile |
| `pt config url <url>` / `pt config web <url>` | Sets the API URL / the dashboard URL |

## Deploy a repository

See [Deploy to Platinum button](deploy-button.md).

| Command | What it does |
| --- | --- |
| `pt deploy <owner/name> [--ref branch] [--dir folder] [--key NAME] [--yes]` | Runs a GitHub repository that has a `platinum.json`. It shows the image, the size, the cost and each key's hosts, asks for each key without showing it, asks before it starts anything, and prints the private link. `--key NAME` reads that key from the environment variable `NAME` instead |

## Manage sandboxes

See [Sandboxes](sandboxes.md).

| Command | What it does |
| --- | --- |
| `pt sandbox create [-t template \| --image ref] [--name n] [--cpu N] [--ram MB] [--disk GB] [--gpus N] [--region r] [--env K=V,K2=V2] [--secret name] [-v NAME:/mount] [--parent id] [--ttl 1h] [--auto-stop 10m] [--expose 8080] [--no-wait] [--timeout s]` | Creates a sandbox and waits until it is `running` (default 120 s). Without `-t`, it picks a ready template in your organization. `--image` starts from a pinned image instead, and the first create builds it. `--auto-stop` stops it after that long idle. `--expose` opens ports behind private links and prints them. `--ttl` is a hard lifetime, 60 s to 24 h: the sandbox is deleted, not stopped, at its end |
| `pt sandbox list [--state s] [--parent id] [--roots] [--limit n]` | Lists sandboxes (default 50) |
| `pt sandbox get <id\|name>` | Shows one sandbox |
| `pt sandbox children <id>` | Lists the sandboxes created with this one as their parent |
| `pt sandbox rename <id> <name>` | Renames a sandbox. `--clear` removes the name |
| `pt sandbox ttl <id> <lifetime>` | Sets a hard lifetime counted from now (`90s`, `30m`, `2h`, `1d`; 60 s to 24 h). The sandbox or runner is deleted at its end. It extends or shortens the current one |
| `pt sandbox wait <id> [--state s] [--timeout s]` | Waits for a state (default `running`, 120 s) |
| `pt sandbox stop\|start\|pause\|resume <id> [--no-wait] [--timeout s]` | Changes the state and waits (default 120 s) |
| `pt sandbox resize <id> [--cpu N] [--ram MB] [--disk GB]` | Resizes a stopped sandbox, or grows the disk of a running one |
| `pt sandbox archive <id>` | Archives a sandbox. `start` brings it back |
| `pt sandbox rm <id>` | Deletes a sandbox |
| `pt sandbox metrics <id>` | Shows live CPU, memory and disk |
| `pt sandbox events <id> [--limit N] [--before id]` | Shows what happened to the sandbox, newest first (default 50, max 200) |

`pt sandbox create` also takes `--pool`, `--pool-fallback`, `--residential-proxy` and `--residential-bypass`. See [Networking](networking.md).

### Run commands in a sandbox

| Command | What it does |
| --- | --- |
| `pt sandbox exec <id> '<cmd>' [--timeout s]` | Runs a command and prints its output. The exit code is the command's. The default deadline is 30 s, and a timeout exits `124` |
| `pt sandbox exec <id> -- <program> <args…>` | Runs a program with arguments, without a shell |
| `pt sandbox run-code <id> '<code>' [--lang l] [--file f]` | Runs a snippet. `--lang` is `python` (default), `node`, `bash` or `sh`. Reads stdin when you give no code |
| `pt sandbox ps <id>` | Lists the [background processes](processes.md) of a running sandbox. One that exited normally stays for 10 minutes, less when many are started. Commands are shown as they were started, so pass secrets in the environment, not as arguments |
| `pt sandbox logs <id> --process <handle> [--tail N] [--follow]` | Prints what a background process wrote, stdout and stderr apart. The sandbox keeps the last 256 KiB of each. `--follow` keeps printing until the process exits, and Ctrl-C leaves it running. When it writes into a pipe and the reader leaves, it ends at the next output |
| `pt sandbox logs <id> [--source s] [--tail N]` | Prints what the command the sandbox starts at boot (its template's `entrypoint`) wrote, stdout and stderr together (default 200 lines, max 2000) |
| `pt sandbox ssh <id>` | Opens an interactive shell in a running sandbox. No SSH key is needed |
| `pt shell [-v NAME[:/mount][:ro]] [-t template] [--keep]` | Opens a shell in a new sandbox, with volumes at `/mnt/NAME`. The sandbox is deleted on exit unless you pass `--keep` |

A process started by `exec` stops when the command returns. For a server or a long job, use [processes](processes.md) from an SDK.

### Move files in and out

| Command | What it does |
| --- | --- |
| `pt sandbox cp ./local <id>:/path` | Copies a file into the sandbox. `pt sandbox cp <id>:/path ./local` copies it out |
| `pt sandbox fs ls\|read\|stat\|mkdir <id> <path>` | Lists, prints, stats or creates a path |
| `pt sandbox fs write <id> <path> [text] [--from file]` | Writes text, a local file or stdin |
| `pt sandbox fs rm <id> <path> [-r]` | Deletes a path |
| `pt sandbox fs find <id> <glob> [--path p] [--max n]` | Finds files by name. `--path` defaults to `/workspace` |
| `pt sandbox fs grep <id> <pattern> [--path p] [--max n]` | Searches file contents. Prints `file:line:content` |
| `pt sandbox fs replace <id> <find> <replace> [--path p] [--glob g]` | Replaces a regex across files |
| `pt sandbox fs watch <id> [path] [--interval ms] [--max-seconds s]` | Streams file changes. It ends after `--max-seconds` (default 300) |

See [Filesystem](filesystem.md).

### Expose ports and control egress

| Command | What it does |
| --- | --- |
| `pt sandbox expose <id> <port> [--ttl 30d]` | Exposes a port and prints its URL. The URL carries a token, which works for `--ttl` (default 1 day, at most 1 year) |
| `pt sandbox expose <id> <port> --tcp [--proxy-protocol] [--direct]` | Exposes a raw TCP port and prints `host:port`. A TCP port is always public |
| `pt sandbox unexpose <id> <port>` | Removes the exposure. Every token for it stops working |
| `pt sandbox revoke <id> <token> [--reason r]` | Revokes one token. The port stays exposed |
| `pt sandbox open <id> [port]` | Opens a port URL in your browser, and exposes the port first |
| `pt sandbox egress <id> --mode allow\|deny [--cidrs c1,c2]` | Sets the outbound policy for CIDRs |
| `pt sandbox egress-clear <id>` | Removes the outbound policy |
| `pt sandbox network <id> [--allow-out …] [--deny-out …] [--no-internet] [--header host:Name:Value] [--show]` | Sets the outbound policy by address, domain and header |

See [Networking](networking.md).

### Snapshot and fork

| Command | What it does |
| --- | --- |
| `pt sandbox snapshot <id>` | Snapshots the disk of a running sandbox |
| `pt sandbox snapshots <id>` | Lists its snapshots |
| `pt sandbox snapshot-rm <id> <snapshot>` | Deletes one snapshot |
| `pt sandbox restore <id> [--snapshot id] [--no-wait] [--timeout s]` | Rolls the sandbox back to a snapshot (the latest by default) |
| `pt sandbox fork <id> [--name n]` | Forks a running sandbox into a new one |
| `pt sandbox clone <id> [--snapshot id]` | Creates a sandbox from a snapshot |
| `pt sandbox backup <id>` | Backs up the filesystem off-host |
| `pt sandbox restore-from-backup <id>` | Boots the sandbox from its latest backup |

See [Snapshots](snapshots.md).

## Manage volumes

`pt vol` (or `pt volume`) manages volumes. An operand of the form `NAME:/path` is a path on a volume. Anything else is a local path.

```bash
pt vol cp -r ./dataset data:/dataset         # upload a folder
pt sandbox create -t pt-base -v data:/data
pt vol cp data:/out/report.pdf .             # download a file
pt vol log data                              # history, newest first
```

| Command | What it does |
| --- | --- |
| `pt vol create <name>` | Creates a volume |
| `pt vol list [--all] [--limit n]` | Lists volumes. `--all` includes temporary ones |
| `pt vol info <name>` / `pt vol mounts <name>` | Shows a volume / its live mounts |
| `pt vol rename <old> <new>` | Renames a volume. Mounts keep working |
| `pt vol mode <name>` | Shows the volume's `sync_mode` value |
| `pt vol delete <name>` | Deletes a volume and its history. Refused while it is mounted |
| `pt vol limits` | Shows the volume limits and usage of your organization |
| `pt vol ls <NAME:/dir> [-r] [--at ref]` | Lists a folder, at head or at a commit or tag |
| `pt vol cat <NAME:/file> [--at ref]` / `pt vol stat <NAME:/path>` | Prints a file / shows one path |
| `pt vol du <NAME:/folder>` | Shows the size of a folder |
| `pt vol cp <src> <dst> [-r] [--overwrite] [--at ref]` | Uploads, downloads, or copies inside a volume. `-` is stdin or stdout |
| `pt vol mv <NAME:/a> <NAME:/b> [--overwrite]` / `pt vol rm <NAME:/path> [-r]` | Moves / removes a path |
| `pt vol mount <name> <dir> [--read-only] [--at ref]` | Mounts a volume as a folder on this machine. See [Mount a volume on your machine](volumes-mount.md) |
| `pt vol unmount <dir>` | Saves pending writes, then unmounts |
| `pt vol log <name> [--limit n] [--before cursor]` | Shows the commit history (default 20) |
| `pt vol diff <name> [from] [to] [--path p]` | Shows the files changed between two commits |
| `pt vol tag <name> [tag] [ref] [-d]` | Tags a commit. Without a tag, it lists the tags |
| `pt vol restore <name> <ref>` | Makes a commit or tag the head again, as a new commit |
| `pt vol fork <name> <new> [--at ref]` | Creates a [branch](volumes-branches.md): a new volume from the latest files, or from a commit or tag |
| `pt vol s3 credentials [name] [--prefix p] [--write] [--ttl s]` | Prints [S3 credentials](volumes-s3.md#get-credentials) for your API key, or for one volume |
| `pt vol s3 config <name> [--set file] [--clear]` | Shows, replaces or removes a volume's [S3 settings](volumes-s3.md#set-cors-lifecycle-and-upload-rules) |
| `pt vol source connect <name> --bucket b [--provider p] [--prefix p]` | Connects [your own bucket](volumes-buckets.md) and imports it |
| `pt vol source show\|test\|runs\|disconnect <name>` | Shows, tests or disconnects the bucket, or lists its syncs |
| `pt vol source sync <name> [--export]` | Imports changes from the bucket, or exports changes to it |
| `pt vol attach <sandbox> NAME:/mount[:ro][:subdir=/path]` | Mounts a volume on a running sandbox |
| `pt vol detach <sandbox>:/mount [--no-commit]` | Unmounts a volume. It commits first unless you pass `--no-commit` |
| `pt vol commit\|pull\|status <sandbox>:/mount` | Commits a mount, pulls the latest head into it, or shows its state |
| `pt vol publish <name> [--mount id]` / `pt vol wait <name> <commit>` | Commits every read-write mount / waits until the mounts show a commit |

`pt sandbox create -v NAME:/mount[:ro][:subdir=/path]` mounts a volume at create. Repeat `-v` for more volumes. See [Volumes](volumes.md).

## Build templates

| Command | What it does |
| --- | --- |
| `pt template build <name> --image <ref> [--entrypoint cmd] [--wait]` | Builds a template from a container image |
| `pt template list` / `pt template get <id\|name>` | Lists templates / shows one with its build logs |
| `pt template update <id> [--version v] [--cpu N] [--ram MB] [--disk GB] [--entrypoint cmd]` | Changes the version or the sandbox defaults. Rebuild to change the image |
| `pt template rm <id\|name>` | Deletes a template |

`--cpu`, `--ram` and `--disk` on `build` set the sandbox defaults. `--size-mb` caps the root filesystem. `--region` pins the build to a region. `--wait` waits until the template is ready (`--timeout`, default 1800 s). See [Templates](templates.md).

## Manage browsers

`pt browser` manages browsers. `create`, `resume` and `cdp-url` print a CDP URL, which is a credential. See [Browsers](browsers.md).

| Command | What it does |
| --- | --- |
| `pt browser create [--name n] [--idle-timeout minutes] [--region r] [--browser-profile bpf_…] [--metadata key=value]` | Creates a browser and prints its CDP URL. `--idle-timeout 0` never pauses it. `--browser-profile` starts it from a saved profile. Repeat `--metadata` for more tags |
| `pt browser create --browser-profile bpf_… --persist` | Creates a browser that saves itself into the profile at every pause, delete, idle timeout and max-duration stop. See [Keep a profile up to date](browsers-profiles.md#keep-a-profile-up-to-date) |
| `pt browser create [--headful] [--cdp-access restricted] [--max-duration minutes] [--on-expire pause\|delete]` | `--headful` runs a real Chromium window. `--cdp-access restricted` keeps cookies out of reach of CDP clients ([Restricted CDP](browsers.md#restricted-cdp)). `--max-duration` caps the run time, then pauses or deletes |
| `pt browser create --start-url <url>` | Opens an http(s) URL in the browser's start tab before it prints the CDP URL. See [Open a page at create](browsers.md#open-a-page-at-create) |
| `pt browser create --web-bot-auth` / `--web-bot-auth-key <key-id>` | Signs every request under the platform's key / one of your signing keys. See [Web Bot Auth](browsers-identity.md#sign-requests-with-web-bot-auth) |
| `pt browser create --record` / `--viewport WIDTHxHEIGHT` | [Records](browsers-recordings.md) the tab the agent is on while the browser runs / sets a headless browser's [page viewport](browsers.md#set-the-viewport) |
| `pt browser create --extension bex_…` / `--credential name` | Loads up to 5 of your [extensions](browsers-extensions.md) / lets the browser sign in with saved logins, by name or id, and restricts its CDP. Both take a comma-separated list or repeat |
| `pt browser list [--limit n] [--offset n] [--metadata key=value]` / `pt browser get <id>` | Lists browsers, only those tagged with every pair when `--metadata` is given / shows one |
| `pt browser pause <id>` / `pt browser resume <id>` | Pauses (closes every CDP connection) / resumes and prints a fresh CDP URL |
| `pt browser cdp-url <id> [--ttl seconds] [--rotate]` | Mints a CDP URL (60 to 86400 s, default 3600). `--rotate` stops every earlier URL and live link |
| `pt browser live-url <id> [--mode view\|control\|drive] [--ttl seconds] [--cdp\|--screen]` | Prints a [live link](browsers-manage.md#share-a-live-view)'s page, its CDP URL with `--cdp`, or a headful browser's display stream with `--screen` |
| `pt browser revoke-live-url <id> <link-id>` | Revokes one live link. Open connections on it close |
| `pt browser handoff start <id> [--instructions text] [--timeout seconds] [--block input\|all] [--mode control\|drive]` / `status <id>` / `complete <id> [--failed] [--note text]` | [Hands the browser to a person](browsers-manage.md#hand-off-to-a-person) and back. `start` prints their live link |
| `pt browser rm <id>` | Deletes the browser and its profile |
| `pt browser recording list <id>` / `get <id> <recording-id>` / `download <id> <recording-id> [--out file]` / `rm <id> <recording-id>` | Lists a browser's [recordings](browsers-recordings.md) / prints one's MP4 URL / writes its MP4 to a file (mode 0600; `-` for stdout) / deletes it |
| `pt browser save-profile <id> <profile-id> [--require-origins o1,o2] [--min-cookies n]` | Saves the browser's cookies and localStorage into a [saved profile](browsers-profiles.md). Prints the cookie count and origins, never values. `--require-origins` makes it a [guarded save](browsers-profiles.md#guard-a-save): refused, and the profile kept, when the browser holds no cookie for an origin (fewer than `--min-cookies`) |
| `pt browser load-profile <id> <profile-id>` | Loads a profile into a running browser, replacing everything it stores; Chromium restarts. See [Load a profile into a running browser](browsers-profiles.md#load-a-profile-into-a-running-browser) |
| `pt browser profile release <id>` | Takes a profile back from the browser that holds it (`persist` or `exclusive`) |
| `pt browser profile create <name> [--sealed] [--metadata key=value]` / `list [--metadata key=value]` / `get <id>` / `rm <id>` | Manages saved profiles. `--sealed` makes a profile no key can download |
| `pt browser profile seal <id>` | [Seals](browsers-profiles.md#seal-a-profile) a profile. Permanent |
| `pt browser profile upload <id> <file.json>` / `download <id> [file]` | Replaces a profile with a Playwright `storageState` file / writes its state to a file (mode 0600) or stdout. The state holds live session cookies |
| `pt browser signing-key create [--name n] [--signature-agent url] [--private-key-file file]` | Creates a [Web Bot Auth signing key](browsers-identity.md#create-a-signing-key), generated or uploaded (`-` reads stdin). Never prints the private key |
| `pt browser signing-key list` / `get <id>` / `rotate <id> [--overlap seconds] [--private-key-file file]` / `rm <id>` | Lists, shows, rotates or deletes signing keys |
| `pt browser extension upload <file> [--name n] [--allow-permissions p1,p2]` | Uploads a [Chrome extension](browsers-extensions.md#upload-an-extension): a CRX, or a zip of its folder. `--allow-permissions` allows a dangerous permission by name, such as `debugger`. The file is at most 10 MiB, and not a symbolic link |
| `pt browser extension list [--limit n] [--offset n]` / `get <id>` | Lists (`--limit` 1 to 200) or shows extensions. `get` says why a [restricted browser](browsers-extensions.md#restricted-cdp-and-sealed-profiles) would refuse one |
| `pt browser extension rm <id> [--yes]` | Deletes an extension. Asks first; without a terminal it needs `--yes`. Browsers created with it keep their copy, but can no longer load a sealed profile or save into one, and one that persists into a sealed profile stops without saving |
| `pt browser credential create <name> --origin https://example.com [--username u] [--login-url url] [--totp]` | Saves a login your browsers sign in with. Asks for the password without showing it, or reads it from a pipe. `--totp` also asks for the TOTP secret of its 2FA codes; a pipe then holds two lines, the password first. Saved logins are turned on per organization |
| `pt browser credential list [--limit n] [--offset n]` / `get <name>` | Lists (`--limit` 1 to 200) or shows saved logins, by name or id. The username, the password and the TOTP secret are never shown |
| `pt browser credential update <name> [--name n] [--origin url] [--username u\|--clear-username] [--login-url url\|--clear-login-url] [--password] [--totp\|--clear-totp]` | Changes only what you name. `--password` and `--totp` take no value: each is asked for, or read from a pipe |
| `pt browser credential rm <name> [--yes]` | Deletes a saved login. Asks first; without a terminal it needs `--yes`. No browser can sign in with it any more, including those created with it. Browsers it already signed in are not signed out |

## Run CI work on runner VMs

`pt runner` creates CI runner VMs. A runner is an Ubuntu sandbox sized and placed for build and test work, and it is deleted at its TTL. Named caches are volumes, one per tag in your organization, and each runner mounts its own fork. `finish --success` keeps the runner's cache writes as the next version of each cache, and `--failure` drops them. Both delete the runner.

| Command | What it does |
| --- | --- |
| `pt runner create --size 2vcpu\|4vcpu\|8vcpu\|16vcpu\|32vcpu [--image ubuntu-2404\|ubuntu-2204] [--cache tag:/path[:size_gb]] [--ttl 1h] [--ssh-key key\|@file] [--env K=V] [--idempotency-key k] [--json]` | Creates a runner, waits until it runs and prints its id. `--cache` repeats, up to 8. A tag is 1 to 63 of `A-Z a-z 0-9 . _ -`, starting with a letter or digit, and `size_gb` is 1 to 1000. `--ttl` takes seconds or `30m`, `1h`, `1d` (default 1h, max 24h), and `pt sandbox ttl` moves it later. With `--idempotency-key` (8 to 255 characters), a retried create with the same key and flags gets the first runner back instead of a second VM |
| `pt runner run <id> -- <cmd…> [--cwd dir] [--env K=V] [--timeout 30m]` | Runs a command as a managed process, streams its output and exits with its status. The first Ctrl-C goes to the command |
| `pt runner ssh <id>` | Opens a shell in a runner. A GitHub Actions job id or job URL opens the VM running that job |
| `pt runner finish <id> --success\|--failure` | Keeps or drops the runner's cache writes, then deletes it. Prints each cache's outcome. A cache that did not stop cleanly is discarded even with `--success`, and the reason is shown. Exits non-zero if the runner could not be deleted. The verdict on its caches stands, and its TTL deletes it |
| `pt runner rm <id>` | Deletes a runner without a finish. Its cache writes are dropped |
| `pt runner caches ls` / `rm <tag>` | Lists your organization's caches / deletes one and every version of it |
| `pt runner disks ls` / `rm <id> [--yes]` | Lists the [sticky disks](runners.md#keep-build-caches-on-a-sticky-disk) of your repositories / deletes one, so the next job starts with an empty disk. Jobs running now keep their copy, but its changes are not saved. `rm` needs an owner or admin. It asks first, and without a terminal it needs `--yes` |

```bash
id=$(pt runner create --size 4vcpu --cache npm:/root/.npm)
if pt runner run "$id" -- 'cd /src && npm ci && npm test'; then pt runner finish "$id" --success; else pt runner finish "$id" --failure; fi
```

### See what GitHub Actions jobs did

These commands read the [GitHub Actions jobs](runners.md) that ran on Platinum Runners. `<job>` is a GitHub job id or its `https://github.com/…/actions/runs/<run>/job/<job>` URL. A URL is checked: a job or run that is on record in another repository or run is refused.

| Command | What it does |
| --- | --- |
| `pt runner repos ls` | Lists the repositories that the GitHub app can see, with their settings |
| `pt runner repos sync` | Reads the repositories from GitHub again and applies the changes: a newly granted repository is turned on, and one that is no longer granted is turned off. Exits non-zero when GitHub did not answer for an installation. Needs an owner or admin |
| `pt runner repos enable <owner/name>` / `disable <owner/name> [--yes]` | Turns a repository on or off. For one that is off, no new runners are started. Its running jobs continue, and runners of the organization's other repositories may still take its jobs. `disable` asks first, and without a terminal it needs `--yes`. Both need an owner or admin |
| `pt runner usage [--range 1d\|7d\|30d] [--period YYYY-MM] [--by repo\|label\|workflow]` | Shows the finished jobs' minutes and cost, beside the price of the same minutes on GitHub-hosted runners. It is not the bill: a runner is also billed while it boots and waits for its job |
| `pt runner runs [--status ok\|fail\|cancelled\|running\|queued] [--repo owner/name] [--branch b] [--workflow w] [--label l] [--search text] [--range 1h\|2h\|4h\|12h\|1d\|2d\|7d] [--jobs] [--limit n] [--cursor c]` | Lists workflow runs, newest first, from the last day unless `--range` says otherwise. `--jobs` lists single jobs. `--status`, `--repo`, `--branch`, `--workflow` and `--label` repeat. With `-o json`, `next` is the `--cursor` of the next page. When GitHub did not report the runs of enough jobs of the last 7 days, the API lists single jobs instead, and a warning says so (`view` is `jobs`) |
| `pt runner runs <run>` | Shows one run and its jobs, each with its id, machine, queue time and duration. Takes a GitHub run id, or the URL of a run or of one of its jobs. Only a run's latest attempt is shown, and a URL of an earlier one is refused |
| `pt runner tests summary [--repo owner/name] [--days n]` | Shows the tests that ran over the last 1 to 90 days (default 14), their results and the failed ones, and the tests that failed most. Flaky and quarantined tests are counted as they are now, not for those days |
| `pt runner tests flaky [--repo owner/name]` / `quarantined [--repo owner/name]` | Lists the 20 flakiest tests with their ids / the quarantined ones |
| `pt runner tests quarantine <id>` / `unquarantine <id>` | Sets or takes away a test's quarantine mark, and prints its repository and name. Needs an owner or admin. The test still runs: the mark is for your workflows to read |
| `pt runner logs <job> [--grep text] [-i]` | Prints a finished job's log, without colors. `--grep` keeps the lines that contain a text (not a pattern), and `-i` ignores case. Of a log over 8 MiB only the last 8 MiB are read, with a warning on stderr. `--grep` exits 1 when no line matches, and 2 when no line matches in a log that was not searched whole. `-o json` carries `truncated` and `kept` (`all`, `tail` or `head`) |
| `pt runner resources <job>` | Shows a job's peak CPU, memory and disk, and whether its machine fits. Memory includes the page cache, so it reads high. With `-o json`, `points` has every sample, one each 30 seconds. Samples are kept for 14 days |
| `pt runner rightsize [--days n]` | Compares the peak of every job over the last 1 to 14 days (default 14) with its machine, and suggests a label. `a month` is what the change would cost (`+`) or save (`-`) at the same number of runs. The table has the largest saving first, and `-o json` keeps the API's order, the job that ran last first. The API returns at most 200 jobs, those that ran last; at 200 a warning says that bigger savings may be missing |

## Manage secrets

`pt secret` stores an organization credential that a sandbox can spend but never reads. See [Secrets](secrets.md).

The CLI never takes the value as a flag. It reads the value from a hidden prompt, or from stdin when there is no terminal.

```bash
printf 'Bearer %s' "$SEARCH_API_KEY" | pt secret create search-api --allow api.example.com --header authorization
pt sandbox create -t pt-base --secret search-api
```

| Command | What it does |
| --- | --- |
| `pt secret create <name> --allow h1,h2 --header a,b [--description d] [--on-echo block\|redact]` | Stores a secret. `--allow` takes exact hostnames. `--header` names the headers the value goes into |
| `pt secret list [--limit n] [--cursor c]` | Lists secrets. No command prints a value |
| `pt secret get <name\|id>` | Shows a secret and its live bindings |
| `pt secret update <name\|id> [--name n] [--description d] [--allow …] [--header …] [--on-echo …]` | Changes the metadata or the routing. Each list replaces the stored one |
| `pt secret rotate <name\|id>` | Stores a new value. Bound sandboxes keep their bindings |
| `pt secret rm <name\|id>` | Revokes every binding and erases the value |
| `pt secret bind <secret> --sandbox <id> [--alias name]` / `pt secret unbind <binding>` | Lets one sandbox spend a secret / revokes that |
| `pt sandbox secrets <id>` | Shows the secrets a sandbox carries |

A change to `--allow`, `--header` or `--on-echo` needs the `secrets:use` scope as well as `secrets:write`.

## Manage organizations

A key acts in one organization. To use another, log in with `pt login --org <org> --profile <name>`.

| Command | What it does |
| --- | --- |
| `pt org list` | Lists the organizations you belong to, with your role. `*` marks the one the key acts in. The key needs the `*` scope |
| `pt org current` | Shows the organization the key acts in, and your role there |
| `pt org create "<name>" [--save-profile p] [--idempotency-key k]` | Creates an organization you own. `--save-profile` also gets a full-access key for it and saves that as profile `p`, without printing it. The key expires when the key you used does. Repeat a create whose answer was lost with the same `--idempotency-key`: it finds the first organization and makes no second one |
| `pt org rename "<name>"` | Renames the organization the key acts in. Owners and admins only. The key needs the `*` scope. The slug does not change. A name that starts with a dash goes after `--`: `pt org rename -- "-Name"` |

## Manage keys, webhooks, billing and audit

| Command | What it does |
| --- | --- |
| `pt key create --name <n> [--scope a,b] [--expires-in days]` | Creates an API key and prints it once. The default scope is `*` |
| `pt key list` / `pt key rm <id>` / `pt key scopes` | Lists keys / revokes one / lists the scopes |
| `pt webhook create --url https://… [--events a,b]` | Adds an endpoint and prints its signing secret once |
| `pt webhook update <id> [--enable\|--disable] [--url u] [--events a,b]` | Pauses, resumes or changes a webhook |
| `pt webhook test <id>` / `pt webhook deliveries <id> [--status s]` / `pt webhook retry <id> <delivery>` | Sends a test event / lists deliveries / retries one |
| `pt webhook list` / `pt webhook rm <id>` | Lists / deletes webhooks |
| `pt billing account` / `usage` / `ledger [--limit n]` | Shows the account, the usage of this period, or the credit ledger |
| `pt billing invoices [--limit n] [--offset n]` / `pt billing invoice-pdf <id> [--out file]` | Lists invoices / saves one as a new PDF file. On macOS and Linux only you can read it. On Windows the folder decides that, so save it into a private folder. A file that exists already is never replaced. Owners and admins only |
| `pt billing limits [--limit USD] [--alert USD]` | Shows the limits, or sets the monthly limit and the alert. An empty value clears one |
| `pt billing auto-topup [--threshold USD --target USD] [--off] [--yes]` | Shows auto top-up, turns it on after asking, or turns it off. When it is on, the card it shows may be charged with nobody there |
| `pt billing packs` / `pt billing buy --pack <id>` / `pt billing buy --amount USD` | Lists credit packs / prints a link to a checkout page where a person pays. Charges nothing itself. Each run makes another link, and only the links that are paid are charged |
| `pt billing checkout <cs_id>` | Shows whether that checkout was paid. `pt billing buy` prints the id. Every known state exits 0, so a script must look for state `granted` with `-o json` |
| `pt audit list [--action prefix] [--actor id] [--status s] [--limit n]` | Lists audit-log events. Owners and admins only |
| `pt regions` | Lists the regions you can pass to `--region` |

See [API keys](api-keys.md), [Webhooks](webhooks.md), [Billing](billing.md) and [Audit log](audit.md).

## Manage your team

| Command | What it does |
| --- | --- |
| `pt member list` | Lists the members of your organization with their role and user id |
| `pt member invite <email> [--role admin]` | Emails an invitation. The default role is `member`, and only an owner can invite an admin. If a new invitation could not be emailed, it prints the link to pass on. An address that already has an invitation gets no second email or link |
| `pt member role <email\|user-id> <owner\|admin\|member> [--yes]` | Changes a member's role. Owners only. It asks before making an owner, as `rm` does |
| `pt member rm <email\|user-id> [--yes]` | Removes a member and revokes their API keys for the organization. It asks first, and needs `--yes` without a terminal |
| `pt member invites revoke <email> [--yes]` | Takes back every pending invitation of the address. It asks first, as `rm` does, with how many there are and their roles. It then says how many were revoked and how many were already gone, and exits 1 if one could not be revoked |
| `pt member invites list` | Lists the invitations it sent. Owners and admins only. The table shows a pending invitation past its end as `expired`; `-o json` and `-o yaml` keep the API's `pending`, with its `expiresAt`. It never prints an invitation's id, because the id is the code that accepts it |

An API key needs the `*` scope for these commands. Owners and admins can invite, revoke and remove, but only an owner can remove an owner or another admin. The person invited accepts in the dashboard.

## Connect an AI agent

`pt mcp` runs the Platinum MCP server and adds it to the config of a coding agent. See [MCP server & skill](agents.md).

| Command | What it does |
| --- | --- |
| `pt mcp init <claude\|cursor\|windsurf>` | Adds the server to the agent's MCP config. It writes no key |
| `pt mcp config [--with-token]` | Prints the config entry. `--with-token` puts your key in it as plain text |
| `pt mcp start [--permissions groups] [--readonly] [--sandbox id] [--confine-sandbox id]` | Runs the server on stdio. The agent starts this command |

## Call any endpoint

`pt api` sends an authenticated request to any route in the [API reference](/docs/api).

```bash
pt api /v1/sandboxes
pt api POST /v1/sandboxes -d '{"template":"pt-base"}'
pt api /v1/sandboxes/<id>/metrics -o yaml
```

| Command | What it does |
| --- | --- |
| `pt api [METHOD] <path> [-d json\|@file\|-] [--query "k=v&k2=v2"]` | Sends a request. The method is `GET`, or `POST` when you pass `-d` |
| `pt open` | Opens the dashboard |
| `pt completion bash\|zsh\|fish` | Prints a shell completion script |
| `pt update [--dry-run]` | Updates the CLI (`upgrade` also works) |

Run `pt <command> --help` for every flag of a command.

## Put it together

Create a sandbox, run a command in it, and delete it.

```bash
SBX=$(pt sandbox create -t pt-base -q)
pt sandbox exec "$SBX" 'echo hello'      # hello
pt sandbox rm "$SBX"
```

Build a template once, then create sandboxes from it.

```bash
pt template build py312 --image python:3.12-slim --wait
SBX=$(pt sandbox create -t py312 -q)
pt sandbox exec "$SBX" 'python3 -V'
```

Read JSON output in a script.

```bash
export PLATINUM_API_KEY=pt_live_…
pt sandbox list --state running -o json | jq -r '.[].id'
```
