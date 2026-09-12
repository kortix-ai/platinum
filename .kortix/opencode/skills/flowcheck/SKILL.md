---
name: flowcheck
description: Human-reliability check for Platinum. After work is done (or on an explicit "check flow X" mission), drive the real dev dashboard in a recorded headless-browser session, post the video + verdict to Slack, fix what broke on an isolated branch, and leave zero residue.
---

# flowcheck — record the flow like a human, prove it works

## When

- AFTER a task is finished, as the verify step. Never mid-task.
- Or on an explicit mission ("check the add-template flow from a user's perspective") — from ANY channel you're called in.
- One mission = one recorder sandbox = one Slack report.

## Called from Slack (the usual case)

The mission arrives as a thread message and you answer in that thread. Assume the ask wants the video unless it's obviously a yes/no question — seeing the flow IS the answer.

- Keep the thread alive: `slack step "Spinning up the recorder"` → `slack step "Driving the flow"` → `slack step "Cutting the video"`. Post one before anything slow; never let the thread sit silent through a 2-minute boot.
- **Exactly ONE `slack send` per turn** — it finalizes the stream and can't be undone. That one send is your verdict WITH the video attached (`--file /tmp/<run>.mp4`). Never burn it on a status update.
- The `slack` CLI needs no token and `--file` works. Don't build an upload workaround.
- Then clean up (step 5) before ending the turn.

## Environment (hard rule)

- DEV ONLY. API `https://api-dev.platinum.dev`, dashboard `https://dev.platinum.dev`, previews `*.sbx-dev.platinum.dev`.
- NEVER touch `https://api.platinum.dev` (prod). If a mission seems to need prod, stop and say so.
- Auth: `PT_QA_API_KEY` env (dev key of the dedicated qa org, org_01KZ79QD8FP5969YB2KG8K9EMT). If it's missing you are BLOCKED — say so. Never fall back to the `pt` CLI default profile: that is the user's personal org, and running there puts QA residue in their tenant.
- Send every request with a UA header, e.g. `-A "platinum-qa/0.1"`.

```sh
API=https://api-dev.platinum.dev
AUTH="Authorization: Bearer $PT_QA_API_KEY"
RUN=qa-$(date +%s)

# `jq` is NOT installed in a Kortix session sandbox; python3 is. Two helpers the
# snippets below use — paste them once per shell.
jqid()  { python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])'; }
jqf()   { python3 -c 'import json,sys; print(json.load(sys.stdin)[sys.argv[1]])' "$1"; }
```

## 0. Preflight (2 seconds — never skip)

A bad key or a missing bypass costs a 40s boot and produces a fake verdict. Check both first:

```sh
curl -sf -o /dev/null -w '%{http_code}\n' -A 'platinum-qa/0.1' "$API/v1/sandboxes" -H "$AUTH"   # must be 200
curl -s -o /dev/null -w '%{http_code}\n' -H "x-vercel-protection-bypass: $PT_QA_VERCEL_BYPASS" \
  -H 'x-vercel-set-bypass-cookie: true' https://dev.platinum.dev/                                # must NOT be 302 to vercel.com
```

Either check failing = BLOCKED. Say so and stop; do not spawn anything.

## 1. Recorder sandbox (disposable, on Platinum dev)

Reuse the long-lived `qa-recorder` template (Playwright v1.62.1 + Chromium + real ffmpeg + /qa/harness.mjs baked; built from the assets in this skill's BUILD section). Never create per-run templates. If it's missing, build it once and keep it.

```sh
SBX=$(curl -sf -A 'platinum-qa/0.1' -X POST "$API/v1/sandboxes?wait_for_state=running&wait_timeout_ms=60000" \
  -H "$AUTH" -H 'content-type: application/json' -d '{
  "template":"qa-recorder","name":"'$RUN'","cpu":2,"ram_mb":4096,"disk_gb":10,
  "auto_stop_minutes":30,"auto_archive_days":1,"auto_delete_days":1,
  "metadata":{"qa_run":"'$RUN'"},
  "env":{"DASH_URL":"https://dev.platinum.dev",
         "VERCEL_BYPASS":"'$PT_QA_VERCEL_BYPASS'",
         "QA_USER":"'$QA_USER'","QA_PASS":"'$QA_PASS'"}}' | jqid)
```

`auto_stop_minutes` + `auto_archive_days` + `auto_delete_days` are the crash backstop, not the cleanup plan — you still delete the sandbox yourself (step 5). Boot is 35-40s in practice (measured, not seconds) and a cold host can take 2-3 min, so always poll GET /v1/sandboxes/$SBX until state=running rather than trusting one wait.

The vsock data path flakes occasionally: `/files` or `/exec` can return a 500 (`vsock dial … i/o timeout`) or a bare 5xx. Retry the call twice, 5s apart, before concluding anything — that is transport noise, not your flow failing.

## 2. Write the flow like a user would experience it — and DIRECT it

Write `/tmp/flow.mjs`: default-export `async ({ page, log }) => {}` that drives the REAL UI — click what a user clicks, wait for what a user sees, and `throw` on anything a user would call broken.

You are the director. The harness cuts the video from your `log()` calls — each `log()` starts a new captioned shot, and any shot longer than ~2s is crushed into a fast-forward blip (`>>`), so the final cut is seamless with zero dead air (target ≤40s, hard-capped):

- `log()` before EVERY beat, with a short human caption ('sign in', 'create the template') — it's burned into the frame.
- Finesse the payoffs: `log('templates visible', { linger: 3 })` plays the LAST N seconds of that shot in real time — use it for animations, result reveals, and info the viewer should actually read; the wait before the payoff still gets fast-forwarded. Then hold that long (`waitForTimeout(3000)`) so there is something to linger on.
- Show outcomes: after a result appears, hold ~1s (`waitForTimeout(1000)`) so the viewer sees it before the cut.
- Don't film setup that isn't the point; navigate directly to where the mission starts.
- Waits and spinners cost nothing — the harness montages them out — but never let a shot end before the thing it's about is visible.
- Rhythm rule: rush the machine's time (loads, spinners), respect the human's time (reveals, reading).

Selector rules (learned the hard way): wait with `waitForSelector` / `waitFor({state:'visible'})`, never gate on `.count()` — the org name and lists arrive from separate async fetches, so an instant count returns 0 and you'll blame the product for your own race. Prefer roles and visible text (`h1:has-text("API Keys")`) over class selectors like `div.frame.p-3`, which break on any restyle. The dashboard has no page subtitles — don't wait for one. There is no `<form>`, so Enter does not submit, and `/login` 404s: always go to `/dashboard`.

Dashboard login pattern:

```js
export default async function run({ page, log }) {
  log('login');
  await page.goto(process.env.DASH_URL + '/dashboard');
  await page.waitForSelector('input[placeholder="you@example.com"]', { timeout: 20000 });
  await page.fill('input[placeholder="you@example.com"]', process.env.QA_USER);
  await page.fill('input[type="password"]', process.env.QA_PASS);
  await page.click('button.btn-platinum');
  await page.waitForSelector('text=Templates', { timeout: 30000 });
  // ... the mission's flow, step by step, with log() and real user waits
}
```

### Known markup (verified against `apps/web/app/dashboard/page.tsx` — check there when something moved)

| Surface | What works |
| --- | --- |
| Left nav | `text=Sandboxes` · `Templates` · `Apps` · `API Keys` · `Secrets` · `Webhooks` · `Organization` · `Audit log` · `Billing` · `Account` |
| Page title | `h1:has-text("<Tab>")` — there are no page subtitles, don't wait for one |
| Sandboxes | `input[placeholder="search sandboxes…"]`, state `<select>`, table headers SANDBOX/STATE/TEMPLATE/REGION |
| Templates | `input[placeholder="search templates…"]`, `text=+ New template` |
| New template | name `input[placeholder="my-python"]`, image `input[placeholder="python:3.13-slim"]`, submit `button:has-text("Build template")` (form `#new-tpl-form`) |
| API keys | key rows show name + truncated `pt_live_…` prefix + scope badges |

Upload it and start the harness DETACHED (`/exec` hard-caps at 300s and SIGKILLs its process group the moment it returns; only `setsid` survives, and it needs the `sleep 1` to finish detaching before the exec returns — without it the child is killed in the race; e2e-verified both ways):

```sh
curl -sf -A 'platinum-qa/0.1' -X PUT "$API/v1/sandboxes/$SBX/files?path=/qa/flow.mjs" -H "$AUTH" --data-binary @/tmp/flow.mjs
curl -sf -A 'platinum-qa/0.1' -X POST "$API/v1/sandboxes/$SBX/exec" -H "$AUTH" -H 'content-type: application/json' \
  -d '{"cmd":"cd /qa && setsid nohup node harness.mjs /qa/flow.mjs > /qa/run.log 2>&1 & sleep 1; pgrep -f harness.mjs >/dev/null && echo survived || echo dead","timeout_ms":15000}'
```

If it prints `dead`, read `/qa/run.log` — do not blindly retry. Poll every ~10s (give up at 8 min, then read `/qa/run.log`):

```sh
curl -sf -A 'platinum-qa/0.1' "$API/v1/sandboxes/$SBX/files?path=/qa/out/status.json" -H "$AUTH"
```

Treat it as done only when it PARSES as JSON — you will otherwise catch the file mid-write and read a truncated object.

## 3. Evidence out

```sh
curl -sf -A 'platinum-qa/0.1' "$API/v1/sandboxes/$SBX/files?path=/qa/out/flow.mp4" -H "$AUTH" -o /tmp/$RUN.mp4
```

`status.json` is your verdict evidence — use it, don't paraphrase around it:

- `ok` — the flow's own verdict.
- `blocked` — non-null means OUR rig failed (Vercel SSO wall, sandbox couldn't reach the target). Report **BLOCKED**, never FAIL: the product was never exercised. A dead host egress looks exactly like a broken login page if you don't check this.
- `network_errors` — real non-2xx the flow hit, each tagged with the `step` and `url` it happened on.
- `benign_preauth_401s` — the login screen always probes `/v1/auth/me` before a cookie exists. Already filtered out; never report these as defects.
- `cut` — `{raw_s, cut_s, shots}` for the directed video.

On failure also pull `/qa/out/fail.png`.

## 4. Report

Report where the work lives. A mission that came from Slack answers in that thread; a fix you opened a PR for gets the recording **on the PR**, so a reviewer sees the flow without leaving the diff. Do both when both apply.

### On a pull request

GitHub renders a GIF inline but shows an mp4 as a plain link, so attach the GIF and link the mp4. The harness already produced `/qa/out/flow.gif` (sized under GitHub's 10MB image ceiling — `status.json.gif` tells you the bytes; if it's null, post the mp4 as a link and say so).

Recordings live on the `qa-recordings` release so no video ever lands in git history:

```sh
. /workspace/.kortix/scripts/agent-kortix-github-auth      # required before any gh mutation
gh release view qa-recordings -R kortix-ai/platinum >/dev/null 2>&1 || \
  gh release create qa-recordings -R kortix-ai/platinum --prerelease \
    --title "QA flow recordings" --notes "flowcheck evidence; safe to prune."
gh release upload qa-recordings -R kortix-ai/platinum "/tmp/$RUN.gif" --clobber
gh pr comment "$PR" -R kortix-ai/platinum --body "**PASS** — <flow>. <what a user experiences>.

![flow](https://github.com/kortix-ai/platinum/releases/download/qa-recordings/$RUN.gif)

Recorded on dev in a throwaway sandbox, then deleted."
```

Name the asset after the run (`$RUN.gif`) so it never collides with another mission's. The repo is private, so the image loads for anyone signed in who can see the PR — which is exactly the intended audience.

### In Slack

Called from a thread — reply there (this is your one `slack send` for the turn):

```sh
slack send --file /tmp/$RUN.mp4 \
  --text "PASS|FAIL — <flow name>. <one sentence: what a user experiences>. <if FAIL: cause + key error + CR link or 'fix incoming'>"
```

Unprompted (post-work verify) — target the channel explicitly:

```sh
slack send --file /tmp/$RUN.mp4 --channel ${QA_SLACK_CHANNEL:-C0BMKN4SAEB} --text "..."
```

Three lines max. Video ALWAYS attached, pass or fail. Running locally without the `slack` CLI: put the mp4 path + the same verdict in your reply instead.

## 5. Cleanup — not optional

```sh
curl -sf -A 'platinum-qa/0.1' -X DELETE "$API/v1/sandboxes/$SBX" -H "$AUTH"
```

Run this on EVERY exit path — pass, fail, or your own crash. Then sweep for stragglers before finishing:

```sh
curl -sf -A 'platinum-qa/0.1' "$API/v1/sandboxes" -H "$AUTH" \
  | python3 -c 'import json,sys; [print(r["id"], r.get("name")) for r in json.load(sys.stdin) if str(r.get("name","")).startswith("qa-")]'
```

Anything the flow itself created inside the product (templates, sandboxes, keys made via the UI) gets deleted through the same UI/API before you finish — that deletion is part of the flow test.

## 6. Fix loop (when FAIL)

- The bug is yours. Fix it in your session workspace on its branch, verify (typecheck + affected tests + re-record the SAME flow against the fix when feasible), open a CR/PR.
- Put the recording on that PR (step 4) — the before/after of a fix is the most useful thing a reviewer can see. If you re-recorded after the fix, attach the passing run and say what the failing one did.
- Branch verify without waiting for a deploy: spawn ONE extra sandbox (cpu 4 / ram_mb 8192, same auto_* knobs), run the branch's full stack inside it with zero hosts — local Postgres + `bun run db:migrate` + API (`bun run dev`, `PT_PRODUCTION` unset, never the dev DATABASE_URL or dev S3 creds) + web (`NEXT_PUBLIC_API_ORIGIN=http://localhost:3001`) — and point the recorder at it. Sandbox creates 503 "no capacity" there by design; UI/auth/template-CRUD flows all work.
- NEVER merge. A human replies "merge it" in the thread; only then merge.
- Post the CR link as a thread reply to your Slack report.

## Hard rules

1. Dev only — prod is read-forbidden, write-unthinkable.
2. ≤2 recorder sandboxes at once; ≤8 total concurrent sandboxes including ones the flow creates.
3. Delete everything you create; the sweep in step 5 is mandatory.
4. One reusable `qa-recorder` template. Never per-run templates.
5. Record after the work is done, never during.
6. Video always, even on PASS.
7. Never merge without an explicit human go.
8. NEVER run a control plane that connects to the shared dev database, and never try to register dev hosts to another CP — a stolen leader lease takes the dev fleet down in ~30s. Branch stacks run fully self-contained inside one sandbox (own Postgres), nothing else.
9. Blocked ≠ done, and BLOCKED ≠ FAIL. If the rig failed (no key, Vercel SSO wall, sandbox can't reach the target), say BLOCKED and say why — never fake a verdict, and never pin our infrastructure on the product.
10. Report every real defect you hit, including ones in the platform itself. A recorder sandbox with no egress is a finding, not an inconvenience — the last one was a leaked host nft rule (`platinum_egress` redirect to :18050) that outlived its sandbox and hijacked a recycled guest IP.

## BUILD (one-time): the qa-recorder template

Already built on dev as `qa-recorder` (tpl_01KZ79SKGGPSV9ZDFTW93P3DEC, state ready). To rebuild: create a dir with the two assets below, then:

```sh
tar czf /tmp/qa-recorder.tgz Dockerfile harness.mjs
P=$(curl -sf -A 'platinum-qa/0.1' -X POST "$API/v1/templates/from-build/presign" -H "$AUTH")
curl -sf -X PUT "$(echo "$P" | jqf upload_url)" --data-binary @/tmp/qa-recorder.tgz
TPL=$(curl -sf -A 'platinum-qa/0.1' -X POST "$API/v1/templates/from-build" -H "$AUTH" -H 'content-type: application/json' \
  -d '{"name":"qa-recorder","context_s3_key":"'$(echo "$P" | jqf context_s3_key)'",
       "size_mb":12288,"default_cpu":2,"default_ram_mb":4096,"default_disk_gb":10}' | jqf id)
# poll GET $API/v1/templates/$TPL until state=ready; buildLogs is in that response on failure
```

`Dockerfile`:

```dockerfile
FROM mcr.microsoft.com/playwright:v1.62.1-noble
# Real ffmpeg for H.264 — Slack only inline-plays MP4/H.264; Playwright's bundled ffmpeg is VP8-only.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /qa
# npm playwright version MUST match the image tag, or it re-downloads browsers at runtime.
RUN npm init -y >/dev/null && npm i playwright@1.62.1
COPY harness.mjs /qa/harness.mjs
CMD ["sleep", "infinity"]
```

`harness.mjs` — fixed contract (flow script default-exports `async ({ page, context, log }) => {}`; throw = FAIL). Launches Chromium `headless` with `--no-sandbox --disable-dev-shm-usage --disable-gpu` (in-VM agent runs as root), 1280×720 viewport + `recordVideo` (flushes only on `context.close()`), injects the Vercel bypass headers when `VERCEL_BYPASS` is set, captures console errors / failed requests / 5xx responses, screenshots on failure, then cuts a DIRECTED mp4: per-`log()` shots with burned-in captions, >2s shots fast-forwarded (`>>` marker), PASS/FAIL badge, ≤40s hard cap (`MAX_CUT_SECONDS`), H.264 `+faststart` for Slack; falls back to a plain transcode if the cut fails. Writes `/qa/out/status.json {ok,error,duration_ms,cut:{raw_s,cut_s,shots},steps,console_errors,network_errors,video}`. Canonical copy: `.kortix/opencode/skills/flowcheck/assets/harness.mjs` (also baked into the template at `/qa/harness.mjs`).
