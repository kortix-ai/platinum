# Browser camouflage: scorecard and bench

Two tools for how Platinum Browsers look to bot detectors.

| File | Role |
|---|---|
| `scorecard.ts` | **The scorecard.** Creates browsers through the public API, runs a fixed list of detector checks per config, scores each config 0-100 |
| `checks.ts` | Every check: its page, its wait, its DOM extractor, and the exact PASS rule (one commented parser per check) |
| `drivers.ts` | The two CDP clients: Playwright `connectOverCDP`, and a raw CDP client that never enables a domain |
| `api.ts` | Create, list by tag and delete browsers; reads the key from a file or an environment variable |
| `scorecard.test.ts`, `fixtures/` | Parser tests against saved, redacted page texts (`bun test verify/stealth`) |
| `bench.ts`, `run-image.sh` | The older one-browser bench: point it at any CDP URL or a local Chromium |

## Run the scorecard

```sh
cd verify/stealth && bun install && cd -
node verify/stealth/scorecard.ts --api https://api-dev.platinum.dev --key-file ~/.config/pt-climb/dev.key
```

That runs all 8 configs, 3 browsers at once, in about 25 minutes. Add `--configs headline` to run
only the headline config, in about 8 minutes. The key needs `browsers:read` and `browsers:write`, and the organization needs the
browsers flag. The residential configs also need the managed proxy (credits, or the org override).
The key is read from the file and sent only as a header. A browser's `cdp_url` never reaches a log.

The runner uses node, which runs the TypeScript directly; every measured run used it. Under bun
1.3.14, Playwright's `connectOverCDP` timed out on the one browser tried (possibly the url-`''`
tab hang below). The tests and the raw client work under bun.

| Option | Default | Meaning |
|---|---|---|
| `--api <url>` | required | Any lane's public API |
| `--key-file <path>` / `--key-env <NAME>` | one required | Where the key is read from |
| `--configs all\|headline\|<ids>` | `all` | Config ids below, comma-separated |
| `--checks <ids>` | all 11 | A subset, for debugging one detector |
| `--tries 1\|2` | `2` | A check passes when any try passes. The second try runs only after a fail |
| `--parallel 1..3` | `3` | Browsers at once (capped at 3) |
| `--country <CC>` | `US` | The managed residential exit country |
| `--out <dir>` | `verify/stealth/out/score-<run>` | `score.json`, `score.md`, and per visit `<config>/<check>-t<n>.{txt,json,png}` |
| `--summary <file>` | `$GITHUB_STEP_SUMMARY` | Appends the markdown table |
| `--browser-id <brw_...>` | | Score one existing browser instead of creating any (see below) |
| `--client playwright\|raw` | `playwright` | With `--browser-id` or `--cdp`: the client to score it with |
| `--cdp <ws://127.0.0.1:port/>` | | Score a local guest at that CDP URL, with no API (below) |
| `--mode headless\|headful`, `--label <word>` | `headless` | With `--cdp`: the mode it runs, and a word added to the config id (a persona) |

**Score a local guest (no API, no Dev browser).** Run the pinned image under docker with a supervisor
built from your tree (image.ts `BROWSER_SUPERVISOR` or `HEADFUL_SUPERVISOR`) and a fingerprint's env
(fingerprint.ts `fingerprintEnv`), its port 3000 published on 127.0.0.1, then:

```sh
node verify/stealth/scorecard.ts --cdp ws://127.0.0.1:39421/ --client playwright --mode headful --label windows
```

The config reads `pw-local-headful-windows`. Nothing is created, minted or deleted, and a reconnect
goes to the same URL. The exit is the machine's own, usually a datacenter: pixelscan's Proxy tile,
fingerprint.com's VPN and the Cloudflare challenge (a checkbox even for a stock Chrome with no CDP
client, from a Scaleway address, 2026-12-04) then fail on the IP, not the browser. Read the signals
before the score. The headless template's fonts come from its build: a local headless image needs
them too (the headful image has the same set).

**Score your own browser (unmerged guest changes).** Create a browser, swap its guest files
(`stealth.cjs`, `cdp-proxy.cjs`, ...) and restart Chromium or the proxy, then score it with the same
checks:

```sh
node verify/stealth/scorecard.ts --api https://api-dev.platinum.dev --key-file ~/.config/pt-climb/dev.key \
  --browser-id brw_... --client playwright
```

The runner mints a CDP URL for it (no rotation, so the owner's URL keeps working) and reads the
config from the browser: `pw-resi-headless` for a headless browser on the managed proxy, so
the number compares directly with the headline. It never creates or deletes anything in this
mode. Score the same browser with `--client raw` afterwards, not at the same time: Playwright
attaches to every new page, so a raw run beside it would no longer be Runtime-free.

Exit status: 0 when every config ran and cleanup proved every browser gone, whatever the score.
1 when a config could not run (for example, create returned 402) or cleanup failed. 2 on a usage error.

**Cleanup.** Each browser is tagged `metadata.camo_score_run=<run id>` and deleted in a `finally`.
At the end, and on SIGINT or SIGTERM, the run lists that tag, deletes what is left, and lists
again to prove the tag is empty. Each browser is also created with `max_duration_minutes: 60` and
`on_expire: "delete"`, so a runner that dies still leaves nothing behind for long.

## Configs and the score

| Config | Client | Network | Mode |
|---|---|---|---|
| **`pw-resi-headless`** (headline) | Playwright `connectOverCDP` | managed residential | headless |
| `pw-direct-headless` | Playwright | none (datacenter exit) | headless |
| `pw-resi-headful`, `pw-direct-headful` | Playwright | as named | headful |
| `raw-*` (four) | raw CDP, no `Runtime.enable` | as named | as named |

Playwright is the realistic agent client. It enables Runtime on every page, and some detectors
can see that. The raw client shows what the browser scores without that client-side tell.

**Score** = passed checks / checks × 100, per config, rounded. Each check gets up to 2 tries,
each on a new page, so one flaky load (a Cloudflare 403 once) does not count as a fail. Both
tries are recorded, and the table marks a second-try pass `PASS (2nd)`. A page that shows no
verdict by the check's time limit is `FAIL (no verdict)`. A config that could not run reads
`n/a`, not 0. A config makes 11 page loads when everything passes, and up to 22.

## The checks (v1)

| Id | Page | PASS when |
|---|---|---|
| `sannysoft` | bot.sannysoft.com | The table rendered and no cell or row has the `failed` or `warn` class |
| `creepjs` | CreepJS | `0% headless`, `0% stealth`, no lies and no extension named. The lies are `window.Fingerprint.lies.totalLies` (the page no longer prints them; before 2026-12-04 the check read a `lies (N)` line that was gone, so 204 lies passed). `like headless` % is reported, not gating |
| `browserscan` | browserscan.net/bot-detection | `Test Results:` reads `Normal` and no sub-test reads Robot, Abnormal, Suspicious or Detected |
| `botd` | FingerprintJS BotD | `Detection result` says `"bot": false` and no detector fired |
| `pixelscan` | pixelscan.net/fingerprint-check | `Your Browser Fingerprint is consistent` and `No automated behavior detected`. A detected proxy is only a signal |
| `dabi` | deviceandbrowserinfo.com/are_you_a_bot | `"isBot": false` |
| `fpdemo` | demo.fingerprint.com/playground | Bot, VPN, Browser Tampering, Developer Tools and Virtual Machine all `Not detected`. Proxy Detection and the suspect score are reported only |
| `iphey` | iphey.com | `Your Digital Identity Looks Trustworthy` |
| `cf_turnstile_ni` | peet.ws Turnstile, non-interactive | A `cf-turnstile-response` token within 25 s, no click |
| `cf_turnstile_managed` | peet.ws Turnstile, managed | A token after **one** human-like click on the checkbox (8 s in), within 35 s. The managed widget waits for a click on every browser, a stock headful Chrome without CDP included, so an unclicked empty token is not a camouflage fail |
| `cf_challenge` | scrapingcourse.com/cloudflare-challenge | The final page text reads `You bypassed the Cloudflare challenge` within 30 s. The first response is Cloudflare's 403 challenge for every browser, so its status is never read |

**Reliability notes** are listed apart from the score. About 1 in 4 fresh Development browsers
(2026-12-03) has an initial tab with an empty URL that hangs Playwright's `connectOverCDP`. When
the connect times out, the runner opens `about:blank` over raw CDP, closes the url-`''` tabs,
reconnects, and notes it.

Signals are each detector's own words for what flagged (for example `hasInconsistentTimingResolution`,
`Developer Tools: Yes`, `Timezone spoofed`). They are listed per config under the table.

A check's id, page and PASS rule are part of the score's meaning. To change one, or to add a
check, update `checks.ts`, add a fixture and a test, and start a new history row that says so.

## Nightly

`.github/workflows/camo-score.yml` runs the headline config against Development and writes the
table to the job summary. For now it runs only on `workflow_dispatch`. The schedule waits for a
`PT_CAMO_SCORE_TOKEN` key with `browsers:read` and `browsers:write` in the Development
environment; the workflow header explains why no existing secret fits.

## History (headline `pw-resi-headless`, Development)

| # | Date (UTC) | Main at | Score | Notes |
|---|---|---|---|---|
| 1 | 2026-12-03 | 70d96e72c (Dev deploy) | 64 | First run on the final v1 rules (run `202612032135-9qmp`); fails: pixelscan, deviceandbrowserinfo, fingerprint.com, iphey |
| local | 2026-12-04 | #3968 head aaf0119da (fold A), docker, Scaleway exit | 73 Linux, 64 Windows | `--cdp`, all four of headless/headful x Playwright/raw the same. Linux fails pixelscan (Proxy tile), fingerprint.com (chromium_automation) and the Cloudflare challenge (IP). Windows also fails iphey and fingerprint.com's tampering |
| local | 2026-12-04 | fold A + #3977 + wave 2 (fix/browser-camo-wave2) | 82 Linux (73 Playwright headless: fingerprint.com VPN on the IP), 64 Windows | chromium_automation gone (#3977); Windows pixelscan "No masking detected" (Windows font set); Windows still fails iphey and fingerprint.com's tampering (Linux rendering) |
| projected | 2026-12-03 | main + #3980 #3968 #3990 #3977 #3966 | 100 | One Dev browser with those PRs' guest code, flags, timezone and #3968's fonts (run `202612032208-utst`, PR #3982); 91 without the fonts |
