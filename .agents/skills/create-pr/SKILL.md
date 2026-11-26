---
name: create-pr
description: "Write the title and body of a Platinum pull request for a reviewer who decides \"merge or iterate\" without reading the diff: a Conventional Commits title that names the outcome, only Demo video and Quick verification, a demo recorded with agent-browser on the local web app and uploaded with `gh pr create/edit --attach`. Load whenever you run `gh pr create` or `gh pr edit`, write or rewrite a PR title or body, record a demo or screenshot for a PR, or hand finished work over for review, even when the user only says \"open a PR\"."
---

# Create a pull request

The reviewer will not open the diff. Their one question is **"Do I merge this, or send it back?"**
They answer it by watching the demo and running a few checks. Every line of the body helps answer
it; cut a line that does not, even when it is true.

The template is [`.github/pull_request_template.md`](../../../.github/pull_request_template.md):
`## Demo video`, then `## Quick verification`, nothing else.

## 1. Gather facts before you write

- `git log --oneline origin/main..HEAD` and `git diff --stat origin/main...HEAD`: what the branch changes.
- The checks you ran in this session: command, result, commit. Never write a result you did not see.
  Name skipped or blocked checks and why.
- `gh pr checks <pr>` once the PR exists. Pending is not a pass. The `gate` check is red until the PR
  has the `ready-for-test` label (infra/ci/README.md). The `Vercel` check is always red: git builds are
  off and `deploy-web.yml` deploys the web app (docs/development-release-runbook.md, "Vercel git builds").
- The demo video, recorded and checked frame by frame (section 4).

## 2. Title

- `type(scope): <outcome>`, the style `git log` shows. The squash merge uses it as the commit subject.
- After the colon, write what a user or operator notices, not the technique.
  - Yes: `fix(web): a sign-up domain allowlist keeps Create an account up and names the domains`
  - No: `fix(web): read signupDomains in Login`
- About 72 characters, lowercase after the colon, no trailing period, English only.

## 3. Body

- **Demo video.** A bold caption, then the attached video. Before/after screenshots in a two-column
  table when a static state matters. Exception in one sentence when nothing is visual.
- **Quick verification.** Start with `Outcome: <what a user or operator now sees or can do>`. Then a few
  actionable checks: where to go, what to do, the expected result. Then the checks you ran, with results
  and the commit. State failed, blocked or skipped checks, material risks, and the rollback.

Style:

- Describe behavior, not code. Who (user, operator, agent, self-hoster), where (route, screen, CLI
  command, API route), what they see now, and what they saw before.
- Be concrete: routes, status codes, exact UI labels in quotes, numbers. Never "improved" or "various".
- Separate what you proved from what you believe: "tested on Development" and "Staging takes the same
  path, not tested" are two claims.
- Say what is **not** affected when a reviewer would worry: migrations, env profiles, billing, hosts,
  production data, self-hosting.
- A feature PR names its evidence file (`evidence/<pr>-<feature>.json`); a claim not in the file is
  not made (AGENTS.md, "Feature evidence").
- A release, infrastructure or env change reports the Definition of done states separately (AGENTS.md).

Leave out your process and dead ends, a file-by-file tour, and anything the title or video already shows.

## 4. Record the demo

The demo is a short video of the changed behavior on a real surface, recorded with agent-browser
(`agent-browser skills get core` has the full command set). Keep every file in the gitignored
`output/pr/<pr or slug>/`. Never commit media.

### Run the web app

```bash
cd apps/web
bun run dev:remote          # http://localhost:3000 against the Development API, sign-in works
bun run dev:remote staging  # against Staging
```

`dev:remote` (`apps/web/scripts/dev-remote.ts`) runs `next dev` behind a relay that removes
`Domain=.platinum.dev` from the API's session cookie; without it a browser on localhost drops the cookie
and every sign-in lands back on the form. It refuses Production on purpose.

### Sign in before recording

```bash
.agents/skills/create-pr/scripts/demo-sign-in.sh http://localhost:3000 "$SESSION"
```

The video never shows a sign-in form or a password. The script reads the account from
`output/pr/.demo-account` (line 1 email, line 2 password, mode 0600), or signs up
`pr-demo-<epoch>@example.test` and writes that file. A lane that limits sign-ups to some domains needs
`PT_DEMO_DOMAIN=<allowed domain>` or an existing account. The browser signs itself in through the page:
Chrome refuses a `__Secure-` session cookie injected over CDP.

### Record

Run the steps as a bash script from the repo root (zsh does not word-split a command stored in a variable):

```bash
#!/usr/bin/env bash
set -euo pipefail
S=http://localhost:3000
SESSION=pr-demo-$$
OUT="$PWD/output/pr/<slug>"        # absolute: the agent-browser daemon is shared between worktrees
mkdir -p "$OUT"
ab() { agent-browser --session "$SESSION" "$@"; }

.agents/skills/create-pr/scripts/demo-sign-in.sh "$S" "$SESSION"   # skip for a signed-out flow
ab set viewport 1440 900
ab open "$S/<changed route>"
ab wait --load networkidle                 # record a rendered page, not a hydrating one
ab record start "$OUT/demo.mp4" --cursor
#   Drive the change: `ab snapshot -i`, then `ab click @eN`, `ab fill @eN …`,
#   `ab eval "window.scrollBy({top: 700, behavior: 'smooth'})"`.
#   Put `ab wait 800` or more between actions so a person can follow.
ab record stop
ab close
```

Rules:

- One flow per video, from the starting state to the visible result, under 60 s. More flows, more videos.
- Check the frames before you attach:
  `ffmpeg -v error -ss 2 -i "$OUT/demo.mp4" -frames:v 1 "$OUT/frame.png"`, then look at it.
- **Before/after:** render "before" from the code without the change, on the same API: a second worktree
  on `origin/main`, or `git stash push -- <file>` for one screenshot and `git stash pop` right after.
  `dev.platinum.dev` and `staging.platinum.dev` sit behind Vercel login and cannot be screenshot.
- Crop to the element (`ab screenshot @eN "$OUT/after.png"`) when the change is small on a big page.
- **Data:** the repository is private, so attachments are visible to its members only. Still: Development
  or local data only, synthetic accounts, no tokens, keys, real customer data or production data in any
  frame.
- **No visual surface** (API, CLI, env, infra): record the terminal running the command, or say in one
  sentence why a video adds nothing, and put the command and its output under Quick verification.

## 5. Upload with `gh --attach`

`gh` 2.99 or later uploads local images and videos to GitHub's attachment storage and rewrites each
reference in the body to its `github.com/user-attachments/assets/…` URL. The token must be a user token
(`gh auth token | cut -c1-4` prints `gho_`, `ghp_` or `github_pat_`; never print the whole token). An
Actions `GITHUB_TOKEN` (`ghs_`) cannot upload.

Reference each file inline by the same path you pass to `--attach`, and run `gh` from the repo root:

```markdown
## Demo video

**Web, `/dashboard#login`, 1440×900, signed out: "Create an account" is back, and the form names the
allowed domain.**

![Demo](./output/pr/3764/demo.mp4)

| Before | After |
| --- | --- |
| ![before](./output/pr/3764/before.png) | ![after](./output/pr/3764/after.png) |
```

```bash
gh pr create --base main --title "<type(scope): outcome>" --body-file output/pr/<slug>/body.md \
  --attach ./output/pr/<slug>/demo.mp4 \
  --attach './output/pr/<slug>/before.png#Before' \
  --attach './output/pr/<slug>/after.png#After'
gh pr view <pr> --json body --jq .body | grep -cE '\]\(\./output/'   # 0: nothing left local
```

Limits: images (`png jpg jpeg gif webp svg`) 10 MB, videos (`mp4 mov webm`) 100 MB, 50 files per
command. A video is inline-style only (`![x](./demo.mp4)`). When some uploads fail, `gh` still writes the
PR and exits non-zero: read the body back and re-run `gh pr edit <pr> --body-file … --attach …`.

## 6. Update an existing PR

- Start from the live body: `gh pr view <pr> --json body --jq .body > output/pr/<slug>/body.md`. Keep the
  uploaded `user-attachments` URLs that are still true.
- When the behavior in the video changed, record again and pass the full body with the new file:
  `gh pr edit <pr> --body-file output/pr/<slug>/body.md --attach ./output/pr/<slug>/demo.mp4`.
  `--attach` without `--body-file` appends the file at the end of the body.
- The body reads as if written once for the final diff: no changelog of iterations.
- Update the title when the outcome changed.

## 7. Last check

1. Read the title and body as the reviewer. Delete every sentence whose loss would not make the
   merge-or-iterate decision harder.
2. Check every claim against the final diff and the checks you saw.
3. Watch the attached video on the PR page once.
4. No secrets, customer names, emails of real customers, or production IDs in the title, body or media.
