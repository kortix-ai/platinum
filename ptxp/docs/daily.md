# Daily use

> **Private beta**: enabled per organization by Platinum; ask an admin.

## Windows

- The shell hook opens a new terminal window on your computer on Platinum only in the folders you chose, as a session that survives a dropped connection (Wi-Fi, laptop sleep). It reconnects by itself. Every other window is a plain local shell, with no delay and no output.
- Onboarding and `ptxp move` add the projects they move. Change the list yourself:

  ```bash
  ptxp hook add               # this folder and everything under it
  ptxp hook add ~/work/app '~/code/*'   # a folder, or a glob
  ptxp hook rm ~/work/app     # (or --all)
  ptxp hook list
  ptxp hook status            # on or off, the folders, and what a window here does
  ```

  A folder matches itself and every folder under it (`~/work/app` is not `~/work/apple`). An entry with `*`, `?` or `[…]` is a glob: `*` is any characters, `/` included, so `~/code/*` is everything under `~/code`. `~` is your home; a symlinked folder matches by either path. No folders: every window stays local.
- Plain `ptxp` in a hook folder opens a window there without asking.
- `ptxp attach` turns the current terminal into one. Run in a folder under your home, it opens in the same folder there (`~/code/app` is `/work/code/app`; a folder not there yet opens in its nearest parent that is). The hook and plain `ptxp` do the same.
- `ptxp tabs` lists the sessions; `ptxp attach --tab <tab>` reattaches one; `ptxp attach --keep` leaves the session running when the window closes.
- A local shell in one of those folders: `PT_LOCAL=1` for one window, or `ptxp hook off` for every window until `ptxp hook on` (the folders are kept).
- When the primary machine is busy, a new window says so in one line. `ptxp config set new-window auto|ask|here` changes what it does.

## Ports and links

- A server listening on your computer on Platinum (a dev server on `:3000`) is on this computer's `localhost:3000` within a second.
- When this computer already uses the number (its own Postgres on 5432), the port is shifted (to `localhost:5433`) and moves back once the number is free. `ptxp ports` lists every port with its local URL and why one is shifted; `ptxp ports --watch` keeps the list on screen; `ptxp ports --take 5432` names what holds 5432 here and moves your port there once it is free.
- Links opened on your computer on Platinum (`gh auth login`, OAuth) open in your browser here.
- Your computer on Platinum can use this computer out of the box, with no setup: `ptxp local exec -- <cmd>` runs a command here as if it ran there (your `docker`, `supabase`, `gh`, and your terminal's PATH from `.zshrc`; stdin, live output, Ctrl-C and its exit code pass through, no time limit, `-t` for interactive programs), `ptxp local port 5432` puts this computer's `localhost:5432` (a database or dev server running here) on the box's localhost, `ptxp local cp` copies files either way, `ptxp local paste` and `copy` share the clipboard (images too), `ptxp local open` and `notify` reach your browser and notifications. It reads and writes your home and reads the temp folder (dragged-in screenshots).
- What stays protected: it never reaches your Platinum login, SSH keys, other logins and keys (`~/.aws`, `~/.config/gh`, browser cookies, …), production secrets and the env files a move held back, and it never writes files that run code by themselves (shell startup, `.git`, `package.json`, agent and editor configs).
- Every command a box runs here, and every port of this computer's localhost it connects to, is listed in `~/.config/platinum/link-<machine>.log`, and the first of each shows a notification; every clipboard read shows one too.
- `ptxp link --status` shows what is on. Turn any of it off with `ptxp link --deny-exec`, `--deny-localhost`, `--deny-paste`, `--deny-paste-images`, `--deny-write`, `--deny-temp` or `--allow-files none` (and back on with `--allow-…`); an update never turns back on what you turned off.

## Share a port

```bash
ptxp share 3000            # a private link with a token, valid for a day
ptxp share 3000 --ttl 7d   # longer; --copy puts it on the clipboard
ptxp share --list          # the links this computer made
ptxp share 3000 --stop     # every link to the port stops working
```

`--public` makes a link without a token: anyone with the URL reaches the port.

## Size

- `ptxp resize --cpu 8 --ram 16g` changes CPU and RAM: live on a running machine (nothing restarts) within the range it started with; outside it, it says why and asks before a restart. A smaller size never takes memory that is in use.
- `ptxp resize --disk 200` grows the disk to 200 GB (disks only grow). It also grows by itself when it is 90% full; `--autogrow <GB|off>` sets how far.

## More machines

- `ptxp fork`: a machine of its own for a task, with the same home and a copy of `/work` as it is now.
- `ptxp new`: this terminal on such a machine (`--saved` starts it from your saved setup instead).
- `ptxp scale 3`: three more machines on the same home, created in parallel. It shows the run rate and asks first.
- `ptxp status -v` lists the machines with their role. `ptxp rm <machine> --yes` deletes one and its disk; your home is not touched.
- `ptxp autopilot on` stops idle extra machines by itself (never the primary, never one with a window or an agent running). `ptxp autopilot status` shows what it decided.

## Sleep and wake

Your computer stays on, idle or not, until you run `ptxp stop`: it never
sleeps by itself. `ptxp up` (or the next window) starts it again. Sleeping
keeps everything: home, `/work`, and what you installed. Extra machines
(`ptxp new`, `fork`, `scale`) sleep by themselves after 30 idle minutes, and
the next window on one wakes it. A spend limit still stops any machine.

`ptxp restart` stops and starts it in one step, also when it does not
answer: its disk is saved from the host first, then it boots again (running
programs stop, files are kept). `--elsewhere` starts it on another host.
Platinum does this by itself when your computer stops answering for a few
minutes; `ptxp status` says so.

## Save and restore

- `ptxp save` keeps your computer's whole disk (the OS and the tools you installed) as the next version of your saved setup. New machines start from it.
- `ptxp save --list` shows the versions; `ptxp restore v3 --yes` resets your computer to one.

## What runs and what it costs

- `ptxp status`: what runs, its size and cost, the home, the hook (and its folders) and the link.
- `ptxp usage`: this billing period per machine, the run rate and the month at this pace (`--since 7d`, `--series day`).
- `ptxp open`: your computer, files and metrics on the web.
- `ptxp rename <name>` names your computer; `ptxp rename <machine> <name>` names a machine.

## Undo a destructive git command

On your computer on Platinum, `git` saves what a destructive command would
remove (`reset --hard`, `clean -f`, `checkout` over changes, `stash drop`,
`branch -D` of an unpushed branch) before it runs. `ptxp recover` lists the
saves, `ptxp recover 1` puts the newest back, and `ptxp recover 1 --to <dir>`
copies its files out instead. Saves are kept 30 days.
