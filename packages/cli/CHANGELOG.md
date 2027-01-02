# @platinum-dev/cli changelog

## Unreleased

### Added
- `pt deploy OWNER/NAME [--ref] [--dir] [--key NAME] [--yes]` runs a GitHub repository that has a `platinum.json`, as the
  Deploy to Platinum button does: it shows what runs and what it costs, asks for each key at a hidden prompt (or reads the
  environment variable of each `--key NAME`, never one the manifest picks), stores it as a secret only its hosts receive,
  starts the sandbox and prints its private link.
- `pt sandbox create --image REF` starts from an image instead of a template (the first create builds it), `--expose 8080`
  opens ports behind private links and prints them, and `--auto-stop 10m` stops it after that long idle.
- `pt app traces ID [--since 1h] [--slow 1s] [--errors] [--route R] [--cursor C]` lists the requests an app sent traces of, and
  `pt app trace ID TRACE` shows one step by step.
- `pt app domain redirect ID DOMAIN www.example.com` sends visitors of one of an app's domains to another; `--off` ends it.
- `pt app alert ls ID` lists an app's alerts, `pt app alert set ID KIND [--on] [--off] [--above N] [--for 5m] [--email on|off]
  [--webhook on|off]` changes one, and `pt app alert reset ID KIND` puts its default back.
- `pt app preview ls ID` lists the pull requests that have a preview of an app, wait for one, or had theirs deleted, and
  `pt app preview deploy ID NUMBER` deploys one.
- `--health-cmd "pg_isready -q"` on `pt app create`, `pt app deploy <folder>` and `pt app set`, and `health_cmd` in `platinum.toml`,
  are asked whether an app is well in place of its health path; `--health-path none` asks only whether its program runs. An app with
  `--access none` needs no port.
- `--access none` on `pt app create`, `pt app deploy <folder>` and `pt app set`, and `access = "none"` in `platinum.toml`, give an app no
  address, for a worker, a bot or a database. `pt app open` says so instead of asking for a deploy.
- `pt app log-target add --url URL [--format otlp|jsonl] [--app ID] [--header NAME]` sends the log lines of your apps, or of one, to a
  service of yours. `ls` shows how that goes, `test ID` sends one line now, `set ID` changes the address or the headers, `--resume`
  turns one on again that was switched off, and `rm ID` ends it. The values of headers are asked for or read from a pipe, never taken
  from the command line, and so is the address with `--url -`.
- `--start-cmd "node worker.js"` on `pt app create`, `pt app deploy <folder>` and `pt app set` is what an app starts with, in place
  of its image's own command; `pt app set --clear-start-cmd` goes back to the image's. A server that cannot set it yet is
  told apart, and nothing is deployed there.
- `start_cmd` and `release_cmd` in `platinum.toml` set the two commands of an app, as `--start-cmd` and `--release-cmd` do.
- `pt app template ls` lists programs that are ready to run as an app, and `pt app template deploy ID SLUG [--secret K=V] [--wait]`
  makes one. What the template needs and was not given is asked for without showing it; passwords made for the app are told once.
- `--watch-path apps/web --watch-path go.mod` on `pt app create` and `pt app set`: only a push that changes one of them deploys
  the app. `pt app set --clear-watch-paths` deploys on every push again. `pt app get` shows the last push that was left out.
- `pt app hook create ID` makes an app's deploy hook, a secret address that deploys it, and prints it once as a `curl` line;
  `--replace` ends the one it has, and `pt app hook rm ID` removes it.
- `pt app create NAME --repo URL` needs no `--port`: the app takes the one its Dockerfile exposes, else 3000.
- `--extra-port admin=9000` on `pt app create`, `pt app deploy <folder>` and `pt app set` has an app answer on another port too, at
  an address of its own, which `pt` prints. `pt app set --clear-extra-port` takes it off. A server that cannot do it yet is told apart in the same way.
  `extra_port = "admin=9000"` in `platinum.toml` does the same.
- `--replicas 3` on `pt app create`, `pt app deploy <folder>` and `pt app set`, and `replicas = 3` in `platinum.toml`: how many
  VMs run an app. `pt app set` changes it without a redeploy.
- `--env-file .env` on `pt app create`, `pt app deploy <folder>` and `pt app env` sets every variable of the file, each as a
  secret; `--plain LOG_LEVEL,NODE_ENV` names the ones that are none. It says which names it set, never a value. A line it cannot
  read, a name that is there twice and one the platform uses itself are refused with the number of the line, and nothing is set.
- `--replicas 1-5 --replicas-cpu 70`, and `replicas = "1-5"` with `replicas_cpu = 70` in `platinum.toml`: the platform chooses the
  number within the range, to keep the app's CPU under that percent. A server that cannot do it yet is told apart, and
  nothing is deployed there.
- `--image-user NAME` with `--image`, on `pt app create` and `pt app deploy ID`, is the login of a registry that asks for one. The
  password or access token comes from `PT_APP_IMAGE_TOKEN` or `--image-token`. Left out, an app keeps the login it has.
  `pt app set ID --clear-image-login` forgets it, from the next deploy on.
- `pt app project` groups apps that belong together: `ls`, `get ID`, `create NAME`, `rename ID NAME`, `rm ID`, and `deploy ID`, which
  deploys those of its apps that run without a saved edit. `pt app set ID --project PROJECT_ID` puts an app in one, `--clear-project`
  takes it out, and `pt app create` takes `--project`.
- `--start-timeout MINUTES` (1-15, usually 3) and `--release-timeout MINUTES` (1-30, usually 5) on `pt app create`, `pt app deploy
  <folder>` and `pt app set` are how long an app may take to start, and its release command to run; 0 goes back to the usual time.
  `pt app set` with these alone deploys nothing: they count from the next deploy. `start_timeout` and `release_timeout` in
  `platinum.toml` do the same.
- `pt sandbox expose --ttl 30d` sets how long a private link works, up to a year (default one day).

### Changed
- `--debug` shows no value of `headers` in a request and only the host of a `url`, as either can be a secret.
- `pt app set --sleep-after` also says that background jobs stop while the app sleeps.
- `pt app env`, `pt app set` and `pt app start` say when an app keeps the code it runs because its saved source is not live, and how to
  deploy that.

## 0.12.0

### Added
- `pt browser handoff start ID --mode drive`: the person's live page also has an address bar and opens and closes tabs.
- `pt member invite EMAIL [--role admin]`, `pt member role MEMBER ROLE`, `pt member rm MEMBER` and `pt member invites revoke EMAIL`
  manage who is in your organization. A member is an email or a user id. `rm`, `revoke` and making an owner ask
  first; pass `--yes` in a script.
- `pt member list` lists the members of your organization, and `pt member invites list` the invitations it sent.
- `pt sandbox create --gpus N [--gpu-type h100]` asks for GPUs, and for one model of them by name or PCI id.
- `pt app deploy .` deploys the folder you are in: it packs what git would commit, uploads it, creates the app on the first
  deploy and updates it after that. A folder without a Dockerfile is built by Railpack. `.env` files are never sent.
- `pt app create --repo URL [--branch] [--dockerfile] [--subdir] [--connection]` deploys a git repository, and `--secret` and
  `--build-env` set secrets and build variables. `pt app deploy` takes a new source (`--image`, `--repo`), `--wait` follows a
  deploy until it is live and fails when it is not, `pt app env` changes single variables, `pt app cancel` stops a deployment
  and `pt app logs --deployment ID` prints a build's log.
- `pt app create` and `pt app deploy .` take `--release-cmd "npm run migrate"`: a command run with `sh -c` once before each
  release goes live. If it fails, the release does not go live. `pt app set` changes it, or takes it away with
  `--clear-release-cmd`. `pt app cancel`, `rm`, `stop` and `rollback` say when the command of the deploy they ended may
  have run.
- `pt app env ID --secret KEY` asks for the value without showing it, or reads it from a pipe
  (`printf %s "$TOKEN" | pt app env ID --secret KEY`), so it is not in the shell's history. `--secret KEY=value` still works.
- `pt app exec ID 'cmd | pipe'` or `pt app exec ID -- cmd arg…` runs a command in the app's live VM, with `--cwd`, `--env` and
  `--timeout`, and exits with the command's status (124 at the deadline).
- Of an app on several VMs, `pt app exec` and `pt app logs` are of one, a healthy one unless `--vm ID` names another, and say which.
- `pt runner tests summary|flaky|quarantined` show the test results of GitHub Actions jobs, and
  `pt runner tests quarantine|unquarantine <id>` mark a test as quarantined, or not.
- `pt org list` shows the organizations you belong to and marks the one the key acts in. `pt org current` shows that one.
- `pt org rename "New Name"` renames the organization the key acts in. Owners and admins only.
- `pt runner runs` lists the GitHub Actions runs on Platinum Runners, by `--status`, `--repo`, `--branch`, `--workflow`,
  `--label`, `--search` and `--range`; `--jobs` lists single jobs and `pt runner runs <run>` shows one run and its jobs.
  `pt runner logs <job>` prints a finished job's log (the last 8 MiB of a longer one), and `--grep` only the lines that contain a text.
- `pt runner ssh` takes a job URL only from github.com or your own dashboard, and refuses one that names another repository.
- `pt runner resources <job>` shows the CPU and memory a job used, and `pt runner rightsize [--days n]` the size each job
  should ask for, with what the change costs or saves a month.
- `pt sandbox ps ID` lists the background processes of a sandbox: handle, pid, how each stands and its command.
- `pt sandbox logs ID --process HANDLE` prints what a background process wrote, and `pt sandbox logs ID` what the
  command the sandbox starts at boot (its template's entrypoint) wrote. `--tail N` prints only the last lines.
  `--process HANDLE --follow` keeps printing until the process exits.
- `pt runner create --size … [--image] [--cache tag:/path[:size_gb]] [--ttl 1h] [--idempotency-key k] [--json]`,
  `pt runner run <id> -- <cmd>` (streams, exits with the command's status), `pt runner finish <id> --success|--failure`
  (prints each cache's outcome; exits non-zero when the runner could not be deleted), `pt runner rm <id>` and
  `pt runner caches ls|rm <tag>`. `pt runner ssh` also takes a runner's own id.
- `pt billing invoices` lists the organization's invoices, and `pt billing invoice-pdf ID [--out FILE]` saves one as a PDF.
  It writes a new file and never replaces one. On macOS and Linux only you can read it; on Windows, save it into a private folder.
- `pt auth oidc exchange --token <jwt|@file|$ENV|-> [--org-id org]` (or `--github`) stores a short-lived key minted
  from a CI job's OIDC token; `pt auth oidc trusts create|ls|rm` manage which tokens an organization accepts.
- `pt runner usage` shows the minutes and cost of GitHub Actions jobs by repository, label or workflow, for a range or a month.
  `pt runner repos ls|sync|enable|disable` lists the repositories, reads them from GitHub again
  (which turns on what is newly granted and off what no longer is) and turns one on or off. `disable` asks first; `--yes` does not.
- `pt browser extension upload FILE [--name] [--allow-permissions]`, `list`, `get` and `rm` manage the Chrome extensions of your
  organization. `rm` asks first (`--yes` in a script).
- `pt browser credential create NAME --origin URL --username U [--login-url] [--totp]`, `list`, `get`, `update` and `rm` manage
  the saved logins your browsers sign in with. The password and the TOTP secret are asked for, or read from a pipe. `rm` asks
  first (`--yes` in a script).
- `pt browser create --extension bex_…` loads extensions, and `--credential NAME` lets the browser sign in with saved logins.
- `pt sandbox create --ttl 1h`: a hard lifetime, after which the sandbox is deleted. `pt sandbox ttl <id> 2h` sets a new
  one, counted from now.
- `pt billing auto-topup` shows auto top-up. `--threshold USD --target USD` turns it on after saying what the saved card can be
  charged and asking (`--yes` in a script), and `--off` turns it off.
- `pt vol mount NAME DIR` mounts a volume as a folder on this machine (Linux: FUSE; macOS: the built-in NFS
  client, no kernel extension), and `pt vol unmount DIR` unmounts it once pending writes are saved. A shared volume
  mounts read-write and shows other machines' changes within seconds; a block volume, `--at REF` or a read-only key
  mounts read-only. The `ptfs` binary is found on PATH or downloaded from its GitHub release and checked against
  the release's SHA256SUMS.
- `pt runner disks ls` lists the sticky disks that keep build caches between GitHub Actions jobs, and `pt runner disks rm <id>`
  deletes one. It asks first; `--yes` does not.
- `pt billing buy --pack ID` or `--amount USD` prints a link to a checkout page where a person pays for credits, and opens it
  on a terminal (not on Windows). It charges nothing itself. `pt billing packs` lists the packs, and `pt billing checkout ID` says whether
  a checkout was paid.

### Changed
- A sandbox name is looked up with one request, in an organization of any size, when the API can filter by name. With an
  older API, or an older region, the whole list is searched as before.
- A sandbox name that is not found is looked for once more in every region, including one the organization may no longer
  create in. If a region does not answer, the error says that the search was incomplete and names the region.

### Fixed
- `pt app list` shows all apps of an organization that has more than 200, and `pt app deploy FOLDER` finds the folder's app among
  all of them. Both knew the newest 200, without saying so.
- Stored keys that exist but cannot be read are an error. They used to count as no key, so another one could be used without a word.
  Commands that store a key, such as `pt login`, say so before they make one.
- `--no-profile`, `--no-api-url` and `--no-output` are refused as unknown flags by the commands that use the profile's settings or key.
- A key stored under a name such as `alice@example.com` or `my team` is found again. It was written but never read, and the next
  `pt login` for any profile dropped it. `pt login` refuses a name it could not read back, such as one with `=` in it.
- `--api-url` and `--apiUrl` with different values are refused, as one flag given twice.
- `--profile NAME` no longer acts with the key in `PLATINUM_API_KEY` or `PT_TOKEN` when the profile has a different key of its
  own. The command is refused before it sends anything, and says how to choose.
- `--profile`, `--api-url` or `--output` given twice with the same value is read as that value. The profile's region and other
  settings used to be dropped. Different values are refused.
- A sandbox name is refused while a region does not answer, because the sandbox meant may be there. It could resolve to
  another sandbox of the same name. The same goes for an organization with more than 5,000 sandboxes, where the search
  stops before the end, and for a list that keeps changing during the search or that
  the API does not give to its end. Ids work as before.
- `-o yaml` writes control characters as escapes. A name with a terminal sequence in it used to reach the terminal as it was.
- `-o yaml` quotes a string that YAML would read as something else, such as an empty one, `true` or `001`.
- Error text from the API is made safe for the terminal, for every command: messages, codes, hints and `--debug` lines. Control
  characters print as `?`, and each further line of a message starts with `  | `, so it cannot look like one of the CLI's own. So is
  the text of progress lines, such as those of `pt box move`.
- `pt billing` refuses a flag or word it does not know. `pt billing limits --limt 100` used to drop it and carry on.
  Also refused now: shortened flags (`--o json`), and a flag given twice with different values.
- Ctrl-C, Ctrl-D or a closed pipe at a question ends the command there, with exit code 130 for Ctrl-C and 1 otherwise. It used
  to exit 0, so a script took it as done.
- Two profiles that each have a box called `main` each get their own `pt box link`. The second got none, while `--status` said it ran.
  A link that an earlier version started is replaced by the next `pt box attach`; until then `--status` shows `running: null`
  for it, and `--stop` stops it.
- `pt box link` ends when its box is deleted. It used to ask for the box forever, and nothing could stop it.
  It connects again after a refused connection, such as a 502. On Node it used to stop trying.
- `pt app env` sends only the variables it changes. It used to read the whole list and send it back, which could remove a
  variable that was added in between.
- `pt box rm` asks with the box's id beside its name, since two names can look the same.
- Commands that open the browser (`pt login`, `pt open`, `pt app open`, `pt sandbox open`) pass the link on as one argument. On
  Windows a shell used to read it, which cut a link at `&`. Only https links are opened, and http ones on this computer; any
  other link is printed, without a name and password in it, and without what follows its `?` or `#`: the link of a private
  preview has its token there. So is a link that no program could open. `pt login` goes on then;
  it used to stop there. `pt login --no-browser`, and `pt login` over SSH, only print the link.
- `pt app rollback`, `start` and `restart` said they were done when they had only been queued.
- `pt app` and `pt billing` take these spellings again: a value after the last letter of a group (`-qo json`), `--no-debug` and
  `--apiUrl=URL` in front of the command, and a flag with its `--no-` form on one line, where the last one counts. The same flag twice with the same
  value is taken once; two different values are refused. A group of short flags goes in front of the command too
  (`pt -qo=json billing limits`).
- An empty argument (`pt app get ""`) is refused as empty by the commands that read their line strictly.
- `pt browser` refuses a flag or word it does not know, and does not repeat it: it can be a password
  in the wrong place. `pt browser list --limt 5` used to drop it and carry on. An empty value is refused too, except where a
  script can have nothing to pass, as in `--cursor "$next"` on a first page: there it counts as not given.
- `pt browser save-profile --require-origins` and `live-url --allowed-origins` refuse an empty place in their list, which was
  dropped, and `signing-key rotate --overlap` takes decimal digits only: a blank value was 0, which retires the old key at once.
- A global flag typed before the command (`pt --profile p runner run ID -- make`) is no longer moved after `--`, where it
  became part of the command.
- `pt login` returns as soon as you are logged in. It used to keep running until two minutes after it had started.

## 0.10.0

The CLI for the API as main serves it from b1cc11a2c (2026-12-06), the release that follows 2fbe8a4ff. 0.9.0 lacked everything below.

### Added
- `pt browser create --captcha auto|manual|off [--captcha-max-solves n] [--captcha-max-spend usd]` and
  `pt browser captcha solve <id>`; `--solve-captchas` clicks Cloudflare Turnstile checkboxes.
- `pt browser live-url <id> --mode drive` also opens, closes and moves tabs; `--allowed-origins o1,o2`
  (`--allow-subdomains`) keeps the pages on those origins while the link is connected.
- Full profiles: `pt browser profile create --full`, and `pt browser save-profile <id> <profile> --full` saves the whole
  profile directory as a new version (`--service-worker-cache` keeps service workers' Cache API storage).
- `pt browser create --browser-profile <id> --persist` makes the browser save itself into the profile at every stop,
  holding the profile until it is deleted. `pt browser load-profile <id> <profile-id>` loads a profile into a running browser, replacing
  what it stores.
- `pt browser create --start-url <url>` opens the URL in the browser's start tab before it prints the CDP URL.
- `pt browser save-profile <id> <profile> --require-origins o1,o2 [--min-cookies n]`: a guarded save, refused (and the
  profile kept) when the browser holds too few cookies for those origins.

## 0.9.0

The CLI as the API on api.platinum.dev serves it on 2026-12-04 (commit 448caa576). 0.8.2 lacked everything below.

### Added
- Browser console events are off by default, so pages cannot tell a CDP client is attached. `pt browser create
  --console-events` turns them on.
- `pt browser profile create|list|get|rm|upload|download`, `pt browser save-profile <id> <profile>` and
  `pt browser create --browser-profile bpf_…`: saved cookies and localStorage that a new browser starts with.
- `pt browser live-url <id>` (`--mode view|control`, `--ttl`, `--cdp`) prints a link to the browser's screen;
  `pt browser revoke-live-url` cuts one off. `pt browser handoff start|status|complete` hands the browser to a person
  (2FA, a CAPTCHA) and holds the agent's input until it ends.
- `pt browser create --headful`, `--cdp-access restricted` (CDP clients drive pages but cannot read cookies),
  `--max-duration <minutes>` and `--on-expire pause|delete`.
- `pt browser get` shows the browser's usage and estimated cost so far; `pt browser list` says when it is not showing
  every browser.
- `pt mcp start` serves the browser tools: an agent creates a Platinum browser and drives it (navigate, read, click,
  type, screenshot, tabs) without CDP code, and `browser_captcha_detect` names a CAPTCHA on a tab. The opt-in `solve`
  permission group adds `browser_captcha_solve` (Turnstile and the Cloudflare challenge page).
- `pt vol create --type sharedfs|block`, and `--bucket` to start a volume from a bucket. `pt vol source
  connect|sync|runs|disconnect` manage a volume's connected bucket.
- `pt secret create --mode placeholder`: the sandbox env holds a `pt_secret_…` placeholder that the egress proxy swaps
  for the value. `pt sandbox create --secret name=ENV_VAR` attaches one under that variable.
- `pt sandbox network <id> --blocked` prints the connections the sandbox's policy blocked.
- `pt runner ssh <job>` opens a shell in the VM running a GitHub Actions job.
- `pt browser signing-key create|list|get|rotate|rm` manage your organization's own Web Bot Auth keys: generated, or
  uploaded with `--private-key-file` (a PEM or JWK file, or `-` for stdin), never printed. `pt browser create --web-bot-auth`
  signs every request under the platform key, `--web-bot-auth-key <id>` under one of your keys.
- `pt browser create --metadata key=value` and `pt browser profile create <name> --metadata key=value` tag a browser or a
  saved profile; `pt browser list --metadata key=value` and `pt browser profile list --metadata key=value` show only the
  rows that carry every pair. Repeat the flag for more pairs.
- `pt browser profile create <name> --sealed` and `pt browser profile seal <id>` make a sealed profile: browsers still load
  it and save to it, and `download` is refused for every key. `pt browser profile list` shows a `sealed` column.
- Full browser profiles: `pt browser profile create <name> --full` and `pt browser save-profile <id> <profile-id> --full`
  keep a browser's whole Chromium profile directory (IndexedDB, service workers, saved passwords) as versions;
  `pt browser profile upload|download <id> <file> --archive` move a tar.zst of it; `pt browser profile versions <id>` and
  `pt browser profile rollback <id> <version>` list and restore versions.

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
