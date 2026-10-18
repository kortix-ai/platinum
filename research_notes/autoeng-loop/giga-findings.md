# giga eval: real platform bugs found by checks

One entry per bug: the check that fails because of it, a repro, the evidence, and the suspected cause.
A failing check stays in the catalog until the bug is fixed.

## network: dev's global pt-base boots every microVM with eth0 DOWN (2026-10-16, dev)
- **FIX (Dev, 2026-10-16 14:33Z, no PR):** the stale global `pt-base` row (`tpl_01KTRDPDN5ZDHTP81D2M2WQTPZ`, built 2026-06-10, pre-rename pt-init) was renamed to `pt-base__stale_20260610`; state stays `ready` because pinned and archived boxes still use it. Dev's `pt-base` now resolves the way prod's does (prod has no `pt-base` row): a per-org default-image build with the current pt-init. `network.target_template_guest_network` and `network.egress_https_and_dns` PASS on dev. Rollback: `UPDATE templates SET name='pt-base' WHERE id='tpl_01KTRDPDN5ZDHTP81D2M2WQTPZ'`. I rejected having the host also write `dnah_ip=`: prod has 1 pre-rename template, unused, with 0 live sandboxes, and old templates also miss `/etc/pt-env`.

- **Checks:** every network check on `--target dev`: `network.egress_https_and_dns`, `network.expose_public_reachable_and_unexpose`, and all `checks_deep_network.py` checks that touch the edge or egress.
- **Repro:** create from `pt-base` on dev, then exec `cat /sys/class/net/eth0/operstate; ip addr show eth0`. The answer is `down` with no address and 0 packets, on both dev hosts. A preview URL gets `502 upstream unreachable: Failed to connect`, and the guest cannot resolve example.com.
- **Evidence:**
  - Template `tpl_01KTRDPDN5ZDHTP81D2M2WQTPZ` (global `pt-base`) was created 2026-06-10. The guest's `/sbin/pt-init` is dated Jun 10 and parses only `dnah_ip=`, at lines 75-95.
  - The host writes `pt_ip= pt_gw= pt_mask=` (`hosts/host-agent/cmd/host-agent/main.go:5568`). The guest cmdline does carry `pt_ip=10.42.x.x`.
  - The baked invm-agent logged no `boot netconf applied`, so it predates `bootNetconf` (`hosts/invm-agent/cmd/invm-agent/netconf.go:480`).
- **Suspected cause:** this is the 2026-09-05 incident again, as described in `infra/test/guest-netconf-cmdline-names.test.sh`. The repo test checks the scripts, but nothing checks the template rootfs that dev actually serves.
- **Fix:** rebuild dev's global `pt-base` from the current `build-guest-rootfs.sh`.
- **Guard:** a startup check that a fresh pt-base guest has eth0 UP.

## network: DELETE /v1/sandboxes/:id/expose/:port never validates :port (2026-10-16, dev)

- **FIX:** PR #1618 (parsePortParam 1..65535 → 400 before the row is touched). All four PRs are merged into gh/bench/main e58cfa11c.

- **Check:** `network.port_param_validation`.
- **Repro and evidence:**
  - `DELETE /v1/sandboxes/$ID/expose/abc` returns `500 {"error":"invalid input syntax for type integer: \"NaN\"","code":"internal"}`.
  - `DELETE /v1/sandboxes/$ID/expose/99999` and `DELETE /v1/sandboxes/$ID/expose/-1` both return `200 {"ok":true,"port":99999|-1,...}`. Each also writes a `revoked_generations` key for that port into the sandbox's metadata.
- **Suspected cause:** `apps/api/src/api/sandboxes.ts:8227` is `parseInt(c.req.param('port'))` with no check. NaN reaches the `${port}::int` cast in the UPDATE.
- **Fix:** the same 1..65535 integer check that POST /expose (`exposeReqSchema`) and toolbox `/port/:port/in-use` use. Answer 400 `bad_request` before the UPDATE.

## volume: an oversize single write answers 502, not 413, to a client that sends its whole body (2026-10-16, dev)

- **FIX:** PR #1624 (drainBeforeRefusal: unread body discarded, bounded, before any 4xx/5xx; also sandbox PUT /files). All four PRs are merged into gh/bench/main e58cfa11c.

- **Check:** `volume.deep.single_write_cap_413` (`verify/giga/checks_deep_volumes.py`).
- **Repro:** Python `urllib` `PUT /v1/volumes/$V/files/content?path=/x` with a 64 MiB + 1 byte body answered `502` (Cloudflare's page, no JSON) in 2 of 3 runs. The third answered `413`. The same request from curl answers `413 {"code":"payload_too_large","max_bytes":67108864}` in 0.18 s, with and without `Expect: 100-continue`. Exactly 64 MiB answers 201.
- **Suspected cause:** `apps/api/src/api/volumes.ts:548-550` answers 413 from the declared Content-Length without reading the body. The origin then closes the connection while the edge is still forwarding the body, and Cloudflare turns that into a 502. curl stops sending when it sees the early answer; urllib (and most SDK HTTP stacks) keep sending.
- **Effect:** the documented `payload_too_large` code (docs/volumes.md "Error codes") never reaches such clients, so they cannot learn to switch to the upload protocol.
- **Fix:** drain or discard the body up to a bound before answering. Or reject at the edge with a JSON 413.

## network: Daytona `GET /:id/ports/:port/preview-url` returns 500 for a non-numeric port (2026-10-16, dev)

- **FIX:** PR #1618 (same parsePortParam → 400 invalid_request). All four PRs are merged into gh/bench/main e58cfa11c.

- **Check:** `network.port_param_validation`.
- **Repro:** `GET /api/daytona/sandbox/$ID/ports/abc/preview-url` returns `500 {"statusCode":500,"message":"request failed (500)","code":"error"}`. `/sandbox/$ID/ports/abc/preview-url` gives the same answer.
- **Suspected cause:** `apps/api/src/compat/daytona/router.ts:346` does `parseInt(c.req.param('port'))` and passes NaN into `svc.exposePort`. Compare the toolbox `/port/:port/in-use` route, which refuses with `400 invalid_request` (`toolbox.ts:532`).
- **Fix:** validate 1..65535 the same way.

## network (minor, no check fails): a private port's WebSocket gets 101 before the token is checked (2026-10-16, dev)

- **Check:** `network.edge_websocket` (note: `ws_private_no_token_status=101`).
- **Repro:** open a WebSocket to a private preview URL with no `?t=`. The answer is `101 Switching Protocols`, then an immediate close frame `1011 "upstream error"`. No frame reaches the guest, so this is not a hole.
- **Why it matters:** a browser fires `onopen` and then `onclose(1011)`, which looks like a server crash, not "unauthorized". Plain HTTP on the same URL is a clean `404 token-required`.
- **Suspected cause:** `apps/api/src/sandboxProxy.ts:497-583` (`resolveSandboxWebSocketUpgrade`) upgrades the client before the host edge's `gatePreviewRequest` runs (`apps/edge/src/previewGate.ts`).
- **Fix:** have the CP verify a private port's token (or dial the edge) before `srv.upgrade`, and answer 404 when it fails.
- **FIX: PR #1661.** One shared verifier (`verifyPreviewToken`, apps/edge/src/previewToken.ts) for the edge AND the CP. The CP now answers a private port's WebSocket upgrade with the edge's own verdict (`404 token-required` / `bad-token` / `port-not-exposed`) before the 101. This closes the GH #332 residual that `sandboxProxy.wsauth.test.ts` had pinned.

## SEVERITY-1 (isolation)

None found so far. Cross-org coverage on Dev, with org B `org_01M52EZV1P7EFJAG572JERRBPQ`
("giga-iso-b") against org A:
- every per-sandbox route (`isolation.sandbox_routes_cross_org`): 55 requests, 0 allowed,
  plus a real terminal WebSocket, closed 1008 with no output;
- secrets, webhooks, API keys, workers, templates, volumes, audit, and billing `?org_id=`
  (`isolation.account_resources_cross_org`): 38 requests, 0 allowed.
  - For volumes, org B was given `volV1` in Dev's `limits.org_overrides` (2026-10-16), so
    the org check refuses B's 7 volume calls, not the feature gate.
  - Audit rows are attributed by actor. B's own refused attempts on A's ids land in B's
    log, which is correct; A's actions never do.
- the reverse direction (`isolation.org_b_resources_invisible_to_a`).

Caveat: on Dev both orgs belong to the same user. A route that wrongly authorizes by
user instead of org would not show up here. Closing that gap needs a second user.

## Files, processes, PTY, exec (checks_deep_files.py, checks_deep_process.py), dev 2026-10-16

### F1. SIGINT and SIGHUP are ignored in every guest process: ^C in a PTY does nothing
- **FIX: PR #1621.** The agent handles SIGHUP and SIGINT, so its children get the defaults back, and pt-init starts the entrypoint via `env --default-signal=INT,QUIT`. It reaches templates built after the host deploy (`PT_PLATFORM_AGENT` is off on every host). Twin proof (2026-10-16 14:54–14:59Z, kortix-twin with #1619+#1621's pt-init and agent overlaid; runs `ac9fb8` base and `9061c7` candidate): FAIL on the base, PASS on the candidate; template restored afterwards.
- **Check:** `process.deep.ctrl_c_and_sigint_interrupt`
- **Repro:** start `POST /processes {"cmd":["python3","-c","import time;time.sleep(300)"],"pty":true}`, then send stdin `"\u0003"`. The process keeps running and raises no KeyboardInterrupt. `POST /processes/{h}/signal {"signal":"INT"}` is ignored too.
- **Evidence:**
  - `grep SigIgn /proc/self/status` shows `0000000000000003` in exec, in managed processes, in PTYs, and in invm-agent itself. PID 1 shows `0`.
  - `stty -a` shows `intr = ^C` and the process holds the controlling tty (TPGID = its PGID), so the line discipline is fine; the signal is ignored.
- **Suspected cause:**
  - `infra/scripts/template-from-docker.sh:891` and `:964` start the agent with `nohup /usr/local/bin/invm-agent … &` from pt-init (`/bin/sh`). nohup ignores HUP, and an async list ignores INT.
  - Ignored dispositions survive `exec`, so the agent hands them to every child.
- **Fix:** have the agent reset SIGINT and SIGHUP before it starts children. For example, call `signal.Notify` for both at start, because caught signals reset to the default on exec.

### F2. Wrong-type paths and `DELETE /` answer 500 "internal"

- **FIX:** PR #1618 (409 not_a_directory / not_a_file; 400 root_delete_refused for every spelling of /, refused before the guest). All four PRs are merged into gh/bench/main e58cfa11c.
- **Check:** `files.deep.misuse_is_4xx_not_500`
- **Repro and evidence:**
  - `POST /files/mkdir?path=<file>/sub` returns `500 {"error":"mkdir …: not a directory","code":"internal"}`.
  - `PUT /files?path=<dir>` returns `500 "open …: is a directory"`.
  - `PUT /files?path=<file>/child` returns 500.
  - `DELETE /files?path=/&recurse=true` returns `500 {"error":"refusing","code":"internal"}`. The refusal itself is correct; only the status is wrong.
- **Suspected cause:**
  - `apps/api/src/api/sandboxes.ts:5636`: mkdir maps every guest error to 500.
  - The `putSandboxFile` catch at `sandboxes.ts:2554` does not map ENOTDIR or EISDIR.
  - `apps/api/src/api/guestFileErrors.ts:18` falls through to 500 for the root refusal.

### F3. `files/replace` reports ok:true when sed failed and nothing changed

- **FIX:** PR #1618 (always-/ delimiter with escaping; failed sed = 422 replace_failed, ok:false). All four PRs are merged into gh/bench/main e58cfa11c.
- **Check:** `files.deep.replace_never_silently_noops`
- **Repro:** `POST /files/replace {"path":"/root/rp","find":"old","replace":"u/r#l|x!y@z%"}` returns `200 {"ok":true,"stdout":"sed: -e expression #1, char 13: unknown option to `s'"}`. The file is unchanged.
- **Suspected cause:**
  - `sandboxes.ts:5478`: when the text contains all six delimiters, the delimiter falls back to `|`, which is in the text.
  - `ok` is the transport's ok, not sed's exit status (xargs exits 123).

### F4. `GET /files/stat` of an empty file has no `size`
- **FIX: PR #1622.** The CP route fills in `size`/`mode`/`is_dir`/`mtime`, treating absent as 0. That covers every existing guest; the agent is unchanged.
- **Check:** `files.deep.stat_empty_file_has_size`
- **Repro:** PUT a 0-byte file, then `GET /files/stat` returns `{"ok":true,"exit_code":0,"mode":420,"mtime":…}`. There is no `size`, so SDKs read `undefined`/`None`. `list` does report `size: 0`.
- **Suspected cause:** `hosts/invm-agent/cmd/invm-agent/main.go:131` declares `Size int64 json:"size,omitempty"`, and `sandboxes.ts:5402` passes it through unchanged.

### F5. exec and processes run with HOME=/ while root's home is /root
- **FIX: PR #1621.** The agent sets HOME, USER and LOGNAME from passwd, and pt-init sets HOME for root. Both keep a HOME that the image or create-time env sets. Twin proof (2026-10-16 14:54–14:59Z, kortix-twin with #1619+#1621's pt-init and agent overlaid; runs `ac9fb8` base and `9061c7` candidate): FAIL on the base, PASS on the candidate; template restored afterwards.
- **Check:** `exec.deep.home_is_users_home`
- **Repro:** `POST /exec {"cmd":"echo $HOME"}` prints `/`. Root's home is `/root` in both `getent passwd root` and toolbox `user-home-dir`.
- **Impact:** `~`, `git config --global`, `pip --user` and npm's cache land in `/`.
- **Suspected cause:**
  - pt-init (`infra/scripts/template-from-docker.sh`, env section before `:891`) never exports HOME.
  - So everything inherits the kernel's `HOME=/` for init.

### F6. `/terminal` upgrades before it validates: a plain GET is a 500, an unknown sandbox gets a 101

- **FIX:** PR #1620 (terminalPreflight: 404/409/426/501 before the 101; foreign org = same 404 as missing). All four PRs are merged into gh/bench/main e58cfa11c.
- **Check:** `pty.terminal_refusals_are_http`
- **Repro:**
  - `GET /v1/sandboxes/{id}/terminal` without `Upgrade: websocket` returns `500 text/plain "upgrade failed"`. The route promises 426.
  - A WebSocket upgrade on `sbx_000…` returns `101`, then the server closes with `(1011, 'no sandbox')`. It should be a 404.
- **Suspected cause:**
  - `apps/api/src/server.ts:3446` intercepts `/terminal` before `app.fetch()` and upgrades first.
  - The Hono route's 404/409/426 checks (`sandboxes.ts:4588-4601`) are never reached.
  - From the code, not verified: `open()` closes `1008 'forbidden'` for another org's id and `1011 'no sandbox'` for a missing one, so a caller can tell the two apart.

### F7. Toolbox `process/execute` without a command runs an empty shell (200) instead of 400

- **FIX:** PR #1618 (400 invalid_request, nothing runs). All four PRs are merged into gh/bench/main e58cfa11c.
- **Check:** `toolbox.process.execute_requires_command`
- **Repro:**
  - `POST /toolbox/{id}/process/execute {"cwd":"/tmp"}` returns `200 {"exitCode":2,"result":"sh: 1: Syntax error: end of file unexpected"}`.
  - The same call with `{"command":""}` returns `200 exitCode 0`.
  - Both surfaces behave the same.
- **Suspected cause:** `apps/api/src/compat/daytona/toolbox.ts:121`: `b.command ?? ''` is never validated.

## Account surface

### A1. Mutations on an unknown or foreign id answer 200 `{ok:true}` and write audit rows

- **FIX:** PR #1623 (404 api_key_not_found / member_not_found / invite_not_found, no audit row). All four PRs are merged into gh/bench/main e58cfa11c.

- **Check:** `errors.account_routes_machine_codes`.
- **Repro:** with any owner key, send each of:
  - `DELETE /v1/auth/api-keys/key_01GIGA…`
  - `PATCH /v1/auth/orgs/members/user_01GIGA…` with `{"role":"member"}`
  - `DELETE /v1/auth/orgs/invites/inv_01GIGA…`
- **Evidence:** all three return 200, where 404 is expected. Org B's `DELETE` of org A's
  key id also answers 200; the key keeps working, so isolation holds, but the response lies.
- **Suspected cause:** the handlers never check the affected row count, and they write the
  audit row unconditionally:
  - `apps/api/src/api/auth.ts:1161-1174` (api-keys delete: `apikey.revoked`)
  - `auth.ts:635-678` (member PATCH: `org.member_role_updated`)
  - `auth.ts:850-866` (invite delete: `org.invite_revoked`)
- **Impact:**
  - A client cannot tell a typo'd id from success.
  - An org's audit log can claim it revoked another org's key id, or re-roled a user who
    is not a member.

### A2. `/v1/capacity` says a host fits a shape that the scheduler refuses

- **FIX:** PR #1623 (publicCapacity.ts reuses the scheduler's ratios + health/heartbeat/pool gates). All four PRs are merged into gh/bench/main e58cfa11c.

- **Check:** `account.capacity_predicts_placement`.
- **Repro (Dev, 2026-10-16 13:58Z):**
  - `GET /v1/capacity` returns `ramMb.maxOneHost` 6967 (and 5943 earlier).
  - At the same moment, `POST /v1/sandboxes` for 1c/1024MB returns 503 `unavailable`,
    with both hosts excluded for `ram_allocation_limit` (`ram_allocated_mb` 26112 >
    `ram_limit_mb` 25644 / 25542).
- **Suspected cause:**
  - `apps/api/src/server.ts:2213-2244` computes `free`/`maxOneHost` from `ram_total_mb`.
  - The scheduler admits against `ram_total_mb * ramAllocRatio()` (`scheduler.ts:251`).
  - `free` also sums every host, not only `state='ready'` ones.
- **Impact:** agents and the dashboard that size work from `/v1/capacity` are told it fits,
  then get 503s.

### A3. The terminal WebSocket: see F6, with its cross-org case verified live

- **FIX:** PR #1620. All four PRs are merged into gh/bench/main e58cfa11c.

- **Seen in:** `isolation.sandbox_routes_cross_org`, as a note.
- **What was measured on Dev:** org B's real WebSocket to org A's sandbox gets 101, then
  close 1008, with no data frames.
- **Positive control:** A's own socket sees the echoed command.
- **Conclusion:** no cross-org crossing. A plain GET is still F6's 500.

### A4. Dev guests have no DNS, and the edge cannot reach exposed ports

- **Seen in:** `secrets.binding_injects_on_egress` skips; the network area owns the failing checks.
- **Repro (2026-10-16 14:05Z):** in a fresh pt-base sandbox on Dev:
  - `urllib.urlopen('https://httpbin.org/headers')` fails with `Temporary failure in name resolution`;
  - `hostname -I` is empty;
  - every exposed port answers 502 `upstream unreachable: Failed to connect` through the
    edge, even with `python3 -m http.server`.
- **Impact:** secret injection on egress cannot be exercised on Dev until guest networking
  works. The check skips with its reason instead of blaming secrets.

### A5. Observations (not failing checks)

- **Avatars are readable across orgs.** `GET /v1/auth/users/{userId}/avatar` serves any
  user's avatar to any authenticated key (`auth.ts:322-345`, no org check). Low risk,
  because user ids are ULIDs.
- **Dev has 15 failed `app-*` templates with `org_id NULL`, visible to every org.**
  - They come from admin-token app e2e runs on 2026-07-10.
  - One exposes a private repo URL: `git:https://github.com/kortix-ai/platinum-apps-e2e-private`.
  - Org-null templates are global by design (`templates.ts:215`). An admin-token app
    deploy should not mint them.

## Compatibility APIs and real clients (checks_deep_compat.py), dev 2026-10-16

SDKs under test (pinned, installed in `/opt/giga-sdk` on the bench CP): `@daytona/sdk@0.199.0` and
`e2b@2.35.0` (TS, the verify/compat/run.sh pins); `daytona==0.224.1` and `e2b==2.56.0` (pip, latest);
our `platinum-sdk==0.5.0`, `@platinum-dev/sdk@0.9.0`, `@platinum-dev/cli@0.6.0`.
Setup on 2026-10-16: `flags.compat_daytona_enabled` and `flags.compat_e2b_enabled` were **false** on Dev
and on the bench (every compat route 404); both were set true through the admin config API. Prod has
both on.

### C1. E2B create is a 500 on every lane, and the sandbox it made keeps running
- **Checks:** `compat.e2b_rest`, `compat.e2b_py_sdk`, `compat.e2b_envd_domain`.
- **Repro:** `POST /api/e2b/sandboxes {"templateID":"pt-base"}` answers
  `500 {"code":500,"message":"refusing to mint an envd access token with the default compat secret; set PT_COMPAT_TOKEN_SECRET"}`.
  The sandbox exists, though: `GET /api/e2b/sandboxes?metadata=giga_run%3D<run>` lists it `running`.
  One Dev run left 10 such sandboxes; `compat.e2b_rest` now finds and names them (and the runner deletes them).
- **Evidence:** `PT_COMPAT_TOKEN_SECRET` is in none of `apps/api/.env.{dev,staging,prod}` and not in the
  bench's `/etc/platinum/control-plane.env`. Prod has the E2B flag on. Every prod E2B create should
  fail the same way, but no check ran there to prove it.
- **Suspected cause:** `compat/e2b/controlPlane.ts:65-70` creates the sandbox, *then* builds the
  response. `toE2bCreateResponse` calls `mintEnvdAccessToken` (`compat/e2b/accessToken.ts:41-44`),
  which throws under the default secret. `connect` (`controlPlane.ts:108-111`) mints too.
- **Fix:**
  - Set `PT_COMPAT_TOKEN_SECRET` per lane.
  - Mint, or check that minting is possible, before the create, and answer a typed 503 when it is not.

### C2. The current Python Daytona SDK cannot create or get a sandbox: `kvm` is missing
- **Check:** `compat.daytona_py_sdk`.
- **Repro:**
  1. `pip install daytona` (0.224.1).
  2. Run `Daytona().create(CreateSandboxFromSnapshotParams(snapshot="pt-base"))` against `<api>/api/daytona`.
  3. It raises `DaytonaError: 1 validation error for Sandbox kvm Input should be a valid boolean [input_value=None]`.
- **Evidence:** `daytona_api_client.models.sandbox.Sandbox.from_dict(GET /api/daytona/sandbox/{id})` fails on `kvm` alone.
  With a shim that defaults `kvm=False`, the rest of the Python flow passes 27/29 rows. The two
  failures are sessions (C6) and a list call in the test itself, since fixed.
  The TS SDK 0.199 does not require the field.
- **Suspected cause:** the Daytona sandbox mapper in `compat/daytona/adapters.ts:~204-224` has no `kvm`.
- **Fix:** emit `kvm: false`. Pin the Python SDK in CI next to the TS pin.

### C3. A compat input that fails native validation is a 500, not a 400
- **Check:** `compat.daytona_rest_sandbox`.
- **Repro:** `GET /api/daytona/sandbox/{id}/ports/0/preview-url` (or port 70000) answers
  `500 {"statusCode":500,"message":"request failed (500)","code":"error"}`.
  Native `POST /v1/sandboxes/{id}/expose {"port":0}` answers a 400 `bad_request`.
- **Suspected cause:** `compat/core/dispatch.ts:29`. The internal `dispatcher` Hono app has no
  `onError`, so a validator throw becomes Hono's default 500 text. The top level gets its 400s from
  `server.ts:360 app.onError`. `unwrap()` (`sandboxService.ts:68-72`) then reports `request failed (500)`.
  This hits every compat call that relays to a native route that validates by throwing.
- **Fix:** give `dispatcher` the same `onError` mapping as `app`.

### C4. Daytona's documented preview header `x-daytona-preview-token` is refused
- **Check:** `compat.daytona_preview_token`.
- **Repro:** take `url` and `token` from `GET /api/daytona/sandbox/{id}/ports/3000/preview-url`, then request the bare url:
  - with no header: 404;
  - with `x-daytona-preview-token: <token>`: 404, the same as no token;
  - with `x-pt-preview-token: <token>`: passes the gate (502 on Dev, because of A4).
- **Impact:** a migrated client that sends Daytona's documented header never gets past the gate.
  The url works only because it embeds `?t=`.
- **Suspected cause:** `apps/edge/src/previewToken.ts` `extractPreviewToken` dropped the header on
  purpose. `previewToken.test.ts:3-6` says "nothing sends it to platinum", which is false for Daytona SDK users.
- **Fix:** accept `x-daytona-preview-token` as an alias of `x-pt-preview-token`.

### C5. Platform bookkeeping leaks into Daytona `labels` and E2B `metadata`
- **Check:** `compat.metadata_roundtrip`.
- **Repro:** create with `labels={"giga_run":…,"team":"giga"}`. Both of these come back with extra keys:
  - `GET /api/daytona/sandbox/{id}` `labels`;
  - `GET /api/e2b/sandboxes/{id}` `metadata`.
- **Evidence:**
  - The extra keys are `agent`, `res`, `network`, `exposures` and `code-toolbox-language`, depending on the sandbox's history.
  - E2B `metadata` values are objects (for example `res: {cpuPct,…}`). Both SDKs type `metadata` as `Dict[str, str]`.
- **Suspected cause:** the label mapper takes all of `sandboxes.metadata` (`compat/daytona/adapters.ts:194-201`). E2B's `toE2bSandbox` (`compat/e2b/map.ts:45+`) passes it through as is.
- **Fix:** strip platform-reserved keys in both mappers.

### C6. Dev's template cannot run what the Daytona SDK does next (environment, not code)
- **Checks:** `compat.daytona_ts_sdk`, `compat.daytona_rest_sessions`.
- **Evidence:**
  - Every `/process/session*` call answers a typed 501: "this sandbox's in-VM agent predates managed processes … rebuild the template". Dev's pt-base has a stale invm-agent.
  - `codeRun` javascript fails with "node is not installed in this sandbox's template".
- **Fix:** rebuild Dev's pt-base. The checks stay red until then.

### C9. The current Python E2B SDK creates through `POST /api/e2b/v2/sandboxes`, which is a 501
- **Check:** `compat.e2b_py_sdk`.
- **Repro:** `pip install e2b` (2.56.0), then `Sandbox.create(template="pt-base")` with `E2B_API_URL=<api>/api/e2b`.
  It raises `SandboxException: 501: e2b-compat: POST /api/e2b/v2/sandboxes not implemented yet`.
- **Comparison:** `e2b@2.35.0` (TS, the run.sh pin) posts to `/sandboxes` and gets C1's 500 instead.
- **Suspected cause:** `compat/e2b/controlPlane.ts:96-97` routes only `GET /v2/sandboxes`. The v2 create falls through to the catch-all 501.
- **Fix:** route `POST /v2/sandboxes` to the create handler (after C1), and pin the Python SDK in CI.

### C7. The E2B envd half has no domain anywhere
- **Check:** `compat.e2b_envd_domain`.
- **Evidence:** `PT_E2B_DOMAIN` is unset on the Dev and prod CPs. The create response's `domain` is
  empty, and `api.e2b.platinum.dev` does not resolve.
- **Impact:** even after C1, the real SDK can only create, list, pause and kill. Every
  `sandbox.commands` and `sandbox.files` call needs `49983-<id>.<domain>`.

### C8. Smaller contract gaps (failing rows or notes)
- **Daytona `getMetrics()` throws in `@daytona/sdk` 0.199.** It first calls `GET <base>/config` to
  find `analyticsApiUrl`. Platinum 404s `/api/daytona/config`, so the SDK never reaches its fallback
  `/sandbox/{id}/telemetry/metrics`, which Platinum does serve.
  Fix: serve `GET /api/daytona/config` without `analyticsApiUrl`.
- **Native and compat ids are one-way.** Compat ids are the lowercase ULID. Compat resolves both
  forms. Native `/v1/sandboxes/<compat id>` answers 404, so an id copied from a Daytona or E2B
  response does not work with `pt` or the SDKs.
- **Start from archived was a 404 once.** It returned `404 sandbox_not_found` (the native code) for
  a sandbox that read `archived`, in 1 of 4 runs (dev run `20261016T140135-5266ee`,
  `compat.daytona_rest_fork_archive`). It did not reproduce in 3 direct tries. Cause unknown.
- **The upload cap is not documented on the compat surface.** One upload is capped at 16,773,120
  bytes by the host proxy. Over the cap is a typed 413 and the file is untouched (checked). The
  Daytona SDK does not split, so a larger `uploadFile` fails.
- **Archiving an `archiving` sandbox** answers 409 with `code: "error"`, not a specific code.
## snapshot: the scrub flags leave the create-time env secret and private SSH keys in clones (2026-10-16, dev)
- **FIX: PR #1619.**
- **FIX: PR #1632, the refusal's status.** A scrub refused for an old template agent was `500 snapshot failed`. It is now `409 scrub_unsupported_agent`, or `503 scrub_unverifiable` when the agent doesn't answer. The check now names that refusal and fails a 500 outright. It keeps failing until the target template is rebuilt with the new agent.
  - `scrub_env` filters `/etc/pt-env`, `/etc/environment` and the s6 envdir when it is on disk.
  - `clear_ssh_keys` removes private keys for every user and empties `authorized_keys`.
  - The agent advertises `snap.scrub2`, and the host refuses a scrubbed snapshot from an older agent.
  - Exposure (read-only counts): prod has 0 scrubbed snapshots since 2026-09-20 and 0 templates ever made from a snapshot; 5 of its 36 snapshots predate the log (1 live clone). Dev has 3, all giga runs, with 0 live clones.
  - Twin proof (2026-10-16 14:54–14:59Z, kortix-twin with #1619+#1621's pt-init and agent overlaid; runs `ac9fb8` base and `9061c7` candidate): FAIL on the base, PASS on the candidate; template restored afterwards. The clone's exec env no longer carries the secret either.

- **Check:** `snapshot.deep.scrub_flags_keep_secrets_out_of_clones` (`verify/giga/checks_deep_snapshot.py`).
- **Repro:**
  1. Create with `env: {"GIGA_SCRUB": "<secret>"}`.
  2. Write `/root/.ssh/id_ed25519`.
  3. `POST /snapshot {"scrub_env": ["GIGA_SCRUB"], "clear_ssh_keys": true, "clear_tmp": true}`.
  4. `POST /clone {"snapshot_id"}`.
- **Evidence:** in the clone, `grep -rl <secret> /etc` finds `/etc/pt-env`, and `~/.ssh/id_ed25519` is still there. The docs say these flags "wipe secrets before a snapshot goes into a clone or fork" (docs/snapshots.md:50).
- **Suspected cause:** `hosts/invm-agent/cmd/invm-agent/main.go` `doPrepSnapshot` (~l.736-760) has two gaps:
  - `scrub_env` filters only `/etc/environment`. The platform writes create-time env to `/etc/pt-env` (host-agent debugfs before boot, `apps/api/src/api/sandboxes.ts:3826`), so the secret ships in the snapshot.
  - `clear_ssh_keys` only truncates `/root/.ssh/authorized_keys` and never touches private keys.
- **Fix:**
  - `scrub_env` also drops the matching keys from `/etc/pt-env`, including b64-marker lines.
  - `clear_ssh_keys` removes `~/.ssh/id_*` and `/home/*/.ssh/id_*`. Otherwise, document exactly what each flag wipes.

## template: the first create from a fresh template fails on its own build host, "rootfs missing on this host (not built here)" (2026-10-16, dev)

- **Checks:** `template.deep.from_image_contract_and_warmth` and `template.deep.edit_defaults_running_sandbox_keeps` (`verify/giga/checks_deep_template.py`). Run `20261016T141328-14c66c` failed; it passed in run `20261016T135845-515bf4`, so it is placement-dependent.
- **Repro:** build `POST /v1/templates/from-image {debian:12-slim}`, wait for `ready`, then create two sandboxes from it at once. Both land on the host that built it and end `failed-start`. `exec` then answers `409 sandbox_not_running state=failed-start`.
- **Evidence (dev DB):**
  - Template `tpl_01M52GZ4ZEXTTM8QNMBPC1HAYY`: `template.build_from_image` finished `done` on `host_PCEXPTXW50F9BEYY71K2GRKZ62` at 14:14:54.
  - At 14:14:57, `sandbox.create` for `sbx_01M52H1RW451HYG8JE3DYCJ2VJ` and `sbx_01M52H1RYH5E3JP7R21W447JMT` failed on that same host with `template rootfs /var/platinum/data/templates/org_01krkawtmaqwxcz9ypvc0apqwn__giga-deep-20261016t141328-14c66c/rootfs.ext4 missing on this host (not built here)`.
  - At 14:14:59, a `template.materialize` on the other host succeeded, and every later create there worked. A create on the build host at 14:15:21 also worked.
- **Suspected cause:**
  - The scheduler treats the build host as already holding the rootfs. Yet the flat `rootfs.ext4` is absent there for a few seconds after `ready` (the post-build chunk/publish step?).
  - Nothing retries the create on another host or materializes it first. Host pre-flight is at `hosts/host-agent/cmd/host-agent/main.go:5256`.
- **Effect:** "build a template, then create from it" (docs/templates.md) intermittently returns a dead sandbox on the first try.
- **ROOT CAUSE + FIX: PR #1663 (host-agent; twin rating `gh-fix-fresh-template-rootfs-on-build-ho-db5ae2b` queued).** Neither placement nor the pre-flight is at fault:
  - **Trigger:** the build host's flat rootfs has no `.manifest-etag` sidecar, so both creates' `MaterializeFrom` saw "manifest changed" (host journal 14:14:57).
  - **The race:** that freshness check, and its `os.Remove(rootfsPath)`, ran OUTSIDE the per-path singleflight. The caller whose HEAD answered later deleted the rootfs the other caller had just re-published.
  - **Fix:** remove nothing outside the singleflight. `doMaterialize`'s atomic rename replaces stale bytes.
  - **Test:** a regression test with a stalled HEAD saw the published file vanish 2,345 times on the old code; 0 with the fix.

## placement: one tenant's CPU burn makes its host refuse every create and start (2026-10-16, bench)

- **Checks:**
  - `load.noisy_neighbour` (`verify/giga/checks_load.py`), runs `20261016T140336-ce2443` and `20261016T144212-785f63`;
  - `load.sustained_prod_mix` (`restart:503`).
- **Repro:** on the twin (one host, 8 CPUs), create two 4-vCPU pt-base boxes and spin `while :; do :; done` on every vCPU. The host reads 99.7% CPU. A third, 1-vCPU create then answers `503 {"error":"no capacity","excluded_hosts":[{"reason":"cpu_saturated"}]}` on every retry, 27.7 s in both runs. Under the prod op mix, with host CPU averaging 42 to 49%, `POST /start` of a box stopped on that host answers `503 {"error":"host saturated — cannot start sandbox right now","code":"capacity","state":"stopped"}`. 10 of 232 restarts still failed after 6 retries.
- **Why it matters:** placement treats *measured* host CPU as capacity, so a single org's busy loop denies placement to every other org on that host. Prod has other hosts to spill to, but:
  - a stopped box's start is held on its source host (`placement.resume_flap_host_cap`, #1532), so its owner gets the 503;
  - in any one-host pool or region, everyone gets it.
- **Isolation itself held:** the victim's CPU loop slowed 1.14 to 1.24×, and an fsync'd 256 MB write 1.28 to 1.51×.
- **Suggested:** let a start that is pinned to a saturated source host queue, or fetch-resume elsewhere, instead of 503. Have the CPU guard weigh the requesting org's own share before refusing others.

## files: a sandbox file PUT of 100 MB or more gets Cloudflare's HTML 502/413, not the API's JSON 413 (2026-10-16, dev)

- **Check:** `flow.data_job_200mb` (it now uploads in 15 MiB parts).
- **Repro:** `PUT /v1/sandboxes/$ID/files?path=/root/u.bin` from Python urllib:
  - 32 MB and 64 MB answer `413 {"code":"payload_too_large","max_bytes":16773120}` in 0.2 to 0.3 s;
  - 100 MB and 128 MB answer `502` (Cloudflare's HTML page);
  - 101 MB answers Cloudflare's HTML `413`.
- **Single GETs are not capped:** a single `GET` of a 200 MB file works (56 MB/s).
- **Cause:** likely the same as the volume entry above: an early 413 while the edge is still forwarding the body. The 16 MiB single-write cap is not in the OpenAPI description of `PUT /v1/sandboxes/{id}/files`, so SDK users find it by failing.
- **Fix:**
  - read and discard the body, or answer 413 before the edge buffers it;
  - document the cap and a supported chunked or append upload path.

Also confirmed: `flow.agent_quick_session` fails on dev's default `pt-base` with the eth0-DOWN bug above. The guest cmdline carries `pt_ip=` and `/sbin/pt-init` parses only `dnah_ip=`. The rename landed in 458c9b28b (2026-06-19); the template was built 2026-06-10. The same flow passes on `pt-celld` in 5.2 s.

## Compat fixes for C1–C9: PRs, and what turning on E2B in prod takes (2026-10-16)

The C-findings themselves live in the "Compatibility APIs and real clients" section (feat/giga-eval).
All three branches are merged into `bench/main` (5cf3ee262).

- **FIX: PR #1625, C1 + C9.** E2B create and connect refuse with a typed 503 (`reason: e2b_compat_not_configured`) **before** creating anything when no envd token secret is set.
  - A failure after create deletes the sandbox before answering.
  - A blank secret counts as unset.
  - `POST /v2/sandboxes` and `POST /v2/sandboxes/:id/connect` are routed; the current Python e2b uses them.
  - `connect` on a paused, stopped or archived sandbox resumes it and waits for `running` (201), as `Sandbox.connect(id)` documents. `/resume` waits too.
  - Tests: `compat/e2b/controlPlane.test.ts` fails 11/12 before the fix and passes 12/12 after.
  - Should flip: `compat.e2b_rest` and `compat.e2b_py_sdk`, on Dev once it has the secret (#1627).
- **FIX: PR #1626, C3 + C5 + C2 + C8 (the `/config` part).**
  - C3: the compat dispatcher installs the API boundary's `apiOnError` (moved out of `server.ts`), so native ZodErrors reach vendors as 400s.
  - C5: Daytona `labels` and E2B `metadata` hold only the caller's keys, as str→str (`compat/core/userMetadata.ts`).
  - C2: Daytona `Sandbox.kvm=false`.
  - C8: `GET /api/daytona/config` exists with no `analyticsApiUrl`, so `getMetrics()` falls back to `/telemetry/metrics`.
  - Tests fail before the fix and pass after: `adapters.test.ts` (3 new), `core/dispatch.onError.test.ts` (3), `daytona/config.test.ts` (2).
  - Should flip: `compat.metadata_roundtrip`, `compat.daytona_py_sdk`, the getMetrics row of `compat.daytona_ts_sdk`, and the port 0/70000 rows of `compat.daytona_rest_sandbox`.
- **FIX: PR #1627, Dev only.** `PT_COMPAT_TOKEN_SECRET` is in `apps/api/.env.dev`: a fresh random value, encrypted from stdin; `env.sh check` decrypts it. Staging and prod stay unset on purpose.
- **Not fixed here:**
  - C4 (`x-daytona-preview-token` alias, `apps/edge`). **FIX: PR #1635.** The header was dropped in #78 as a rename, with no security reason. It is now read last, on the same HMAC verify, and the CP's WebSocket forward carries it. Check: `compat.daytona_preview_token`.
  - C6 (Dev pt-base is stale: rebuild).
  - C7 (no `PT_E2B_DOMAIN`: the launch list below).
  - Native `/v1` resolving lowercase compat ids. **FIX: PR #1631.** The ingress canonicalizes a ULID-shaped `/v1/sandboxes/:id` segment to `sbx_<ULID>` before the terminal upgrade and Hono (`sandboxIdPath.ts`). Check: `compat.e2b_rest`.
  - Template alias echo (Daytona `snapshot` / E2B `templateID` showed `inline-<hash>` for a `pt-base` create). **FIX: PR #1631**, via `displayTemplateName()`. Checks: `compat.native_parity`, `compat.daytona_rest_sandbox`, the get_info row of `compat.e2b_py_sdk`.
  - The start-from-archived 404 seen once.
- **Leaked boxes:** 0 to clean. No live sandbox in the giga org carries an E2B/giga tag older than the current run. The check runner had already deleted the C1 leaks; 848 giga-org sandboxes were deleted on Dev in 12 h. The other 6 running boxes in that org are untagged and date from 2026-09-05, so they are not giga's and I left them alone.
- **Prod today:** `flags.compat_e2b_enabled=true` with no secret and no domain. The CP journal shows 0 `/api/e2b` requests in 7 days, so C1 is latent there. Until #1625 is on prod, any E2B create on prod would 500 and strand a running box. If E2B is not about to launch, turning the flag off is the safer interim, but that is the owner's call.

### Turning on E2B in prod: checklist
1. **#1625 on prod first,** so a half-configured lane refuses cleanly instead of leaking.
2. **`PT_COMPAT_TOKEN_SECRET` in `apps/api/.env.prod`:** a fresh value, never Dev's, set from stdin (`openssl rand -base64 48 | node set-from-stdin …`, not `env:set`, which takes the value in argv). Then `env.sh check`.
3. **`PT_E2B_DOMAIN`** (e.g. `e2b.platinum.dev`) in `.env.prod`. `host.ts` derives three host shapes from it, and server.ts routes them before the preview gateway:
   - `api.<domain>` → control plane;
   - `49983-<id>.<domain>` → envd RPC at the CP;
   - `<port>-<id>.<domain>` → re-hosted onto `<port>-<id>.<PT_SBX_DOMAIN>`, the existing preview gateway.
4. **DNS (Cloudflare):** `api.e2b.platinum.dev` and `*.e2b.platinum.dev` → the prod CP origin.
   - TLS: Universal SSL covers only `*.platinum.dev`, not a second-level `*.e2b.platinum.dev`.
   - Either buy an Advanced Certificate for `*.e2b.platinum.dev` and keep the records proxied, or make them DNS-only and have the CP's Caddy terminate TLS with a DNS-01 wildcard (as the sandbox wildcards do).
   - WebSocket and long-lived envd streams must pass, so check Cloudflare's proxy timeouts.
5. **CP Caddy:** accept those hostnames and pass the Host header through unchanged (the CP routes on it).
6. **Prove on staging, then prod-light:** `compat.e2b_rest`, `compat.e2b_py_sdk` and `compat.e2b_envd_domain` (SDK commands/files over envd), then add one E2B create/kill to the 15-min prod light run.

## prod synthetic: first journey runs (2026-10-16, prod)

- **Result:** `run.sh prod-journey` (10 checks, 7 sandboxes, 180 s) passed 10/10 on api.platinum.dev (run `20261016T150809-379da1`), with 0 sandboxes left behind. The new 15-min pulse passed 5/5 (4 sandboxes).
- **No prod bug found.** The first run's 4 failures were harness problems, since fixed:
  - `template.catalogue_lists_target_template`: on prod `pt-base` is the default ALIAS (`apps/api/src/defaultTemplate.ts`), not a catalogue row. The check now accepts the alias.
  - Two 429s: the org write limit (20/s sustained). File PUT/GET now retry 429/503 like a client and note each retry. Prod runs use `--parallel 2`.
  - One failure was mine: a manual sweep with `--older-min 0` deleted a sandbox mid-check.
- **Concern (needs a decision):** the prod key `giga-eval synthetic` lives in a busy real workspace, org_01KVE0DCVECHXQCJYDPNVKMF9C.
  - That org's own traffic already took 937 write 429s in 7 days (prod CP journal, `/processes/*/stdin`).
  - The synthetic's writes share its 20/s budget, so they can push that workload into 429s and the reverse.
  - Fix: a dedicated synthetic org plus key on prod. That is a prod mutation, so it waits for the owner's go.
- **Observation:** TTFC after a create is well above the create API time on a non-warm path:
  - `create_small`: TTFC 3.4 s vs API 1.47 s; the first run was 6.7 s vs 1.43 s.
  - `create_hot`: 1.43 s vs 1.31 s.
  - The 2–5 s gap between "running" and the first exec answering is what the series now tracks per hour.

## prod: a public exposure came back private (token-required) — seen on the panel sandbox (2026-10-16)

- **Seen:** the prod panel sandbox `sbx_01M4VPT5H44XHDSNBHHFN6JXHW` had port 8080 exposed **public**, with basic auth inside. On 2026-10-16 ~15:20 UTC the edge answered `404 "This sandbox URL is not active" (token-required)`, and `metadata.exposures` read `{"8080":{"public":false,"has_token":true,"generation":0}}`.
- **Context:** `metadata.migratingSince` = 1792042629 (2026-10-15 05:37 UTC). The box had been relocated, so a migration or resume path probably re-registered the exposure as private. Not proven.
- **Fix applied to the panel:** `POST /v1/sandboxes/:id/expose {"port":8080,"public":true}` → 200, and the panel serves again (401 without basic auth, 200 with it).
- **Eval gap:** no check asserts that `public` survives stop/start, resume on another host, or migration. Add one: expose public → stop → start (and, on bench, a relocate) → unauthenticated GET must still reach the guest.
- **VERDICT (2026-10-16, relocation fork): no mechanism found, and a move keeps the mode.**
  - **Code:** nothing but expose and unexpose writes `metadata.exposures` (`sandboxes.ts` `exposePorts`, `DELETE /expose`). `migrateSandbox` only stamps `migratingSince`.
  - **Dev, forced admin move between the 2 hosts, twice:** port 8080 stayed `{"public":true,"has_token":false}`. A private port stayed token-gated (404 without a token) before and after.
  - **Prod panel:** its 05:37 move was a reconciler rebalance (`[migrate] … via=fast … final=stopped`). The sandbox (created 2026-10-13 22:40) has no create or expose rows in `audit_events`, while its org's audit goes back to 2026-10-11, so whether it was ever public cannot be shown. `pt sandbox expose` has no `--public` flag, so it may always have been private.
  - **Count of other public→private flips after a move on prod in 7 days:** not measurable, because no history of the exposure mode is kept.
- **GUARD:** `relocation.exposure_survives_move` (heavy, network; needs `meta.admin_key_file` and two ready hosts, i.e. Dev; skips without them). It passed on Dev 2026-10-16. On Dev, public reachability was not asserted, because the edge answers 502 for every guest there, moved or not.

## env: PATCH /env with null cannot remove a create-time variable (2026-10-16, dev)

- **Check:** `env.patch_merges_and_reaches_new_exec` fails on every Dev run since it first ran there (14:57, 14:59, mutation control).
- **Repro:** create with `envVars {"GIGA_DROP":"d"}`, then `PATCH /env {"env":{"GIGA_DROP":null}}` → 200, and the API's envVars no longer hold it. `exec env` still prints `GIGA_DROP=d`, and so does a login shell.
- **Cause:** create-time env is written into the guest at boot (`/etc/pt-env` and `/etc/environment` both carry the key). exec overlays the current envVars per call, so a PATCH can add or change a key, but it never unsets one the guest's base environment already exports.
- **Fix direction:** exec/process env construction must unset keys that were removed (track removed keys, or have the in-VM agent start from a clean env plus the per-call overlay), and the guest files should be rewritten on PATCH or stop carrying user env.
- **FIX: PR #1634.** PATCH records removed keys in `metadata.envUnset`. `/exec`, `/run-code` and `/processes` run `env -u K` before the stored env. The receipt says `applies: next_exec`, and the docs and SDK comment match. The check now also asserts the receipt.
- **Side note:** `GET /v1/sandboxes/:id` no longer returns `envVars` keys on Dev (#1612 took env_vars off the row load). If any client reads env back from GET, that is a contract change.

## eval: giga's own blind spots, found by the mutation proxy (2026-10-16, dev)

`verify/giga/mutate/` puts a lying proxy between giga and the API, one lie per run (`verify/giga/MUTATION.md`). The first full run caught 24 of 26 lies. The two it missed were real holes, both closed:
- **A stop that never stopped:** the API says stopped and GET agrees, but the VM keeps running. RAM, processes, clock and disk all survive a stop that never happened, so every stop/start check passed. **Fix:** a guest freeze witness (a 100 ms clock-stamp loop in the guest; a real stop leaves a gap ≥ the 3 s hold). Now in `integrity.stop_start_keeps_ram_process_clock`, `integrity.disk_file_survives_stop_start`, `lifecycle.stop_start_wait_params`, and the integrity RAM helpers. Real Dev stops show gaps of 3.7–4.1 s.
- **A delete that never deleted:** the API forgets the box, but the VM keeps running, billed and serving. **Fix:** `lifecycle.delete_stops_the_machine`: a public port the box served must go dark within 90 s of DELETE (Dev: 10 s).
- **Perf detection floor on Dev:** `startkind.resume.local_fresh` did not see +800 ms injected on every start. Dev resume TTFC ranges 0.7–3.0 s across 6 samples, so Dev cannot gate resume perf below ~1 s. Perf gates belong on the bench twin (p50 348 ms, tight); Dev perf is informational.
- **Exposure mode across lifecycle** (prod panel, above): `network.exposure_mode_survives_stop_start` (light) and `network.exposure_mode_survives_remote_resume` (twin, destructive), plus the mutation `exposure_flip_on_resume`, which really re-registers public ports as private after each start.

## env: PATCH /env applies adds and changes to the next exec but not removals (2026-10-16, dev)

- **Check:** `env.patch_merges_and_reaches_new_exec`. It fails on every dev run (14:50 and 15:20).
- **Repro:**
  1. Create with `envVars {GIGA_KEEP:k, GIGA_DROP:d, GIGA_CHG:old}`.
  2. `PATCH /env {"env":{"GIGA_NEW":"n","GIGA_CHG":"new","GIGA_DROP":null}}` returns 200.
  3. The next exec sees `GIGA_NEW=n` and `GIGA_CHG=new`, but still `GIGA_DROP=d`.
- **Why:** the route doc (`sandboxes.ts` PATCH `/:id/env`) says a running guest is not touched and the change lands in `/etc/pt-env` at the next cold boot. Exec still layers the stored `envVars` over `/etc/pt-env`, so a set key shows up at once, while a removed key keeps coming from `/etc/pt-env`. Users see half-applied semantics.
- **Fix options:** have exec unset the keys a PATCH removed (`env -u`, or a tombstone list next to `envVars`), or rewrite `/etc/pt-env` live on PATCH. At minimum, the response should say which keys take effect when.
- **Watch:** #1612 (exec stops reading `envVars`) may also stop adds and changes from reaching a running guest. Re-run this check after Dev runs ≥ 7ce1a0bfd.
- **FIX: PR #1634.** Chosen contract: every change, removals included, applies to the next command; the boot environment follows at the next cold boot. #1612 kept exec reading env through `sandboxEnvCached`, so adds and changes still arrive.

## isolation: "org B disturbed A's process" (2026-10-16, Dev) — NOT a crossing; an unexplained early process exit

- **Seen:** `isolation.sandbox_routes_cross_org` failed twice as SEVERITY-1: run 20261016T145003-0a4483 at 14:55 (sbx_01M52KBZAPNW7QA13RDZ6TVR6M) and iso-rerun 20261016T145716-8792d1 at 14:57 (sbx_01M52KF8K2V7EXDSTNB3GJW1T5). Both times, A's `sleep 900` (pid 142 / 145) was `running != true` 4 s after it started. Both ran on host 62.210.94.136, template inline-193026da22036ea5 (python:3.12-slim), CP 97fb55d8d.
- **Verdict: not an isolation crossing.**
  1. **CP journal:** every org-B request on both sandboxes was refused (55/55 and 54/54 refused with 404/403/400, none 2xx).
  2. **Code path:** the four B calls that name the handle (stdin, resize, signal KILL, DELETE) go through `loadProcTarget` → `loadSbxCached`, which is org-scoped (cache key `orgId:id`). They return 404 before any guest RPC.
  3. **Host-agent journal:** no command touched either sandbox between its create and its delete.
  4. **Terminal WebSocket:** B's WS runs *after* the liveness read. Dev already ran #1620 then.
  5. **Process record:** it was still present (same agent boot), so neither the sandbox nor the agent restarted. The guest really saw the process exit, but `exit_code`/`signal` were cut off by the check's 100-character truncation.
- **Repro:**
  - **0 of 80 later runs:**
    - 3 sequential runs;
    - 16 runs (4×4) beside a light run;
    - 1 run of the tightened check;
    - 44 runs (12 rounds × 4) beside a full light+heavy correctness run.
  - **No org B at all:** 0 of 16 runs (create, start `sleep 900`, poll every 0.5 s for 8 s).
  - **Pattern:** both failures fall in one 2-minute window, 14:55–14:57 UTC.
  - **Separate harness artefact:** 4 of the 48 heavy runs failed differently. Create's 30 s wait returned `provisioning` under load, so the next PUT got 409. The check now waits for running.
- **The check, tightened:**
  - **Evidence:** it starts a control process that org B never names, and keeps the full before/after process records, the B probe window, the target's logs and a guest snapshot (uptime, ps, dmesg, invm-agent.log).
  - **SEVERITY-1** only for:
    - a handle-targeted SIGKILL (signal 9 / 137, or -1 = unknown) while the control lives;
    - a vanished record;
    - any org-B 2xx.
  - **FAIL, explicitly "NOT attributable to org B":** any other death (before B's first call, both processes dead, a non-KILL exit). Commits 7ed1f1119 and bf1a2c670 on feat/giga-eval.
- **Open (platform):** a fresh guest's managed process exited within ~4 s of start, twice in 2 minutes on Dev, with cause unknown. The next occurrence will carry the exit code, signal and guest state. Prod exposure to a crossing: none found. Prod (a35360a0, pre-#1620) checks org ownership in the terminal `open()` before dialling the guest, and its process routes use the same org-scoped `loadProcTarget`.
- **Narrowed (2026-10-16 ~16:45 UTC):** `network.exposure_mode_survives_stop_start` passes on both **Dev** and **prod** (one public and one private port, across stop/start and pause/resume; public reachable 1.0–1.3 s after start). So a plain stop/start or pause/resume keeps the mode. The prod loss happened after a **relocation** (`metadata.migratingSince`), so look at the migrate/relocate path's exposure re-registration (`#1604` relocate, `#1606` wedged-VMM relocate, and the migrate route). The bench variant `network.exposure_mode_survives_remote_resume` is queued on the twin, which can't relocate across hosts.

## resume: /resume answers 200, then a doomed async relocation leaves the box stopped (2026-10-16, dev; found by the flake baseline)

- **Check:** `lifecycle.pause_resume`, flaky 1 in 4 rounds of the light flake baseline (`/var/lib/giga/flakes/20261016T1548`). It failed with `state 'stopped' after 60s, wanted running`.
- **Trace (Dev CP journal, sbx_01M52PM5V7388TP409F94CAC51):**
  1. 15:52:24 pause → 200.
  2. 15:52:25 resume → **200** (17 ms).
  3. `[migrate] host_01KYD0AA… → host_PCEXPTX…`.
  4. 15:52:55 `[resume] async migrate+start …: sandbox … has no usable cross-host snapshot, so it cannot move between hosts`.
  5. Row set back to `stopped`. The caller already had its 200 and never gets an error.
- **Cause:** `sandboxes.ts` POST `/:id/resume`, stopped branch (~7829 on main, ~7616 on prod). When the source host is *available* but `cantStartHere` (allocation, or `cpu_used_pct ≥ hostCpuRefusePct`), it starts an async `migrateSandbox` **without requiring `hasOffHostSnapshot`**. The `relocation_snapshot_unavailable` guard covers only `sourceUnavailable`. A box paused a second earlier has no published snapshot, so the move is doomed.
- **Prod:** same code. 768 `[migrate]` lines and 0 `async migrate+start` failures in the last 24 h, so it is latent there (prod publishes faster, or rarely sees pause → resume against a busy source).
- **Fix:** in that branch, relocate only when `hasOffHostSnapshot`, the same rule #1604 applies to `/start` (`capacityRelocationEligible`). Otherwise answer the capacity 503 with Retry-After, or wait for the stop-snap publish. Never 200 for a resume that cannot happen.
- **FIX: PR #1628** (`fix/resume-no-doomed-relocate`).
  - `/resume` applies `crossHostTransferRefusal` before answering. It waits up to 15 s when an upload is plausibly in flight; otherwise it returns 503 `relocation_snapshot_pending` with Retry-After, and the box stays put.
  - It also fixes a second cause in the same branch: `cantStartHere` compared raw cpu/ram totals while `reserveCapacity` admits a resident start under `cpu_alloc_ratio`, and under `ram_alloc_ratio` with the memory guard (new `residentStartFits`).
  - Tests: 3 new int tests fail on main and pass on the branch.
  - Guard: `lifecycle.pause_resume` now fails on a 2xx resume that falls back to stopped (c61a277e7).

## ops: the Dev operator credential giga uses to force relocations (2026-10-16)

- **What:** a dedicated Dev platform-admin identity for `relocation.exposure_survives_move`.
  - **User:** `user_giga_eval_dev_operator` (`giga-eval-dev-operator@dev.invalid`, `bauth_user.role='admin'`, no password, no email).
  - **Session:** one better-auth session, `sess_giga_eval_dev_operator_20261016`, which expires **2027-01-14 17:07 UTC** (90 days).
  - **Membership:** a plain `member` of the giga eval org `org_01KRKAWTMAQWXCZ9YPVC0APQWN`, which is also the session's active org.
  - **Token location:** only at `/etc/giga/dev-admin.key` on the bench CP (mode 600, root). Named by `dev.meta.admin_key_file` in both `/opt/giga/targets.json` and `verify/giga/deploy/targets.json`.
- **Why a session and not an API key:** API keys always resolve to role `org` (`apps/api/src/auth.ts:426`). Admin comes only from the shared `ADMIN_TOKEN` (`auth.ts:334`) or from a session of a `role='admin'` user (`auth.ts:711`, `bearer()` plugin in `auth/index.ts`). A session is the only admin credential that is dedicated, named, expiring and revocable on its own.
- **Why the membership:** a session admin is org-scoped (`loadSbxCached`: only the bare `ADMIN_TOKEN` is a cross-org actor). The migrate route cannot see a giga sandbox unless the operator works in the giga org.
- **Scope:** Dev only. Through `/v1/admin/*` it has Dev-wide operator reach, like any Dev platform admin.
- **Proof:** `GET /v1/admin/hosts` returned 200, and `relocation.exposure_survives_move` ran through `/opt/giga` on Dev as run `20261016T170908-86376f`: PASS, moved to `host_PCEXPTXW50F9BEYY71K2GRKZ62`.
- **Revoke** (Dev CP, `ssh -i ~/.ssh/daytonah_ed25519 ubuntu@151.115.144.133`, then `sudo sh -c '. /etc/platinum.env; psql "$DATABASE_URL"'`):
  ```sql
  BEGIN;
  DELETE FROM bauth_session WHERE user_id = 'user_giga_eval_dev_operator';   -- kills the token; enough on its own
  DELETE FROM bauth_member  WHERE user_id = 'user_giga_eval_dev_operator';
  UPDATE bauth_user SET role = 'user', banned = true, ban_reason = 'giga operator revoked' WHERE id = 'user_giga_eval_dev_operator';
  COMMIT;
  ```
  - Then on the bench CP: `shred -u /etc/giga/dev-admin.key`. The check then skips, saying it needs an operator key.
  - The CP caches a session row positively for a short TTL (`TTL_SESSION_MS`), so revocation lands within that TTL.
- **Renew before 2027-01-14:** run `research_notes/autoeng-loop/dev-operator-mk.sh` as root on the Dev CP. It replaces the session, and its token is piped to `/etc/giga/dev-admin.key`. Then re-apply the active org: the `research_notes/autoeng-loop/dev-operator-member.sh`.

## terminal: keystrokes sent right after the /terminal 101 are dropped when the client is close to the CP (2026-10-16, bench)

- **Check:** `pty.terminal_websocket`. It fails on bench every time and passes on Dev.
- **Repro, bench (`/root/bench-probes.py term0`, `/root/term-tpl-probe.py`):**
  - Open `/v1/sandboxes/:id/terminal` and send `echo PT_$((6*7))_OK\n` immediately after the 101.
  - The shell prompt arrives, but the line is never echoed or run.
  - A second line typed later runs. The same line sent 3 s after the 101 runs.
- **Scope:**
  - **Templates:** happens with both kortix-twin and a fresh `python:3.12-slim` from-image template.
  - **Ruled out:**
    - Bun version: 1.4.3 and the pinned 1.4.2 behave the same.
    - Host-agent build: prod a35360a0 and the train-3 candidate behave the same.
    - CP↔host latency: bench is 0.58 ms against Dev's 1.10 ms, yet Dev passes.
  - **The variable is client latency:**
    - Client on the CP box itself (<1 ms): 0 of 9 delivered.
    - Client 36 ms away (laptop) against the same bench sandbox: 3 of 3.
    - Dev, client 1–2 ms away: 4 of 4.
- **Suspected cause:** the CP terminal `open()` path (`apps/api/src/server.ts`, websocket open, the `pendingWrites` buffer, then `await Bun.connect` TLS to the host vsock proxy, then the request written in the socket's `open` callback). Bytes that arrive while that connection is coming up are lost. One possibility is writes issued before the TLS socket is writable; another is the flush ordering around the `open` callback.
- **Prod exposure:** a client whose first frame reaches the CP within that window loses it. Prod's `open()` does DB lookups at ~14 ms RTT, which widens the window. Agents and SDKs that send a command right after connecting are the realistic victims. Not proven on prod.
- **Fix direction:** queue writes until the host's `101` (`upgradedSeen`) has been seen and the ack stripped, then flush. Test with a same-host client that sends in the same tick as the 101.
- **FIX: PR #1639** (merged `9a1f48d76`).
  - **Root cause:** `await Bun.connect({tls})` resolves before the TLS handshake, and a write in that window returns 0 and is discarded. `server.ts` flushed the queued keystrokes right there.
  - **Second bug, same root cause:** writes ignored short returns, so a paste larger than one socket write lost its tail.
  - **What changed:** `terminalUpstream.ts` holds bytes until the host's 101 and the agent ack have been seen, keeps short-write tails for `drain`, and bounds both queues (close 1013).
  - **Integration test:** `terminalEarlyKeys.int.test.ts` fails 2/4 on main and passes 4/4 with the fix.
  - **Dev, client on the CP box itself, before:** immediate lines 0/5, the same lines after a 3 s delay 2/2.
  - **Dev, after (Dev on `b93919ba7`, which contains #1639):**
    - `pty.terminal_websocket` from the Dev CP box itself, client at 127.0.0.1:3000 (the zero-latency case): **5/5 PASS**, first output 13–21 ms (2026-10-16 ~21:10 UTC).
    - From the bench CP (36 ms away): PASS, run `20261016T210337-4571a0`.
  - **Bench:** the bench CP still runs /opt/platinum from main 2026-10-15, so the bench check stays red until that is redeployed. Prod gets it with the next promotion; prod's `e4ebc8cd8` predates the merge.

## secrets: egress injection over TLS fails for /exec'd clients on images without /usr/lib/ssl/cert.pem (2026-10-16, bench kortix-twin)

- **Check:** `secrets.binding_injects_on_egress`. It fails on bench and passes on Dev.
- **Repro (`/root/bench-probes.py redact`, `/root/egress-ca-probe.py`):** bind a secret for httpbin.org, wait for `armed`, then run `python3 giga_echo.py https://httpbin.org/headers` via `/exec`. The result is `CERTIFICATE_VERIFY_FAILED: self signed certificate in certificate chain`, in block mode and in redact mode.
- **Why:**
  - **Same on both images:** `/etc/pt-egress-ca.crt` is installed, and `/etc/pt-env` carries `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `NODE_EXTRA_CA_CERTS` and `CURL_CA_BUNDLE`.
  - **`/exec` drops the trust vars:** the `/exec` environment carries none of the four variables (`env | grep` is empty).
  - **What differs is Python's default verify path:**
    - kortix-twin: `cafile=None`, capath `/usr/lib/ssl/certs` only.
    - Dev's pt-base: `cafile=/usr/lib/ssl/cert.pem`.

    The host's CA reaches the system bundle file (`# platinum-egress-ca`), not the hashed capath. So `/exec`'d OpenSSL clients on such images never trust the proxy.
- **Impact:** kortix-twin mirrors the Kortix prod template. Secret injection over TLS from `/exec`'d Python (and other OpenSSL-default clients) likely fails there. Not proven on prod.
- **Fix direction:**
  - `/exec` and processes should carry the four trust variables that `/etc/pt-env` already holds; or
  - the host should also install the CA into the hashed capath (`c_rehash` / `update-ca-certificates`).
- **FIX: PR #1640** (merged `b93919ba7`).
  - **Host:** the runtime install now stages the CA for `update-ca-certificates`, makes the `<hash>.N` link, writes the stable `/etc/pt-egress-ca-bundle.crt`, and points the variables at it. Removal drops the links.
  - **Agent:** every child gets the current host trust variables from `/etc/pt-env`.
  - **Docker proof:** python:3.12-slim with `cert.pem` removed fails with main's script and passes with the new one. Debian slim and Alpine pass with both.
  - **Dev, capath-only template `tpl_01M532KG6JNEF6RB61N4VXHXC5`, before:** FAIL.
  - **Prod (read-only):** 2 orgs, 41 sandboxes ever bound, 9 of them bound after start, 0 new bindings in 30 days.
  - **Dev default template after the fix (regression check):** `secrets.binding_injects_on_egress` **PASS** (bind 1.3 s, arm 15.5 s, unbind 0.6 s), run `20261016T210337-4571a0`, Dev on `b93919ba7`.
  - **Prod recount, 2026-10-16 ~21:15 UTC** (`sandbox_secret_bindings` joined to `sandboxes`, BEGIN READ ONLY):
    - 186 bindings ever (42 not revoked), 3 orgs, 114 sandboxes;
    - all created 2026-08-02 → 08-19; 0 in the last 30 days;
    - 7 bindings in 2 orgs were made ≥60 s after their sandbox's create, i.e. the runtime-install path that hit the bug;
    - **0 running sandboxes hold an active binding today.**
  - **Impact now:** none live. The bug was historic only. Prod gets the fix with the next promotion (prod `e4ebc8cd8` predates `b93919ba7`).

## check strictness: auth.identity_and_org_reads rejects an unlimited org's quota (2026-10-16, bench)

- **Detail:** `quota.sandboxes is not {used, cap} ints: {"used": 1, "cap": null}`.
- **Why the API is right:** `apps/api/src/api/auth.ts` (org quota) documents that cap is derived from the aggregate pool, and is `null` (unlimited) for enterprise-pool orgs. The bench org is enterprise, so the API is behaving as documented and the check is too strict.
- **Fix:** accept `cap: null` when the org's pool is unlimited. Not changed here, because this pass was bench-env-only.
- **FIX: feat/giga-eval `5bef0fc4f`.** `quota.sandboxes.cap: null` is accepted only when the pool is unlimited on every dimension, and the check now asserts that consistency. PASS on bench.

## load: after a stop storm, a resumed guest's clock was 2.82 s off (2026-10-16, dev, 1 of 3)

- **Check:** `load.stop_storm`, Dev smoke run `20261016T190717-ed235d`.
- **What happened:** 3 boxes, each 1c/2 GB holding 512 MB of dirty RAM, stopped at once; each stop took about 13.3 s. After they were started again, one box (`sbx_01M531SFX3GVK2MDAG501ATT05`) had its RAM and its process intact, but its guest clock was 2.82 s off. The state check allows 2.5 s. The 4-box local `load.resume_storm` smoke on Dev had no skew.
- **Status:** one sample, on Dev, with main's native clock_set (#1609). Watch for it in the twin storm runs (`storm-plan`, `/var/lib/giga/load-storms.jsonl`). If it repeats there, it's a resume clock-sync regression under concurrent resumes.

## limits: the per-sandbox exec guard and the per-org spawn bucket never answer — the org write limit always refuses first (2026-10-16, dev; L19 load.rate_limits)

- **Check:** `load.rate_limits` (`verify/giga/checks_load_cp.py`), run `20261016T190736-2db0a1` on Dev.
- **Measured:** `POST /exec` at 70/s on one box from one org.
  - All 564 refusals were `429 too many write requests for this org (20/s sustained)`.
  - The per-sandbox exec guard never refused once. That guard is `execFlood`, 50/s burst 100, `sandboxes.ts:2379`.
  - Admitted ran at 20.0/s.
- **Why:** the per-org mutation ceiling (`PT_ORG_MUT_RATE` 20/s, burst 60, `server.ts` `/v1/*` middleware) runs before routing. It covers every POST, so it is always the first limiter to trip:
  - **Exec guard:** 50/s per box can't be reached through an API key while the org allows 20/s in total.
  - **Spawn bucket:** `limits.spawn_org_rate_per_s` 20/s with burst 100 is behind the write limit's 20/s with burst 60 for every create. Bench raises the spawn bucket to 1000 anyway.
- **Impact:**
  - These limiters are dead code for org-role keys under default config. Tuning them during an incident changes nothing.
  - The docs suggest a box can take 50 execs/s, but one org can only send 20 writes/s in total, across all its boxes and including stdin writes. That is the ceiling a stdin-heavy agent hits on prod: one workspace took 937 sheds in 7 days.
- **Options:**
  - Exempt guest-RPC reads and writes that are already per-sandbox-guarded (exec, stdin) from the org write budget.
  - Or raise the org write rate for the exec lane.
  - At minimum, document that the effective per-org exec rate is 20/s.
- **Prod size (CP journal, 7 days to 2026-10-17, read-only):** the earlier "937" was an undercount.
  - **Refusals:** 171,989 429s; **170,860 (99.3%) were `POST /v1/sandboxes/:id/processes/:handle/stdin`**, almost all from one workspace.
  - **That workspace:** 1.40 M stdin writes across 1,077 sandboxes, 12.2% refused.
  - **Rates:** the org's total stdin was ≥20/s for 40,608 s and peaked at 79/s. The busiest single sandbox peaked at 54/s, inside the exec guard's 100 burst.
  - **Other refusals:** exec 279, process start 277, delete 165, create 127.
- **FIX: PR #1657** (`fix/process-io-not-org-mutation`). `stdin`/`resize`/`signal` now draw from their own per-org budget, `PT_ORG_PROC_IO_RATE`/`_BURST` 200/400: 2.5× the 79/s peak and 10× the mutation rate.
  - **Per-sandbox guard:** made configurable (`PT_SBX_RPC_RATE`/`_BURST`, still 50/100), and now the one that answers a one-box flood.
  - **Refusals:** every 429 now carries `code` and `bucket` (`org_mutation`, `org_proc_io` or `sandbox_rpc`).
  - **Unchanged:** mutations (exec, process start, create and the rest) keep the 20/s budget.
  - **L19 tightened** (`86903ccae`) to assert the new contract. Before the deploy it FAILS on Dev, run `20261017T140825-2e3d35`:
    - stdin at 40/s on one box was shed 209 of 462 times by `org_mutation`, and mutations beside it 25 times;
    - a one-box stdin flood was refused 1,238 times by `org_mutation`, admitting 20/s.
  - **After the Dev deploy** (Dev on `d338ee177`), run `20261017T142641-2aa71c` **PASSES**:
    - stdin at 40/s: 0 of 462 shed, and 0 mutations shed beside it;
    - a one-box flood at 150/s was refused only by `sandbox_rpc` (898 times), admitting 50.2/s against the documented 50;
    - mutations are unchanged: burst ~61 (documented 60), sustained 20.08/s, 0 sheds at 0.8×, and the 429 contract is intact.
  - **Still open:** the spawn bucket stays shadowed for creates.

## storage: a deleted sandbox keeps its S3 snapshot objects (2026-10-16, bench; found by the L18 reclaim probe)

- **Probe:** `checks_load_time.s3_objects()`, a read-only LIST of `<PT_S3_PREFIX>/vms/<sid>/` with the CP's own credentials.
- **Evidence (bench, 19:10 UTC):** 6 sandboxes deleted 30 min to 6 h earlier that had published stop snapshots (`snap_refs_uploaded_at` set) still own 5, 8, 8, 8, 16 and 16 objects. A box that never stopped owns 0.
  - The objects are per-generation `memory.manifest`, `rootfs.manifest` and `sidecar.tar` under `cas/vms/<sid>/generations/…`.
  - cas-gc only deletes chunks no live manifest references. These manifests are never deleted, so the chunks they reference look live too.
- **Effect:** every stopped-then-deleted box leaks its manifests plus every chunk only those manifests reference. This matches the prod S3 growth note (267 TB, "reaper unwired").
- **Guard:** `load.lifecycle_churn` FAILS its reclaim guardrail while this stands, with the counts in `metrics.reclaim`.
- **Fix direction (not done here):** on delete, or in a reaper after a retention window, remove `vms/<sid>/` once no other row (fork, clone or template) references its generations. Then cas-gc reclaims the chunks.

## observation (no check fails): bench host-agent RSS is 989 MB with 2 VMs (2026-10-16 19:10 UTC)

- `host_probe` read `platinum-host-agent` at VmRSS 989 MB, 93 threads, 15 FDs on the twin.
- `load.soak` now samples it every minute and fails on growth that the live boxes don't explain. Whether ~1 GB is a steady state or a leak comes out of the first soak.

## perf (Dev, 2026-10-16): a guest-contract rebuild makes the default template cold for ~1 h

- **Seen:** giga `create_hot` TTFC on Dev was 700–800 ms at 14:50–16:34, then 1,268–1,346 ms in the 17:20 and 18:30 devwatch runs (+70–83%).
- **Source (Dev DB `host_commands`, giga creates, host time per template per hour):**
  - the `-g1` default build (`tpl_01M52ZCQW1BZ8T8BPVPHW8QNWT`, ready 18:26) ran at host p50 **1,313 ms in 18h** and **747 ms in 19h**;
  - it recovers once its chunks are hot on both hosts;
  - pickup stayed 7 ms all day, so this is not the CP.
- **Meaning:** #1633 makes sure nobody *waits for a build* after a guest-contract bump. Everyone still pays the cold-chunk path on each host until the new build is warm.
- **Before the prod rollout** (`flags.inline_guest_contract`):
  - pre-warm the new build on every host (the idle-template warmer) before the default flips to it;
  - or flip per host only when its cache holds the new build.
- **Measure on prod:** `prod_tail.py` create p50/p90 for 2 h after the flag.

## harness: a sweep run outside the target's lock deleted a running proof's boxes (2026-10-16, lane)

- **Seen:** lane proof run `20261016T211505-8ddbca`. `archive.deep.contract_and_errors` and `files.deep.native_crud_contract` waited on boxes that were deleted 1 s after they were created; every later call got 404.
- **Cause:** found by the lane agent (load-lane.md). A `giga.py sweep --target lane --older-min 0` ran outside `lane-run` while the proof ran. A sweep deletes every giga-tagged box on the target, whatever run made it.
- **Rule:** never sweep a target without holding its lock. The load plans sweep inside `lane-run` / `twin-run`.
- **Also seen in that run:** `lifecycle.stop_start_wait_params` reported "the VM kept running through the stop". It is not reproduced: 4/4 pass alone, and the guest clock after a real stop/start on the lane is ±30 ms. The host's own record shows the stop (436 ms) and the start (238 ms). Watch it in the scheduled runs.

## continuity (Dev, 2026-10-16 21:15 UTC): two independent process streams stalled 1.6 s together at no load

- **Check:** `continuity.matrix`, cells W5×C0 and W7×C0 (CONTINUITY.md). Run `20261016T211524-9997f0`, rep 1 of C0, slice 21:15:32–21:16:02 UTC.
- **Seen:** the PTY echo stream (W5) and a 20 lines/s log stream (W7) both went 1.6 s without a byte, against a 1 s budget, in the same slice. Different boxes, same org, no aggressor running. No stream error events. The other 2 C0 reps and all 9 loaded reps stayed under 0.5 s.
- **What else ran:**
  - that slice starts with W1's create (flow.agent_quick_session) on Dev;
  - devwatch's full Dev run (203 checks, 4 at a time, 21:10–) ran for the whole matrix, so "no load" was not idle.
  - The stall may be devwatch's own load (burst/storm checks), not a single create.
- **Hypothesis (unproven):** a create on the same host holds the host-agent's VM lock (`vmsMu`, see memory "Agent HTTP/2 wedge": 17 s heartbeat builds) and stalls other boxes' `procLogs` reads.
- **Next:** the matrix now records `max_gap_at`. Line it up with the host-agent journal's create timings on the next occurrence. A direct repro: one W7 stream plus a create on the same host, repeated.

## continuity (Dev, 2026-10-16): a box's 2nd and 3rd stop take 7–9× its first

- **Check:** `continuity.matrix` W8 (long-lived agent: 128 MB of RAM state plus a ticking process, through 3 stop/resume cycles), at C0 with no load.
- **Seen:** median stop_1 610 ms, stop_2 4,346 ms, stop_3 5,439 ms. Under load the same steps reach 11.9–13.0 s.
- **Hypothesis:** the next stop waits for the previous stop snapshot's upload or publication still in flight. See the stop-snap TTL (#1602) and the stop-snap upload pipeline.
- **Why it matters:** agents stop and resume the same box all day (autostop/wake). Each cycle after the first is 4–5 s slower to stop, and with cold starts close behind, that is user-visible.
- **Root cause (2026-10-17, Dev host journal, sbx_01M556C5KMESZVDQ9EM7GN7GEF):**
  1. **Superseded-upload unwind wait** (all lanes). `upload lock acquired after 3.047s` / `2.379s` on stops 2 and 3: the stop waits for the cancelled previous upload to return (`pause.go` `acquireSnapUploadLockForStop`), and `cas.ChunkAndUpload` drained every queued cache primer first. One unbounded goroutine per dedup-hit chunk, and the producer loop never checked ctx. Unit model: 951 ms → 24 ms.
  2. **Dense memory image after the first resume** (Dev only). pause+save 2,585 → 5,790 / 6,357 ms; the image went from 684 MiB sparse to 2,048 MiB in one extent. Dev's CH lacks hole-aware prefault patch 0004 (`no SEEK_HOLE` absent from both Dev hosts' binary); all 5 prod hosts have it. Installing a patched CH on Dev waits on #1605: `deploy-ch.sh` requires the 0005 marker.
- **Prod (read-only, 24 h, 5 EU hosts):** 98 of 3,612 stops (2.7%) superseded an in-flight upload; wait p50 0.09–0.38 s, max 1.8–6.6 s. Separately, big boxes' stop time follows how much RAM the guest has filled: a 12 GiB Kortix box with a 12,165 MiB image paused+saved in 9–18.6 s, and after a cold boot (2,360 MiB image) in 1.7 s. Lever: free page reporting / dropping guest page cache before the dump (not done).
- **FIX:** PR #1662 (cas: prompt cancel, bounded primers). Check `lifecycle.repeated_stop_latency` (Dev pre-fix FAIL: 494 → 3,903 → 5,598 ms). Twin rating `gh-fix-stop-supersede-prompt-cancel-51b324e` queued at priority 0.

## harness (2026-10-16): "the VM kept running through the stop" on twin/lane was a witness race, not a platform bug

- **Seen:** `lifecycle.stop_start_wait_params` failed with a freeze gap of 0.157 s on the twin (run 20261016T190500-afec2a, `sbx_01M5327QFCXTVNXHHBEJHK7A9Q`) and 0.139 s on the lane (run 20261016T211505-8ddbca, `sbx_01M539ANDCG6NX87X91P26F095`). Prod passed (3.83 / 4.24 s) and so did Dev.
- **The stops were real:** both host journals show `paused+saved in ~400ms` and then `resumed from stop-snap`.
- **Cause:**
  - The old `gutil.verify_froze` measured the largest gap between guest wall-clock stamps. A client next to the API (bench CP → 127.0.0.1 / the lane CP) read the tick file ~80 ms after the resume, before the guest ticker had written any post-resume stamp (its `sleep 0.1` was frozen mid-way). The file held only pre-stop stamps, so the max gap was one tick (~0.14 s).
  - Dev and prod clients go over the internet (~100 ms per call), so a stamp always landed first.
- **Fix:** `feat/giga-eval` 2fbb713df, deployed to /opt/giga.
  - The witness now **counts** stamps against host time: a running guest writes one every ~0.105 s, a frozen one writes none. It also waits for 2 fresh stamps before reading, and it reports separately a frozen guest whose clock was not stepped forward afterwards (a real bug class).
  - `startkind.resume.*` cycles now require both a counted freeze (≥ 0.5 × the hold) and the host's `[resume-timing]` line. Before this, a stop that never stopped passed start-kind as a fast resume (RAM, process and clock all survive it).
  - **Proof:**
    - Dev passes: frozen 4.67 s, 4.00 s; resume_fresh min 2.41 s.
    - Through the `stop_lie` mutation proxy, both `lifecycle.stop_start_wait_params` and `startkind.resume.local_fresh` FAIL ("33 stamps … only -0.03 s unaccounted"), as they should.
    - Twin and lane reruns are queued under twin-run / lane-run (`/var/lib/giga/freeze-twin.log`, `stopwait-lane.log`).
- **Past numbers:** none invalidated.
  - Suite and rating resume units are the host's `resumed from stop-snap in N ms` lines, matched per verified start (`suite.py` resume_scenario marks the run invalid otherwise).
  - Every past twin start-kind resume row carries host `resume_total` with mode `memory_snapshot`.
- **Minor platform note:**
  - The pre-#1609 clock-sync script runs `sh -lc`. On kortix-twin (conda), the login profile prints `/opt/conda/bin/xz`, so `parseClockSync` logs `result=FAILED` although the set landed (`after == host_now`).
  - It also puts ~225 ms of login-shell time on the resume path: the twin's 481 ms resume vs the lane's 214 ms with native clock_set.
  - main's native `clock_set` (#1609) removes both for guests with the cap. The script fallback still uses `sh -lc` and would still mis-log on such images.

## perf (load lane, prod code e4ebc8cd8, 2026-10-16): the remote resume tail collapses under prod's own mix

- **Check:** `load.prod_mix_open` (L3), run `20261016T212708-795f40` on the 2-host load lane: 11 orgs, 88% of starts remote (evicted after publication), open loop.
- **Numbers:**
  - remote resume p99 is 465 ms solo, **2,993 ms at 1×** prod's average rate, 1,031 ms at 2×, and **8,785 ms at 4×**;
  - p50 barely moves (418 → 454 → 476 → 633 ms): the damage is all in the tail;
  - start 503 sheds: 16/108 at 1×, 0 at 2×, 81/366 at 4×.
- **Why it matters:** remote resume carries 86% of prod's user wait (exam weight .863). A tail that grows 6× at prod's average rate, on hosts doing nothing else, means prod users see multi-second resumes whenever starts cluster.
- **Where the time goes:** host journals, `[resume-timing]`, 21:28–21:59 UTC, both lane hosts.
  - `stop_snapshot_resume` (restore + boot) stays flat at p50 207 / p99 442–549 / max 633 ms.
  - `stop_snapshot_fetch` (`cas_tiered`) is p50 136–139 ms, but p99 is 1,448 / 8,295 ms and max 8,479 / 8,577 ms.
  - Every slow fetch spends it in **`memory_materialize`**: 8,202–8,409 ms, while `rootfs_materialize` takes 216–513 ms.
  - The slow ones cluster at **8.2–8.6 s**: a fixed stall, which smells like a per-request timeout of about 8 s on a memory-chunk GET followed by a retry, not bandwidth.
- **Next:**
  - find the timeout or hedge on the CAS memory-chunk GET path (host-agent cas_tiered materialize) and hedge the slow GET instead of waiting it out;
  - L26 `load.s3_saturation` (queued in giga-more-plan) tests the same path with uploads at the same time.

## chaos (load lane, prod code e4ebc8cd8, 2026-10-16): after a 30 s host↔CP cut, boxes /start said "running" answer 409 `sandbox_not_running` (state `starting`)

- **Check:** `load.chaos` fault (f) `cp_link_drop`, run `20261016T215939-421d55`, rows in `/var/lib/giga/load/20261016T215939-421d55/chaos-f.jsonl` on the bench CP.
- **Seen:**
  - 3 starts returned 200, then their first exec got 409 (each took 30 s);
  - 30–33 s after the cut ended, exec/expose on 3 boxes got `409 {"code":"sandbox_not_running","state":"starting"}`, 13 times;
  - the 20 exec 504s during the cut are retryable and expected.
- **Why it matters:** `sandbox_not_running` is a 409 that SDKs treat as final. During and just after a CP↔host blip, users are told a box they just started is not running.
- **To find:** the CP's state transitions for those boxes around 22:32:30–22:33:20 UTC on the lane: `host_commands` and `sandboxes.state`, plus the host agent's re-sync after it reconnects.
- **Not a platform bug in the same run:** a remote resume that came back cold (RAM lost). The load harness evicted the local stop snapshot when the S3 upload finished, but the snap-refs POST to the CP failed under the cut. Prod's evictor waits for the CP (`snap_refs_uploaded_at >= stopped_at`). The harness now applies the same rule (`loadmix.refs_acked`, commit 78f44d4fd).
- **Gap the run exposed:** with no local stop-meta and no CP refs, the host "recovered as a disk-only stop (cold boot)" and `/start` answered 200. The resume response doesn't say the RAM is gone (`resumedFrom: "legacy"` is only in host_commands.result). A client can't tell.
- **Root cause, 409 after the cut (2026-10-17):** not a state regression. `/start` and `/resume` (`apps/api/src/api/sandboxes.ts`, the main start and resume paths' final `c.json({id, state: finalState})`) answered **200** whatever state the `wait_for_state=running` wait ended on. The 30 s wait expired during the cut with the row still `starting`, and the client got 200 `{state: starting}`. The join path (`joinOrRefuseStart`) already answered 202. `/stop` and `/pause` had the same shape.
- **FIX: PR #1648 (control plane):** an expired wait on a box still on its way answers 202 + `Retry-After: 5` + `wait_timed_out: true` on `/start`, `/resume`, `/stop` and `/pause`. The same PR adds the restore signal below.
- **Root cause, silent cold boot:** `loadAndResumeLocked` (`hosts/host-agent/cmd/host-agent/pause.go`) decides `disk_only` vs `memory_snapshot` (resume timing mode), but the `sandbox.start` result (`snapshotStartCompletionResult`, `main.go`) carried only the capture identity. **Prod prevalence (host journals, 7 days, five EU hosts):** 233 of 90,874 stop-snapshot resumes (0.26%) were `disk_only`. 220 of them followed "wedged guest — stopping disk-only"; 5 "final commit never landed", 5 "cold-booting on head", 4 "cold-booting on the current mounts".
- **FIX: PR #1649 (host agent):** the start result carries `restore` (memory | disk_only | running) and `ramRestored`. Twin rating `gh-fix-host-start-restore-result-e0f327a` queued; unmerged until WIN/NEUTRAL.
- **FIX: PR #1648 (control plane):** stores `metadata.last_start`, emits a `start_ram_not_restored` event, and the `/start`, `/resume`, Daytona start and E2B connect/resume answers carry `restore` + `ram_restored`.
- **Checks** (`verify/giga/checks_restore.py`): `lifecycle.expired_wait_is_202` FAILs on Dev pre-fix (reproduces it in 1.5 s with `wait_timeout_ms=1`); `lifecycle.start_reports_restore` (light); `lifecycle.cold_start_reports_ram_lost` (destructive: marks one test box's stop-meta `disk_only` on its host).

## infra: every VM host reserves 8 GiB of 2 MB hugepages that no VM uses (2026-10-17, prod read-only + twin)

- **Seen:** prod `.121` and `.125` (and the twin) report `HugePages_Total 4096`, `HugePages_Free 4096`, `Hugetlb 8388608 kB`: 8 GiB reserved, 0 used.
- **Cause:** `infra/01-bootstrap.sh:130` writes `vm.nr_hugepages = 4096` with the comment "Hugepages back microVM guest RAM". But the host-agent starts Cloud Hypervisor with `--memory size=…,thp=on,shared=on` (transparent huge pages on a shared memfd), not `hugepages=on`, so hugetlbfs is never touched.
- **Cost:**
  - **Fleet:** ~48 GiB of RAM across 6 hosts that no tenant can use.
  - **Twin (64 GB):** 13% of its RAM. The measured RAM guard (`mem_used_pct = 1 - MemAvailable/MemTotal`) counts the reservation as used, so the twin hits it ~13 points early. `pt-vms.slice` MemoryMax=90% also leaves less real headroom than intended, because the reservation sits outside the slice too (L14 phase B: host MemAvailable 2.0 GB while the slice was still at 52 GB of its 57 GB max).
- **Fix options:** drop the reservation (`vm.nr_hugepages = 0`) on VM hosts, or actually back guests with hugetlbfs (`hugepages=on`) and size the pool to the workload. Either is a host roll; measure on a canary.

## load L14: when tenants use RAM the platform overcommitted, every box on the host freezes (2026-10-17, twin)

- **Check:** `load.memory_pressure` phase B. The twin runs prod's `overcommit.ram_alloc_ratio=1.3` and prod's `pt-vms.slice` (MemoryHigh=80%, MemoryMax=90%, installed 2026-10-16, see bench-env.md).
- **Repro:** 8 × 4c/8 GB boxes are admitted while idle (64 GB allocated on a 63.6 GB host). Each then touches 90% of its RAM.
  - pt-vms.slice reaches MemoryHigh, logging 204k `high` events in ~2 min, with no OOM kill and no `max` event.
  - Every box's exec then times out (504) or answers 409.
  - Host MemAvailable falls to 2.0 GB with the slice at 52 GB, below its 57 GB MemoryMax, because of the 8 GiB hugepage reservation above.
  - The scenario's brake then SIGKILLed the VMMs, and the API reported them `failed-start`, honestly.
- **Why it matters:** overcommit 1.3 is safe only while tenants don't use what they were sold. When they do, the response is not "one box OOM-killed": every box on the host stalls under MemoryHigh reclaim. With no swap, nothing can be reclaimed from guest memory, so the stall lasts until something dies.
- **Phase A, the placement guard:** admitting one box at a time with its RAM touched, the CP admitted box 7 at 86% host used (CP saw 85.9%), which is correct below the 90% line. The re-run measures the boundary itself (an ask at ≥90% must be refused).

## load L15: a files PUT on a full guest disk answers 500 `internal` (2026-10-17, twin)

- **Check:** `load.disk_pressure` phase A.
- **Repro:** fill the guest's root disk to ENOSPC with `dd`, then `PUT /v1/sandboxes/:id/files?path=/root/x` (64 KiB). The answer is `500 {"error":"write /root/after-full.txt: no space left on device","code":"internal"}`.
- **Want:** a 4xx (e.g. 507 Insufficient Storage) with a machine code (`no_space`), so SDKs can tell the user's full disk from a platform fault.
- **Everything else in that phase behaved:**
  - exec still answers on the full disk (13 ms);
  - `dd` gets ENOSPC cleanly (10 GB at 403 MB/s);
  - files written before survive removal and a stop/start (sha-checked).
- **FIX: PR #1660 (merged `49a2fc640`).** Guest ENOSPC/EDQUOT naming the written path → `507 disk_full` with how to grow the disk (`POST /resize {disk_gb}`). The same words from the host or transport stay 500. PUT and mkdir; docs/filesystem.md.

## prod: a host-agent restart orphans the command it just claimed; create's expired wait answers 201 (2026-10-17, prod .122 canary roll)

- **Caught by:** the giga prod pulse, `startkind.resume.local_fresh` at 00:17. Its create answered 201 after 30 s with state `provisioning`, and the first exec got 409.
- **Box:** `sbx_01M53KGWEXY0ZAA81MH991H1SE`. The command `cmd_01M53KGWEXA6ZXY5XAQGNWTNX2` stayed `in_progress` for 40 min, its visibility timeout.
- **.122 journal:**

  | time | event |
  |---|---|
  | 00:17:23.98 | SIGTERM |
  | .011205 | "shutdown: no command in flight" |
  | .011973 | the old agent logs the create it claimed in its last poll |
  | .278 | the process exits |

- **Root causes:**
  1. The long poll ignored the shutdown context (`main.go` pollLoop, `postJSONClient` without ctx).
  2. `trackCommandStart` ran inside the spawned goroutine, so `drainInFlightCommands` could count 0 before that goroutine was scheduled.
  3. Nothing released a dead agent's acked claims before their visibility timeout. `command_recover.go` only knows long ops with markers.
  4. `POST /v1/sandboxes` (wait) answered 201 for an expired wait. #1648 had fixed /start, /resume, /stop and /pause only.
- **Prod prevalence (read-only, 30 days, 5 EU hosts):**
  - 176 agent restarts, and exactly 1 timed-out orphan near a restart (this create).
  - Claims re-queued with attempts left leave no trace, so 1 is a lower bound.
  - The reaper timed out 141 other commands with the agent ALIVE (118 sandbox.start, 12 stop, 6 archive at 54 min each). That is the wedged-VMM hang class, not this bug.
- **FIX: PR #1650** (CP, merge when green):
  - `POST /internal/hosts/:id/commands/release-claims`: acked claims older than the call are re-queued or failed now.
  - A create whose wait expired answers 202 + `wait_timed_out` (cold create, replay, root-volume start).
  - The E2B create answers a 503 `sandbox_not_ready` and destroys the box.
- **FIX: PR #1651** (host-agent): the poll runs on the shutdown context, `dispatchHostCommand` counts before spawning, and a new agent calls release-claims before its first poll. Twin rating `gh-fix-agent-restart-releases-claims-e7a6b44` is queued at priority 0.
- **Guard:**
  - L22 `load.host_upgrade_roll` now bounds orphans by `t_restored`, not `t_inject`; the old bound missed the post-SIGTERM claim. Every create during the roll must complete or shed.
  - loadmix and `core.create` follow a 202 like a client, and flag a 2xx that is not running.
- **Lane A/B queued:** `giga-restartfix-proof` (prod build vs #1650+#1651, then L22). Log: `/var/lib/giga/restartfix-proof.log` on the bench CP.

## SEVERITY-2 (latent, prod): the placement guard admits new RAM into a host whose VM slice is already throttling every tenant (2026-10-17)

The memory-guard verdict asked for after L14 run `20261017T002319-aaedc9`. Read-only replay from prod's own numbers.

- **Prod config:**
  - `overcommit.ram_alloc_ratio = 1.3`;
  - `host_ram_refuse_pct` = 90 (default);
  - `pt-vms.slice` MemoryHigh 80% = **309 GB** and MemoryMax 90% = **347.7 GB** on 386.3 GB hosts;
  - 8 GiB hugetlb reserved and unused (see the hugepages finding).
- **Guard code:**
  - `scheduler.ts` `hostHealthGate()` refuses NEW placement when `metadata.mem_used_pct ≥ 90`;
  - host-agent `memUsedPctFrom` computes it as `(MemTotal − MemAvailable)/MemTotal`;
  - guest RAM is Shmem (memfd), so it counts as used;
  - `reserveCapacity` (resident starts) uses the same line.
- **Ordering of the lines on a prod host:**
  - The VM slice reaches MemoryHigh when its non-reclaimable memory (guest Shmem + anon) is ~309 GB. Its page cache, 105–176 GB on prod today, is reclaimed first. At that point the host is at ~309 + 8 (hugetlb) + ~6 (system anon) + ~6 (kernel) ≈ 329 GB = **~85% used**.
  - The placement guard refuses only at **90% used** ≈ 347.7 GB, i.e. guest memory ≈ 327 GB.
  - So in the band 85–90% host used, the CP keeps admitting boxes while every tenant on that host is in MemoryHigh reclaim. With no swap and guest RAM non-reclaimable, that is a stall, not a slowdown: L14 phase B on the twin turned every exec into 504/409.
  - At MemoryMax (347.7 GB), cgroup OOM kills a VM, a whole sandbox. Host OOM itself is not reachable on prod: ~18 GB of headroom remains outside the slice. The twin's 64 GB geometry is the exception: it had none, and that is why the scenario's brake fired at 2.0 GB.
- **Is it reachable with today's tenants?** Guest Shmem ÷ allocated RAM, per host: .121 0.51, .122 **0.68**, .124 0.54, .125 0.51, .126 0.42.
  - With .122's mix, the slice reaches MemoryHigh at ~454 GB allocated (309 / 0.68). The measured guard fires at ~482 GB. The accounting line is 502 GB (1.3 × 386.3), and the CPU line at its 2.0 GB/vCPU is ~489 GB.
  - So a .122-like host is admitted 28 GB (~14 boxes of 2 GB) into the throttle band before anything refuses.
  - Today .122 has 173 GB allocated (35% of the line) and the fleet is at 0.33–0.63 of raw RAM, so this is latent, not live.
- **Fix:** PR (below). The host-agent reports the VM slice's non-reclaimable memory as a % of its MemoryHigh (`vmSliceMemPct`). `hostHealthGate()` refuses new placement at `overcommit.vm_slice_refuse_pct` (default 95), failing open for agents that don't report it. The guard then fires before MemoryHigh, whatever the host size, hugepage reservation or system overhead.
- **FIX: PR #1654** (`fix/placement-guard-vm-slice`). The host-agent reports `vmSliceMemPct` (slice anon+shmem ÷ memory.high). `hostHealthGate()` refuses new placement at `overcommit.vm_slice_refuse_pct` (95), failing open; resident starts are untouched. No effect today: prod slices read 17–40%.

## load (lane): a resume storm reproduces prod's /start 503 — 14 of 36 refused "host saturated" for more than 22 s (2026-10-17)

- **Check:** `load.resume_storm` (local variant), target `lane` (2 hosts × 8 CPUs, prod code `git:e4ebc8cd8386`), run `20261017T124145-3d5e95`.
- **What happened:** 36 stopped 1c/1 GB boxes, each holding 256 MB of dirty RAM and a live process, were all sent `/start` within 5 s.
  - **Started (22):** p50 900 ms, p99 1,259 ms, against 294 ms solo; 0 state losses; all `memory_snapshot`.
  - **Refused (14):** `503 {"error":"host saturated — cannot start sandbox right now","code":"capacity","state":"stopped","retry_after":10}`. They were still refused after the client's 5 retries over about 22 s, and stayed stopped.
- **Host:** CPU peaked at 97.7% (mean 88.9%) during the storm. Disk busy peaked at 65–72%. NIC transmit hit 256 MB/s per host from stop-snapshot uploads.
- **Mechanism:** the start path (`sandboxes.ts:6498`/`:6621` on prod) refuses when the host's `cpu_used_pct` passes `hostCpuRefusePct()` (`scheduler.ts:243`, `cpu_saturated`). Resuming boxes drive host CPU up for a few seconds, so the later starts in a wave are refused rather than queued. The refusal is already a fast, retryable 503 with a code.
- **Relation to prod:** this is the same 503 that prod's start path answers 15.6–25.6% of the time (see the #1596 measurements), and the same mechanism behind ~3,400 SDK give-ups a day. The lane now reproduces it on demand.
- **Next:**
  1. The rerun retries sheds the way an SDK does, honouring Retry-After for up to 120 s. It measures whether every box eventually gets in, and the time-to-running including sheds.
  2. Then try the fixes on the lane: queue starts behind a short CPU-recovery wait instead of refusing; smooth the CPU signal; place resumes on the less-busy host.
- **Root cause:** the second resident reservation in `/start` calls `reserveCapacity()`, and its `AND COALESCE((metadata->>'cpu_used_pct')::float, 100) < ${hostCpuRefusePct()}` clause (`apps/api/src/scheduler.ts`, in `reserveCapacity`; default 85) reads the last 5 s heartbeat sample, which is instantaneous. Freshly stopped boxes have no generation-bound S3 stop-snap yet, so #1604's relocation is not eligible and the start falls through to that clause and its instant 503.
- **Prod, read-only:** `/start` 503s went from 16.6% (07:00–19:12, before CP `e4ebc8cd8`; .121 29.6%) to 0.1% (19:14 → 2026-10-17 12:40). Those were the **allocation** ceiling (.121 at 239/240 vCPU), which the CP deploy cleared. The relocation log line appeared 0 times in both windows. Canary .122 and the control hosts are within 0–0.3% of each other after the deploy. The measured-CPU gate this lane run hits has not fired on prod since then; it is a burst risk (morning rush, mass resume after a host restart).
- **FIX: PR #1656** (`fix/start-admission-queue`): with `placement.start_admission_queue` on (default off), a resident start waits for a per-host start slot instead of refusing:
  - 8 slots, or 2 while measured CPU is over the line;
  - per-org fair;
  - bounded wait (30 s, or the call's `wait_timeout_ms`) and depth (64).

  Allocation limits still apply. Past the bound it relocates if eligible, else answers 503 + `Retry-After: 5` with `reason: start_queue_timeout | start_queue_full`. Merged as `b57aacb8b`, default off.
- **Lane A/B** (2026-10-17 19:01–19:27 UTC, `/var/lib/giga/admit-proof3/`): a 72-box local resume storm over 10 s on the prod CP `e4ebc8cd8`, vs the same CP plus a backport of #1656 with the flag on. Restored to prod's hashes afterwards.
  - **Prod CP:** 0/72 first try, 228 sheds (503 capacity), time to first command p50 30.5 s, p99 40.7 s, last box running at 43.1 s.
  - **Admission:** 64/72 first try, 8 sheds, p50 3.9 s, p99 18.7 s, last box at 28.5 s.
  - **Both:** 0 state losses; host CPU mean 78% (prod) and 92% (admission).
  - **L3 prod mix 1×/4× with admission:** PASS. Sheds 1 / 54, against 17 / 202 in an earlier prod-CP window (00:08); 0 hard errors; remote resume p99 864 / 1,682 ms.
- **Harness traps hit on the way:**
  - A 36-box storm did not reproduce reliably: the starts reserved before the 5 s heartbeat CPU sample rose.
  - CPU burners on the hosts also starved the storm's own setup creates.
  - `pkill -f` and plain `pgrep` HANG on both lane hosts: zombie VMMs in exit_mm, the same kernel 6.8.0-88 bug as prod.
- **Next:** turn the flag on in prod after the train carrying it is live, watching `/start` 503 share and the start p99 in `prod_tail.py`. Tune `start_admission_slots_saturated` (2) up if the lane shows headroom.

## volume: `two_writers_merge` was a CHECK race, not a platform bug (2026-10-17)

- **Seen:** `volume.deep.two_writers_merge` flaky, 2 of 4 on Dev today. Every failure: B's explicit commit `outcome: noop`, and the volume ends with A's `same.txt`.
- **Cause:** vold commits a mount's writes in the background on its own debounce (cadence commits).
  1. B's write was carried by B's cadence commit before A's explicit commit landed.
  2. A's commit was then the last to land and won. That is the documented rule (docs/volumes.md "the last commit to land wins").
  3. B's explicit commit was a correct `noop`.
  The check assumed the explicit commits set the order.
- **FIX (check, `feat/giga-eval` 333f6b7c6):** A writes and commits; only then does B write, from its stale base, and commit. B's change lands after A's whichever commit carries it. Tightened: it also asserts A's commit is on the volume first.
- **Start-from-archived 404 (compat C8):** closed, not reproduced.
  - **Evidence:** seen once (dev 2026-10-16 14:01, before #1631 canonicalized compat ids on /v1). Since then `compat.daytona_rest_fork_archive` passed its archive→start step in 32 of 32 runs that reached it (17 dev, 15 bench).
  - **Other failures:** 3 more dev runs failed earlier, at create (503 no capacity).

## load (twin): a stop storm stalls co-located execs — victim exec p99 20 → 217 ms (10.7x) while 20 snapshots hit the disk at 3 GB/s (2026-10-17)

- **Check:** `load.stop_storm`, target `bench` (twin, 1 host × 8 CPUs, prod host build), run `20261017T142703-a45e0d`.
- **What happened:** 20 × 1c/2 GB boxes, each with 512 MB of dirty RAM, stopped at once. A victim box on the same host ran `exec true` every 200 ms plus a create cycle.
  - **Stops:** p50 3.5 s; all 20 stopped within 4.7 s.
  - **Host during the storm:**
    - disk write peaked at **3,024 MB/s**, the busiest disk at **98%**, iowait at **82%**;
    - Dirty+Writeback peaked at **6.5 GB**;
    - NIC transmit sat at a 256 MB/s ceiling while uploading.
  - **Victim exec:** p50 unchanged (6.0 → 6.4 ms); p90 10.5 → 40 ms; **p99 20.3 → 216.5 ms**; max 426 ms.
  - **Victim create:** TTFC p50 816 → 916 ms, fine. One create in the storm was refused `503 no capacity`.
  - **Publication:** every snapshot published to S3, at p50 **120 s** and max 143 s after its stop call (`snap → S3 elapsed` p50 114 s). They queue behind one ~2 Gbit/s upload.
  - **State:** every box resumed as the same machine (0 state losses).
- **Why it matters:** a burst of stops, such as an org's agents finishing or auto-stop sweeps, stalls everyone else's commands on that host for ~0.2–0.4 s at the tail. #1560's ionice is meant to prevent exactly this. The stall comes from the page-cache writeback (6.5 GB dirty) hitting the md RAID, not from the guests.
- **Next:**
  - Check whether the snapshot write path is ionice'd on this build (#1560) and whether it writes through the page cache. Bounded dirty memory for the snapshot writer (O_DIRECT, or `sync_file_range` pacing) would cap the stall.
  - Re-run `load.stop_storm` with the candidate.
- **Status of the obvious remedy:** #1560 ("optionally idle-class the stop-snap CAS read", flag, default off) is still **OPEN**, so prod and the twin run the stop-snapshot path without ionice. It also covers only the CAS *read* side. The 6.5 GB of dirty writeback seen here is the write side. This check is the before/after measurement for any fix there.

## load (lane) + prod: "state loss under a resume storm" was two bugs — the harness deleted unpublished snapshots, and prod discards RAM when a guest flushes slower than 10 s (2026-10-17)

- **Run:** Load Lab `ll-20261017T185208-e22c`, lane (2 hosts, prod build e4ebc8cd8, prod CH + kernel), C2 resume storm at 0.3 small + prod mix 1×. Host CPU peaked at 0.99 on both hosts. **state_loss 98.** The lane CP journal showed `prefault-ram-discarded`.
- **Cause 1, harness (all 98 on the lane):** C2's remote round evicted right after the stop call. Stop returns before the upload, so the evict's `rm -rf stop-snap snap-upload/<sid>` deleted each box's only snapshot.
  - The upload of the now-empty staging dir logged `snap→S3 partial … rootfs=0B mem=0B`.
  - The next start found no stop-meta: `recoverMissingStopMeta` cold boot, RAM lost.
  - The host's CPU-saturation hypothesis was **not** the lane cause.
  - **FIX (harness, `feat/giga-eval` bd327c6c2):**
    - `aggressors.C2.round` waits for `published()` and evicts only proven boxes;
    - `checks_load_storms.evict(..., proven=)` refuses the rest;
    - every evictor (integrity, startkind, survival, storms) now treats a `partial` or `mem=0B` line as *not* published.
- **Cause 2, prod (real):**
  - **Where:** `hosts/host-agent/cmd/host-agent/stop_quiesce.go`: `stopFreezeRPCTimeout` = 10 s, and `classifyStopFreeze` gives any timeout `stopQuiesceRefused`. Then `pause.go` (the `freezeGuestForStopSnapshot` call, ~l.1255) stops disk-only and the RAM is discarded.
  - **Why:** FIFREEZE returns only after every dirty page is flushed, so a guest that is slow to flush got the verdict meant for dead block I/O.
  - **Prod, read-only, 7 days to 2026-10-17:** **227** such stops: .122 57, .124 48, .125 47, .121 44, .126 31. Each logs two lines; a first scan counted ~420 by counting both.
    - **Spike:** 125 of the 227 on 2026-10-13, the disk-I/O incident day: .122 33, .124 32, .125 30, .121 19, .126 11.
    - **Errors:** mostly `vsock.sock: i/o timeout`, a minority `unreachable`.
  - **CPU correlation (sar, 10-min samples, each event joined to its host's sample):**
    - busy % at event p50 57 vs 43 for all samples;
    - iowait at events about **2×** the host median (11–13% vs 6–9%);
    - load1/core about 2×;
    - only .122 has most events (30/57) in its busiest 10% of samples; the others 0–13%.
    - **Reading:** a slow flush on a busy data disk, not CPU saturation.
  - **Dev:** 1.5–1.7 GB dirty stopped in 10.8–22 s with RAM kept.
  - **FIX (host, PR #1669, f09a887):** progress-aware pre-flush before the freeze.
    - Guest `sync` while Dirty+Writeback drains (above 128 MiB), up to 60 s.
    - No progress for 6 s means dead I/O: abandoned, and the stop stays disk-only.
    - Go tests fail-before/pass-after; 4a3be62 adds tolerance for one slow meminfo read (a CPU-saturated host) and fails on f09a887.
- **Check:** `startkind.resume.local_under_host_load` (correctness, heavy, `serial=True`, `feat/giga-eval` 20bc36f0f + fc50d5884).
  - **Setup:** every host's CPU spun, 4 direct-write streams on the data disk, ~1.5 GB dirty in the guest at each stop.
  - **Pass:** the same machine comes back, and no host logs `stopping disk-only`.
  - **Twin:** the rating runs it (light,heavy) on both arms.
  - **Lane A/B:** `/root/preflush-ab.sh` (A-prod / B-1669 / A2 / B2) under `lane-run preflush-ab`; results in `/var/lib/giga/preflush-ab/summary.jsonl`.
- **Rating:** `gh-fix-stop-preflush-before-freeze-4a3be62`, `--base prod`, priority 0 (f09a887 superseded). PR head 33f68d1e7 differs by a comment only.

## perf: freed guest RAM rides in every stop snapshot — free page reporting removes it (2026-10-17, lane A/B)

- **Mechanism:** the sparse stop snapshot (CH `write_region_sparse`) skips memfd holes, but freed guest pages stay data. With `--balloon size=0,free_page_reporting=on` (`PT_CH_FREE_PAGE_REPORTING=1`), CH punches reported free 2 MiB blocks out of the memfd (`balloon.rs` `release_memory_range`).
- **Lane A/B** (prod head e4ebc8cd8 + flag, same binary in both arms, 8 GiB box, 2 reps, every resume state-verified 16/16):

  | Workload | Image | 1st stop | 2nd stop | Remote resume |
  |---|---|---|---|---|
  | 5 GiB anon freed | 5,602 → 608 MiB | 3.91 → 0.66 s | 10.1 → 0.75 s | 1,883 → 843 ms |
  | 3 GiB file deleted | 3,644 → 501 MiB | 2.68 → 0.57 s | 6.55 → 0.71 s | 1,576 → 1,056 ms |
  | live page cache / idle | unchanged, no regression | | | |

- **Prod read-only** (24 h, 5 hosts, 547 remote resumes): the snapshot data share of RAM is p50 0.48 and p90 0.99. 12 GiB boxes (222 resumes): 88% data, served from host caches. 4 GiB boxes (251): 47% data, S3 p90 1.5 GB, memory materialize p50 2.3 s / p90 5.9 s.
- **FIX:** PR #1673 (default off). Twin rating gh-perf-ch-free-page-reporting-d597073 with the flag on, priority 0.
- **Guard:** `snapshot.freed_memory_leaves_the_image`.

## load (lane + twin): forks of one parent are served one after another — ~190 ms per extra child; a fan-out of 20 waits 10.9 s for its last child (2026-10-17)

- **Check:** `load.fork_storm`, target `lane` (2 hosts), run `20261017T220358-03d59a`. Twin run `20261017T143836-c3a904` agrees.
- **What happened:** the parent was 1c/2 GB with a 768 MB working set on disk. Forks were fired at once from a barrier.

  | children | TTFC p50 | TTFC p99 | ms per extra child |
  |---|---|---|---|
  | 1 (warm single) | 3.28 s | — | — |
  | 5 | 3.55 s | 3.64 s | 29 |
  | 10 | 5.16 s | 5.53 s | 176 |
  | 20 | 10.05 s | **10.92 s (3.3x single; guardrail ≤ 3x broken)** | 190 |
  | 36 | 15.4 s | 16.9 s | 195 (+6 shed `503 host saturated — cannot place fork`) |

  Every child had the parent's bytes; siblings were isolated; disk was 3.0–3.8 MB per child; parent exec p99 stayed at or under 103 ms. On the twin: p50 2.6 / 3.6 / 6.7 s at 5 / 10 / 20, about 270 ms per child.
- **Reading:** child TTFC grows linearly with fan-out at a constant per-child cost. The children are created one after another, not side by side. A cause in the fork path (a per-parent lock or a sequential clone step) is the next thing to read. Agents that fan out 10–20 workers wait 5–11 s for the last one.

## load (lane): the stop-storm exec stall reproduces on 2 hosts — victim p99 16 → 216 ms (13x), disk 99.9% busy (2026-10-17)

- **Check:** `load.stop_storm`, target `lane`, run `20261017T215215-f793c4`. 32 × 1c/2 GB boxes with 512 MB dirty RAM, stopped at once.
- **Result:**
  - Stop p50 4.3 s.
  - Victim exec p50 7.8 → 8.9 ms; **p99 16.4 → 215.5 ms; max 618 ms**.
  - Host: 3.0 GB/s writes, the busiest disk at **99.9%**, 7.1 GB dirty, iowait at 71%.
  - Publication p50 118 s, max 211 s.
  - Victim create unaffected (792 → 793 ms).
- Same mechanism as the twin finding above. The host baseline was 20–39% CPU from the shared lane.

## harness (fixed): the first lane cold-wave numbers timed a 2 GB sha256, not the start (2026-10-17)

- The lane's `load.cold_template_wave` run `20261017T220700-b99a0e` reported cold TTFC p50 37 s and warm 26 s. "TTFC" ended at `sha256sum` of the 2 GB blob, in 32 guests at once, on 100% host CPU.
- **Fixed in `94b6b56ba`:**
  - TTFC ends at `echo ttfc`.
  - The bytes are checked after the clock stops: a 64 MB prefix on every box, the full 2 GB on 4.
  - The fetch rule judges each host, since one fetch per host is correct. The lane pulled 4.6 GB for a 2 GB template over 2 hosts, which is ~1 fetch per host.
- Usable from that run: materialize took p50 10.2 s cold vs 4 ms warm, with no hot-gate wait (`gate=None`).

### update (lane round 2, idle lane): the resume-storm sheds are the platform's own, and a shed start waits ~40 s

- Run `20261017T221629-9c5ece` started with the lane idle: host baseline 13% CPU on both hosts. The harness now retries sheds the way an SDK does (Retry-After 10 s).
- **Result:** 36/36 eventually running, 0 state losses.
  - **First try (23):** TTFC p50 760 ms, p99 1,084 ms.
  - **Shed (13):** refused **52 times** (`capacity`) between them, and reached running only after **p50 40.5 s** (p90 40.7 s).
- So about 1 in 3 starts in a 36-box local resume wave costs its user ~40 s instead of under 1 s. The idle baseline rules out other plans' load.
- The remote and mix waves on the same lane shed **0**: fetch latency spreads the restores out in time. A local wave restores all its memory snapshots in the same second.

## load (lane): the first creates after a new 2 GB template wait 10–16 s (4–5x warm); one fetch per host holds (2026-10-17)

- **Check:** `load.cold_template_wave`, target `lane`, runs `20261017T224603-1de988` and `20261017T225027-3364af`. Both had a provably cold cache (`cache_was_cold: true`). Lane idle, 13% baseline CPU.
- **What happened:** a fresh from-spec template with 2 GB of unique data. Each host's chunks and prepared rootfs were dropped. Then 32 × 1c/1 GB creates at once (16 per host), then 32 warm.

  | | cold run 1 | cold run 2 | warm |
  |---|---|---|---|
  | TTFC p50 | 10.4 s | 12.8 s | 2.3–2.4 s |
  | TTFC p99 | 12.2 s (**4.0x** warm) | 15.9 s (**5.3x**) | 3.0–3.1 s |
  | materialize p50 | 8.8 s | 9.5 s (p99 13.3 s) | 4 ms |
  | rx per host | 2.32 / 2.32 GB | 2.11 / 2.29 GB | 0 |

- **Correct parts:** every create had the right bytes (a 64 MB prefix on 32 boxes, the full sha on 4). Each host pulled the template **once** (dedup holds), peaking at 437–467 MB/s.
- **Slow part:** materializing 2 GB takes 9–13 s, about 2x its raw transfer time. Every create in the wave waits for it (no hot-template gate). The first users after a template publish see 10–16 s creates. Kortix publishes 1,306 templates per 30 days.
- **Next:** for a template whose org is creating, pre-warm its chunks on candidate hosts at publish time; prod has an idle-template warmer, so check whether it covers new versions. Then measure the materialize pipeline itself: chunk fetch concurrency, and decompress (`PT_CAS_COMPRESS=zstd`) against 99% host CPU in the wave.


### update (2026-10-18): pre-warm at publish, PR #1699 (flag off by default)

- **Why the existing warmers miss it:**
  - `prewarmTemplates()` only warms a template that has already been spawned from, then one host at a time (one active materialization per template).
  - The heartbeat chunk warmer ("Popularity gate", api/hosts.ts) also waits for a first spawn, and it fetches chunks only.
  - So a new template is on its builder and nowhere else until the first wave arrives.
- **Fix:** `prewarmFreshTemplates()` (templatePrewarm.ts) sends `template.materialize` with `reason: publish` to every eligible host when a build or patch completes, and again each reconciler cycle for hosts that were busy. Flag `flags.template_publish_prewarm` (default off), per-org override `templatePublishPrewarm`.
- **Bounds:**
  - templates created in the last 2 h whose org spawns (`templates.last_used_at` within 24 h), newest first;
  - healthy general-pool hosts under 75% data disk;
  - one materialize in flight per host, 6 publish prewarms per host per hour, 8 in flight per region;
  - once per (host, template), and never the builder;
  - the hot pass's failure backoff.
- **I/O priority:** 4 of 5 prod EU hosts run the `none` NVMe scheduler, which ignores ioprio, so the idle class bounds nothing there. Only .121 runs mq-deadline.
- **Dev, `main` d26a032cc:** 2 GB unique template, builder cordoned, 45 s gap after ready, 6 creates at once.
  - **Before:** all 6 host-waves took 23.2–24.8 s (host 22.7–24.6 s), against ~2 s warm.
  - **After, emulated.** Dev deploys from main only, so the driver inserted the pass's exact `template.materialize` rows at ready.
    - Where the prewarm finished first (20.5–21.2 s), the wave took 1.5 / 2.6 / 3.4 s.
    - On the busy big host (backup upload + restore beside it, S3 ~30 MB/s) the prewarm took 59–75 s. The wave joined it through the singleflight: 24.5 s and 39 s.
    - The other host joined mid-prewarm at 6.7 s.
  - **Lesson:** the fix wins when the publish-to-first-create gap exceeds the prewarm. A foreground create that joins a background materialize should raise its priority. That is a host follow-up, not in #1699.
- **Prod sizing (7 days to 2026-10-18, read-only):**
  - 527 new ready chunked templates (~75/day), 20 GiB apparent;
  - per-host template materializes fetch p50 ~240 MB, p90 3.3–3.7 GB, and run p50 0.6 s, p90 7–8 s (mostly L2);
  - 336 were used. For 81 the first create came within 10 s of ready, for 104 within 60 s;
  - the first create on a non-builder host was over 10 s in 27 of 521 cases (5.2%, against 1.8% later). Within 10 min of publish its p90 was 6.6 s against 3.3 s.
- **Still to do:** a lane A/B of the real code (prod e4ebc8cd8 plus #1699, flag off/on) is queued under `lane-run` (`/root/pubwarm` on the bench CP, results in `lane.jsonl`; it restores the lane CP itself).

## load (lane, root cause): the stop-storm exec stall is TCP RTOs on the policed public uplink, not disk or CPU (2026-10-18)

Corrects the two stop-storm entries above, which blamed page-cache writeback.

- **Signature:** victim exec p99 is 216–220 ms and max 422–430 ms in every unshaped run (5 of 5 on the lane), while p50 barely moves (8 → 9 ms). Linux's minimum RTO is 200 ms; 400 ms is the second one after backoff. The twin's 216.5 / 426 ms is the same.
- **Mechanism:** about 40 s after the stops, the 20 snapshot pushes pin `.233`'s public egress at exactly **1.04 Gb/s**, with **6.1–6.3%** of segments retransmitted and **80–90 RTOs/s**.
  - The NIC is 25G and the host's qdisc dropped 0, so an upstream policer (EM-I120E-NVME's public bandwidth) drops above 1 Gb/s.
  - The lane CP reaches the agent over that same public uplink, so the agent's answers to the CP are dropped too.
- **Ruled out:**
  - agent CPU was 1.9–2.0 of 8 cores in the window;
  - niceing the upload threads (nice 10) gave p99 216.5 vs 218.5 ms with it off, and grew the agent from ~52 to 1,057 threads, so it was dropped;
  - scheduler and dirty-limit variants moved p99 by noise only;
  - read await stayed ≤ 0.5 ms on the lane's NVMe.
- **Fix:** #1687 (merged here) adds an opt-in `cake` shaper just under the cap, `PT_PUBLIC_EGRESS_MBIT`, run as the agent unit's `ExecStartPre`. At 900 Mbit/s, 3 lane runs:
  - retransmits 0.5–0.6%, RTOs 0;
  - exec p99 50–56 ms, max 85–93 ms;
  - guardrail 2.4× / 3.2× / 3.4×, so a residual remains, still being located;
  - publish p50 +3–16%, with every snapshot well inside 5 min;
  - stop latency, create TTFC and resume (20/20, 0 state loss) unchanged.
- **Enable on a bench host:** add `PT_PUBLIC_EGRESS_MBIT=<just under the measured cap>` to `/etc/platinum/host.env`, then restart `platinum-host-agent`. Use 900 on the lane hosts. The twin's ceiling looked like ~2 Gb/s (256 MB/s), so measure it before choosing its value.
- **Prod:** not set, and probably not needed for exec.
  - The CP reaches agents over the private network (`172.16.4.2 → :18048`, 0 retransmits), and public egress was measured up to 3.2 Gb/s.
  - Stop bursts are common: in 7 days, each host had 129–333 episodes of ≥ 5 uploads starting within 10 s (max 14), and ≥ 5 uploads were in flight 23–30% of the time.
  - Prod's public sockets retransmit about 4% since boot. Whether edge and guest traffic suffers from that is open.
- **Residual, found and fixed (#1691, merged here):** with the shaper on, the leftover p99 was a CPU phase from 4 to 35 s after the stops. Each push SHA-256'd its whole 10 GiB rootfs (156 MiB allocated), the agent held 5.6 of 8 cores, and exec p50 rose to 16–27 ms.
  - #1691 names hole chunks via `SEEK_DATA` without reading them.
  - **Shaper + holes, 2 of 2 lane runs PASS:** exec p99 27.3 / 17.4 ms (1.5× / 0.9× solo), max 44 / 36 ms, agent 0.5 cores.
  - Publish p50 dropped to 89–106 s (from 117–138 s): each rootfs phase took 0.3–2.3 s instead of 31 s.
  - Create TTFC rose 1.2× during the storm; 20/20 resumed with 0 state loss.
  - Prod rootfs is 40 GiB logical with 10.6–23.8 GiB allocated, so every prod stop skips 17–30 GiB of hashing.
- **Side finding, fixed separately:** 4 of 5 prod hosts run NVMe `[none]`, so every ionice is a no-op there. #1688 pins `mq-deadline` from bootstrap, host-install and every roll.

## load (twin + Dev, root cause, PR #1690): process output streams dropped every byte above ~640 KB/s; L9 not root-caused (2026-10-18)

- **L7 `load.stream_firehose`, seen:**
  - Twin run `20261017T142501-de1abe`: 8 boxes x 2 streams at 1 MB/s for 60 s. Every stream delivered ~38.5 of 60 MB (36% dropped, each hole reported as `dropped`), 642 KB/s per stream.
  - Dev repro, one box and one stream for 20 s (`l7_repro.py`, run from the bench CP):

    | rate | delivered | lost |
    |---|---|---|
    | 256, 512, 640 KB/s | all, byte-exact | 0 |
    | 1 MB/s | 13.2 / 20 MB | 33.8% |
    | 2 MB/s | 13.4 / 40 MB | 66% |

    Every frame was exactly 65,536 B, and the first drop came at 0.53 s.
- **Root cause:** the CP's SSE tail read 64 KiB per stream, then slept a fixed 100 ms: `apps/api/src/api/sandboxes.ts:2314,2318`, with the same constants in `compat/core/processService.ts:278-282`. That caps a stream at 64 KiB / (100 ms + 1 RPC). The guest ring is 256 KiB and never blocks the writer (`procmgr.go:49`, `procRing.Write :124`), so it evicts the rest. The guest behaves as designed.
- **Fix, PR #1690 (not merged):**
  - a 1 MiB read window;
  - an immediate re-read after a full window;
  - pacing that targets ~64 KiB per read, waiting 25-100 ms (unchanged at or below 640 KB/s);
  - the first empty read keeps the flowing pace;
  - a stream the RPC budget throttles retries after 25 ms, not 1 s.
- **Proof so far:** the new route and compat tests drop 376,888 and 378,888 bytes on main, and 0 with the fix. A local A/B used the real route and transport against a fake host with `procRing` semantics, 16 streams for 20 s:

  | rate per stream | main delivered | fix delivered |
  |---|---|---|
  | 1 MB/s | 202.4 / 320 MB | 320 / 320 MB, 16/16 exact |
  | 2 MB/s | 202.4 / 640 MB | 640 / 640 MB, 16/16 exact |
  | 4 MB/s | 202.4 / 1280 MB | 1268 / 1280 MB |

  CP lag p99 was 2.7 ms on main and 2.9 ms with the fix; CPU went 6.5% -> 8.8%.
- **Twin after-proof:** pending. The queue held priority-0 specs, so the twin was not taken.
- **Harness caveat for L7's "event-loop lag 155 ms p99":**
  - `/health` is timed by a thread inside the giga Python process, which shares the GIL with the 16 SSE reader threads.
  - Locally, with the same client shape: the in-process probe p99 was 22-26 ms, a separate-process probe 3.2-3.4 ms at the same moment, and the CP's own timer lag p99 2.7 ms.
  - So the 155 ms is most likely the harness. With the fix it parses ~60% more bytes/s, so the number can rise for the same reason.
  - Suggest probing `/health` from a separate process.
- **Seen once:** on Dev, a box's first stream at 256 KB/s lost 249,856 B (4.9%), a ~1-2 s stall. Three more runs on a second box were byte-exact. Cause unknown. With a bounded ring, any reader or guest stall longer than ring/rate drops bytes.
- **L9 `load.api_read_saturation`:** twin `20261017T143443-0c8edc`, 198 reads/s.
  - **Effect on writes:** expose p50 went 11.5 -> 15.3 ms and p99 23.3 -> 66.5 ms. exec p99 went 15.4 -> 28.9 ms.
  - **Not root-caused, not fixed.**
  - **DB is not the limit:** `db_active` max 3 of 28 conns, 0 lock waits.
  - **CP CPU:** the CP process ran at 52% mean / 73% p99 CPU, about 2.6 ms of CPU per read. The 4-core bench box also runs Postgres and the giga runner.
  - **The client alone does not explain it:** L9's client shape against a constant-latency server kept write p99 flat beside 200 reads/s (Mac).
  - **Likely mechanism:** expose's sequential DB round trips each queue behind read handlers on a ~60-70%-busy single event loop.
  - **Next:** `bun --cpu-prof` the CP during L9 to find the ~2.6 ms per GET, and run the generator off-box.
  - **Side notes:**
    - `ratelimit_would_deny{preauth_default}` counted 27,248 of ~36k reads, all from one source IP.
    - `host_commands` took 102 seq scans of its 29.5k rows (3.0 M tuples) in 180 s, ~0.6/s whatever the mix: a periodic query, worth an index check.

## processes: the SSE stream tops out at ~640 KB/s per process; faster output is dropped (2026-10-17, twin; L7 load.stream_firehose)

- **Check:** `load.stream_firehose`, twin run `20261017T142501-0c...`.
  - **Setup:** 8 boxes in 8 orgs, two 1 MB/s output streams each, read over `GET /processes/:h/stream`.
  - **Result:** every stream delivered ~38.5 of 60 MB. The rest was dropped by the guest ring (`dropped` ≈ 21.3 MB per stream, reported in-band, so it is not silent).
  - **Unaffected:** stdin (409 ordered chunks per box, sha match) and PTY echo (0 missing).
- **Cause (code, verified):** the SSE loop (`sandboxes.ts`, `/processes/:handle/stream`) reads at most `PROC_STREAM_LIMIT = 64 KiB` per `proc_logs` poll. It then naps `PROC_STREAM_MIN_MS = 100` ms after every poll that produced bytes, including a poll that hit the limit with more data already waiting.
  - **Ceiling:** 64 KiB / (100 ms + RPC) ≈ 0.6–0.65 MB/s per stream. Measured: 0.64 MB/s.
  - **Loss:** past that rate the guest's ring (`defaultProcBufBytes = 256 KiB`, `invm-agent procmgr.go:49`) overwrites unread output.
- **Impact:** a build, test run or training log over ~640 KB/s loses lines in every SSE client (SDK `stream()`, dashboard). Here that was 36% of the bytes at 1 MB/s.
- **Fix:** when a poll returns `limit` bytes, poll again immediately instead of napping (drain until short), and/or raise the per-poll limit. The guest already caps a read at 4 MiB. A test: an emitter at 2 MB/s for 10 s must arrive byte-exact.

## control plane: the event loop lags 155 ms p99 under 16 concurrent process streams; unrelated reads 2.8x slower (2026-10-17, twin; L7)

- **Same run:**
  - **Load:** 16 SSE streams (~0.64 MB/s each, ~616 MB total), 8 stdin sinks and 8 PTYs, from 8 orgs.
  - **Event loop:** `/health` went from p50 1.9 ms idle to p99 156 ms. CP CPU averaged 43% with a 71% peak (one Bun thread).
  - **Unrelated org:** `GET /v1/sandboxes/:id` p99 rose from 15.1 to 42.7 ms (2.8x).
- **Why it matters:** the CP serves every tenant from one event loop. The SSE tail moves every streamed byte through the CP: a vsock RPC every 100 ms per stream, JSON-encoded. A handful of chatty processes therefore shows up as latency for everyone.
- **Next:** profile the SSE path (string conversion and `JSON.stringify` per chunk). Consider binary frames, or proxying the guest stream instead of polling.

## control plane: 200 reads/s slow the write path — expose p99 23 → 66 ms (2026-10-17, twin; L9 load.api_read_saturation)

- **Check:** `load.api_read_saturation`, twin run `20261017T143443-0c8edc`.
  - **Load:** 200 reads/s open loop (get/list/usage/metrics/capacity) from 10 orgs for 180 s, beside exec+expose at 4/s.
  - **Reads:** all served, 0 errors, 198.3 ok/s, p99 21–34 ms.
  - **Writes:** exec p99 15.4 → 28.9 ms, expose p99 23.3 → 66.5 ms (fails 1.5x + 20 ms).
  - **CP:** CPU mean 52%, max 75%; RSS ~410 MB.
  - **DB:** not the bottleneck. Active connections max 3, 0 lock waits.
- **Reading:** single-thread CPU queueing in the CP, not the DB. At 200 req/s the loop is half busy, and a write waits behind reads.
- **Side observations:**
  - **Pre-auth:** in log mode it would have denied 27,248 of these requests (`platinum_ratelimit_denied_total{reason="preauth_default"}`). All came from one IP at 200/s against a 50/s per-IP default, so one dashboard host polling at that rate would be throttled once `PT_PREAUTH_MODE=enforce`.
  - **`host_commands`:** sequentially scanned 102 times in 228 s (29.5k rows, about 3 M tuples). That is a background loop, not the read load. The bench CP runs main of 10-15, before #1601 (reconciler LATERAL); check whether prod still does it.
- **Root cause (CPU profile, Dev, 2026-10-18, main `d26a032cc`):** per-request library overhead on the single CP thread, not the route's work and not the DB.
  - **Repro:** the L9 shape at 200 reads/s, run from the bench CP straight at the Dev origin (Cloudflare bypassed). CP used 0.34 cores, **1.53 ms CPU per request** net of idle. Expose p50/p99 went 6.3/10.6 → 5.4/16.5 ms, exec 9.7/17.8 → 8.7/19.0 ms.
  - **Per route at 100/s (CP ms per request, statements per request from `pg_stat_statements`):** get 1.73 / 2, list 2.55 / 1.5, usage 1.75 / 2, metrics 1.71 / 1, capacity 1.29 / 1.
    - No N+1, and auth issues 0 queries because the key cache hits.
    - About 1.3 ms of every read is fixed overhead: metrics makes one query and still costs 1.71 ms.
  - **`bun --cpu-prof` on the active colour, L9 mix:** 0.98 ms of JS per request.
    - drizzle 0.29 ms (30%), mostly re-rendering the ~70-column by-id `SELECT` on `sandboxes` each call.
    - Sentry 0.18 ms (19%), from the `BunServer` span, isolation scope and header conversion per request, plus a `Console` breadcrumb per access-log line, all with tracing **off**.
    - postgres.js 0.13 ms (13%), hono 0.11 ms (11%).
    - readOnlyRetry `brief()` 2–4%: a regex over the SQL text before every statement.
    - Auth ~0.05 ms.
- **Fix: PR [#1702](https://github.com/kortix-ai/platinum/pull/1702)** (`perf/read-path-cpu`, labelled `ready-for-test`, not merged):
  - prepared by-id sandbox reads, org scope unchanged;
  - Sentry `BunServer` and `Console` dropped while tracing is off;
  - lazy retry label;
  - `/metrics`, `/usage` and `/expose` read the row without `env_vars` (~24 KB average on prod).
  - Caches no data: the staleness bound is 0 and auth is untouched.
- **After (local, same script, main vs branch alternated, Postgres 16, Sentry DSN set):**
  - **CP ms per request:** −30 to −52% at 200 reads/s (e.g. 0.92 → 0.44, 0.63 → 0.39), −36% at 600, −30% at 1000.
  - **JS per request:** 0.359 → 0.202 ms. Sentry went to 0, and drizzle fell 0.106 → 0.050.
  - **Expose p99 beside 200 reads/s:** 18.5 → 11.6, 68.6 → 15.0 and 14.9 → 12.4 ms. The laptop has spare cores, so its higher rates do not show the twin's contention.
  - **Dev after is pending the merge.** Rerun L9 on Dev and on the twin. The twin should drop from 52% to ~31% CP at the same load.
  - Dev-scale L9 on main (30 reads/s via Cloudflare) passed: expose p99 133 → 146 ms, network-dominated.
- **Not fixed, next:**
  - postgres.js and hono (~24% together) are framework floors.
  - `/v1/capacity` costs 2.3 ms of Postgres CPU per call (hosts CTE).
  - The list query is still rendered per call, about 0.1 ms.

## limits: the per-org in-flight cap is racy on prod — `limits.spawn_skip_lock_unlimited_orgs=true` removes the lock it depends on (2026-10-18, load lane; L19)

- **Check:** `load.rate_limits`, spawn probe. 40 simultaneous `wait:false` creates from one org whose override is `inflight: 20`, with the org's boxes in `provisioning`/`starting` sampled every 50 ms on the CP's own postgres.
  - **Load lane (prod code, flag ON):** 40/40 admitted, **peak 40 in flight at once**, 0 refusals (run `20261018T102209-b3f5ad`). Earlier lane runs: 39/40 admitted.
  - **Twin (bench CP, flag unset → OFF):** exactly 20 admitted and 20 refused with `429 too many starts in flight (20/20)`.
- **Cause (code, gh/prod):** in `sandboxes.ts`, the inflight gate counts `state IN ('provisioning','starting')` inside the create transaction. That count is race-free only under the per-org `pg_advisory_xact_lock(sbx-spawn:<org>:<region>)`. `shouldSkipSpawnLock()` skips that lock for unlimited-pool orgs when `limits.spawn_skip_lock_unlimited_orgs` is on. The flag's own rationale (config.ts:877–880) lists name, vsock and capacity as backstopped without the lock, but **not** the inflight cap. Unlocked creates all count before any insert commits, so every one passes.
- **Prod (read-only, 2026-10-18):** `limits.spawn_skip_lock_unlimited_orgs = true`. On prod, the default and enterprise tiers are unlimited-pool, which covers Kortix and the "Company factory" floods. For those orgs the stampede guard (`org_max_inflight`, default 10) does not bound anything.
- **Fix options:**
  - Keep the lock whenever the inflight cap is finite.
  - Or make the inflight admission itself atomic without the lock: a per-org counter row, `UPDATE … SET inflight = inflight + 1 WHERE inflight < cap RETURNING`, decremented on leaving `provisioning`/`starting`.
  - Turning the flag off restores the cap but brings back the create serialization it was added to remove. That trade is the owner's to make.
- **Root cause, file:line (main `61b09e45b`):**
  - `apps/api/src/api/sandboxes.ts:3491` skips `pg_advisory_xact_lock(sbx-spawn:<org>:<region>)` when `shouldSkipSpawnLock()` (`config.ts:1629`) is true.
  - `sandboxes.ts:3547-3557` then runs `count(*) … state IN ('provisioning','starting')` and refuses at the cap, and the sandbox INSERT comes later in the same transaction.
  - Under READ COMMITTED no concurrent create's row is visible until it commits, so all of them count the same number.
  - Reproduced at the route against Postgres 16 with the flag on: 25 of 40 admitted at the test pool size (8), **40/40, peak 40** at prod's `PT_DB_POOL_MAX=24`. Flag off: exactly 20.
- **Fix: PR [#1694](https://github.com/kortix-ai/platinum/pull/1694)** (`fix/inflight-cap-atomic`, not merged). Neither option above: the flag stays on and the lock stays skipped.
  - A create that skips the lock is admitted before its transaction by one autocommit statement, `sandbox_spawn_admit()` (migration 0142). It takes a per-org advisory lock, counts provisioning/starting rows plus live `sandbox_spawn_admissions` rows, and inserts one admission if the count is below the cap.
  - The lock is held server side for that count and insert only, with `synchronous_commit=off` (measured: 0 WAL syncs per 50 admissions). Same-org admissions serialize for about 0.4 ms each.
  - No leaked slots. The admission is deleted in the same commit as the sandbox INSERT, deleted in a `finally` on every other exit, and expires after 60 s if the create crashes. The org's next admission and the reconciler sweep the expired rows.
  - A failed admission statement falls back to the old in-transaction count.
  - Test: `apps/api/src/api/sandboxes.inflight-cap.int.test.ts`.
- **After (same test, flag on):** 20 admitted, 20 × 429, peak 20, at both pool sizes.
  - At 14.6 ms RTT (a delay proxy at prod's CP→DB round trip), pool 24, 10 warm bursts of 40: main admitted 29 to 33 (peak 33) and shed about 11 as 503 `spawn_busy`. The fix admitted 20 every burst, with 0 sheds.
  - Latency: solo create p50 210.7 → 210.1 ms, so no per-create cost; the admission statement replaces the in-transaction count round trip.
  - Burst at N=40: admitted p50/p99 1494/2768 → 1048/1997 ms; all requests p50 1114 → 78 ms, since refusals return fast.
  - The lock path (flag off) is unchanged: p50 1.13 s, p99 2.7 s, about 13 of 40 shed as `spawn_busy`. That serialization is what the flag removes.
- **Dev (read-only, 2026-10-18):** `limits.spawn_skip_lock_unlimited_orgs` is **unset, so OFF** (`create.collapse_spawn_tx=true`). An L19 run on Dev takes the lock and holds at 20 even on main, so it does not exercise this bug. After the merge it proves only the locked path and the migration. The skip path is proven on the load lane, or on Dev only if the owner enables the flag there.
  - Re-run after the merge, on the bench CP in `/opt/giga`: `GIGA_LOAD_CP=1 GIGA_LOAD_ALLOW_DEV=1 python3 giga.py run --target dev --check load.rate_limits --cost destructive`.

## templates: 8 concurrent builds take 3x a solo build while hosts sit at ~30% CPU — builds queue, they don't contend (2026-10-18, load lane; L10)

- **Check:** `load.template_build_storm`, lane runs `20261018T011810` and `…013245`.
  - **Builds:** solo from-spec build 12.1 s. 8 concurrent builds from 8 orgs: p50 24–27 s, p90 36–38 s, max 42 s (3.0–3.2x, fails ≤2x).
  - **Hosts during the storm:** CPU mean 29–31%, iowait < 3%.
  - **Unaffected:** creates from an existing template (p90 810 vs 800 ms, 993 vs 886 ms), and each new template's first create (~1.0 s).
- **Reading:** the build time distribution steps by ~12 s with low host utilisation, which means build slots, not resource contention. Likely the per-host heavy-op gate or a build concurrency cap. At ~2–3 builds at a time per host, a burst of default-template rebuilds (#1633 guest-contract bump: every org at once) queues for minutes.
- **Next:** find the cap (host-agent heavy gate / build semaphore) and decide whether it can admit more while hosts are idle.
- **Root cause (2026-10-18, from lane `host_commands` and the .228 journal):** two limits. Neither was the heavy-op gate.
  - **One host got the whole burst.** Both storms put 8 of 8 builds on .228; .233 got none. `pickHealthyBuildHost` (apps/api/src/api/templates.ts:164 on main) ordered by `last_heartbeat DESC LIMIT 1`, so a burst inside one ~15 s heartbeat window lands on one host.
  - **That host runs 2 builds at a time.** `buildGate` (hosts/host-agent/cmd/host-agent/buildio.go:589) is a flat 2 on every host.
  - **Slot waits:** 0.9 / 8.5 / 16.4 / 24.3 s, in pairs.
  - **Nothing contended:** each build's `buildActiveMs` stayed 10.0–11.0 s, against 10.0 s solo. The 3x is all queueing: ~8 s in-slot (podman build + bake), then a ~0.8 s boot test and a 1–2 s chunk upload outside the slot.
  - **Prod, 14 days:** 21 of 872 builds waited > 5 s for a slot (max 226 s), from bursts of 4–6 builds on 1–4 of the 5 general hosts.
- **Fix:** PR #1698 (ready-for-test; twin rating queued as `build-width-1698`).
  - **CP:** orders build hosts by live build commands. A per-process reservation makes a simultaneous burst split evenly.
  - **Host:** derives the width from the host: one slot per 4 CPUs and per 8 GiB, clamped to 2–8. Lane/twin stay at 2; prod general hosts get 8. It drops back to 2 while the disk is under 20% free.
- **Lane after-equivalent (12:39 UTC):** I ran 4 concurrent builds on one host, which is each host's share once the burst splits. p90 19.2 s vs solo 13.2 s (1.46x), slot waits 0.35 / 0.35 / 7.9 / 7.9 s. The same 8-build burst on current code was p90 76.6 s, again 8/0, with slot waits up to 37.9 s plus two 30 s S3 chunk uploads.
- **Width probe on one idle 8-CPU lane host** (concurrent podman build + bake):
  - W=1/2/4/8: 7.4 / 7.5 / 8.3 / 10.7 s in-slot per build;
  - host 15 / 28 / 51 / 83% busy;
  - 8 builds at W=8 finish in 10.9 s, against ~30 s through 2 slots.

## lane: host 195.154.103.233 has a kernel worker spinning ~92% CPU, load ~26, with no VM running (2026-10-18)

- `top` on the lane host: `kworker/4:7+events` at 91.7% CPU, 32 h of CPU time, load average 24–26. 0 running sandboxes on the lane.
- **Effect on giga:** that host reads ~70% busy at idle, so L8 cannot use it as the cool host and lane latency numbers carry its noise. Reboot or diagnose before trusting lane latency comparisons. It could be the same family as the exit_mm zombie VMs (memory `platinum-zombie-vms`).

- **Cause (2026-10-18 10:30 UTC):** a zombie cloud-hypervisor, pid 583218, stuck in D state. This is the known uffd vs async-PF exit_mm hang (memory: platinum-zombie-vms). 8 `pgrep`/`pkill`/`ps` and `needrestart` pile up behind it in D state, also as on prod.
- **Fix:** rebooted the lane host with the lane lock held, so no plan could start.
- **Effect:** lane latency comparisons taken while it spun are suspect. This includes L8 victims' start p90 1.37×.
- **The second lane host had it too (2026-10-18 11:50 UTC):** `195.154.103.228` (pt-load-h2) carried a cloud-hypervisor in `exit_mm` since **2026-10-16 23:58 UTC**.
  - VM: `sbx_01M53HQS5SXRCSVPSNH1ATGSC8`; its `uffd-handler` thread was in `userfaultfd_release`, `vcpu0` in `hva_to_pfn`.
  - `kworker/0:1+events` spun 100% of CPU 0 for 36 h, and load stayed ~19 with 0 VMs.
  - The host-agent's main thread sat in D state in `__access_remote_vm`, reading the zombie's cmdline.
  - Hard-rebooted at 11:52 with the lane lock held. It came back at 0 D tasks, on kernel 6.8.0-88 and CH v52.
- **Effect on the first Load Lab nightly (02:30–03:32 UTC):** both lane hosts lost 1 of their 8 CPUs (12.5%) for the whole battery.
  - That lowers the CP's 85% `cpu_saturated` refusal threshold to an effective ~72% for real work.
  - Every lane grade from that night is suspect. The engine now records `host_health` and `suspect` per run (feat/giga-eval 54823aa58).
- **Lane drift, not a platform break (2026-10-18):** the lane CP runs `e4ebc8cd8386`, and prod ran `62b3e0c7e288` at 12:45 UTC, 39 commits later. #1657 is among them: it moved process I/O out of the org's 20/s write budget.
  - On the lane, W5's typed lines share that budget with the victim org's `exec.rtt` loop and get `POST …/stdin 429`. The client backs off 1.5–4.5 s each time.
  - Every W5 ✗ so far is that 429:
    - nightly prod-mix: 8 of 8 gaps began 2 s after a stdin 429 in the lane CP journal;
    - healthy-lane rerun `…3e1c`: 2 gaps, 2 429s;
    - noisy-neighbour rerun `…19a0`: 3 of 3 reps, 13 429s.
  - The engine now marks a lane run `suspect` when the lane CP's `sourceVersion` differs from prod's. Roll the lane CP to prod's ref once the A/Bs running on it are done.
- **Lane uplink at a CP-deploy cut:** in the fixed cp-deploy rerun (`…ff9b`, 4 real blue-green swaps, 8 cuts), 7 cuts reconnected every WebSocket within 0.66 s. The cut at 14:59:23 took 1.66 s.
  - At that cut both hosts' uplinks sat at the ~1.04 Gb/s policer: 5–8k retransmits and 22–57 RTOs per 2 s, plus SYN retransmits on the lane CP and on .233.
  - The lane routes previews CP → host over that public uplink, which prod does not (see the uplink entry above).

## network (lane + prod, root cause): S3 over IPv4 is not faster; the 4–6% "IPv6 loss" is the ~1 Gb/s public egress policer, which drops both families (2026-10-18)

The lead was: prod hosts lose 4–5% of TCP segments to S3 over IPv6 but ~0.1% over IPv4, so S3 over IPv4 should be faster. It isn't. That ~0.1% "IPv4" sample was **private-network** traffic, the L2 cache at `172.16.4.x:8082` and Postgres, carried on `pn2832`, which never crosses the public policer. No PR, no flag, no twin rating.

- **Lane A/B** (195.154.103.228 and .233, both freshly rebooted with 0 D-state tasks; lane lock held 11:56–12:19 UTC; bucket `platinum-load-cas`, which is fr-par from fr-par-1, the same-region shape prod has).
  - Client: `s3fam`, which uses the host-agent's own minio-go v7.0.66 transport with `MaxIdleConnsPerHost=256`, with the dial forced to `tcp4` or `tcp6`, and reads `TCP_INFO` on every socket.
  - Design: 3 rounds per host in ABBA order, so each cell is the median of 6 runs; 84 runs, 0 errors.
  - The CAS chunk is **1 MiB**, not 4 MiB (`internal/cas/manifest.go:72`), so both sizes were measured.

| test | IPv4 | IPv6 |
|---|---|---|
| PUT, 1 stream, 1 GiB in 64 MiB PUTs | 125 MB/s, retr 0.89% | 124 MB/s, retr 2.89% |
| PUT, 16 streams, 2 GiB | 122 MB/s, retr 3.53% | 120 MB/s, retr 3.77% |
| GET, 1 stream, 1 GiB | 244 MB/s | 270 MB/s |
| GET, 16 streams, 2 GiB | 1,600 MB/s | 1,509 MB/s |
| 1 MiB GET ×1024 @64 (CAS default fan-out) | batch 1.4 s, p50 45 / p99 230 ms | batch 1.4 s, p50 59 / p99 216 ms |
| 1 MiB GET ×128 @1 (sequential) | p50 16 / p99 63 ms | p50 13 / p99 46 ms |
| 4 MiB GET ×256 @16 | p50 70 / p99 220 ms | p50 45 / p99 202 ms |

  - **Uploads:** both families are pinned at the same ~1 Gb/s (120–125 MB/s), whether 1 stream or 16, and retransmit 3.5–3.8% at 16 streams. The policer does not care about the family.
  - **Downloads:** inbound is not policed (1.5–1.6 GB/s), with 0% retransmits on the GET sockets in both families.
  - **Chunk latency:** the families trade places from test to test. v4's 64-way p50 is lower, but the batch takes the same time and p99 is no better. Nothing reaches the 20% bar.

- **Fetch while the same host saturates its egress** (.228, 2 rounds; a 16-stream 4 GiB upload in the background, chunk GETs beside it):
  - **Open uplink:** upload 120 / 119 MB/s (v4 / v6), retr 3.2% for both. The GET sockets' own outbound packets (requests, ACKs) are dropped too: 1.5–2.9% retr on both families. c1s8 p99 178 / 111 ms.
  - **`cake bandwidth 950mbit`:** upload 113 / 110 MB/s (−6 to −8%), retr 0.02–0.03%, GET-socket retr 0. c1s8 p99 117 / 52 ms. Single-stream and 64-way p99 are mixed in 2 rounds.
  - Both families behave the same in both modes.

- **Prod, read-only** (`ss -tin` without `-p`, sysfs counters, ICMP at 5/s; 11:52–12:03 UTC):
  - **Where S3 traffic goes:** every S3 socket on all 5 hosts goes to **s3.nl-ams** (`2001:bc8:1410::`, `::1`, `::2`), and `PT_S3_ENDPOINT=s3.nl-ams.scw.cloud`. `2001:bc8:408:4::/64` is fr-par, and no prod socket was talking to it.
  - **Loss by kind, same 60 s window:**
    - .122: public v6 S3 3.21% (5.0 GB out); private v4 L2 cache 0.00% (0.98 GB).
    - .124: public v6 S3 4.96% (6.2 GB); private v4 0.01% (1.36 GB).
    - In an earlier 120 s window, .124's S3 uploads ran at ~77 Mb/s with **0.00%**. Loss tracks the egress rate, not the family.
  - **Public egress, per second over 120 s** (uplink minus `pn2832`):
    - .122 p50 1,066 Mb/s, .124 1,057, .126 1,026.
    - Pinned there for ~110 of 120 s, with 1 s bursts to 2.0–2.5 Gb/s.
    - Host-wide retransmits on those three: 5.9–6.5%. The idle .121 (16 Mb/s): 0.02%.
  - **ICMP to the S3 frontends, v4 and v6 sent together:** identical loss. Idle .121: 0% / 0%. Busy .124: 0.67% / 0.67%. A policer drops both families alike.
  - **Not PMTU and not offload:**
    - the route MTU is 1500, and 1500-byte DF pings pass on both families;
    - MSS is 1428 (v6) and 1448 (v4);
    - `Icmp6InPktTooBigs` is 117–868 over 23–120 days of uptime;
    - `fq_codel` dropped 0;
    - the NIC is a 25G `bnxt_en`, with TSO and tx-csum on, the same as the lane.
- **Cause:** an upstream per-server public bandwidth policer at ~1.05 Gb/s sustained, the same one #1687 found on the lane.
  - Scaleway S3 counts as public traffic.
  - Stop-snapshot and backup pushes pin the policer, and cubic overshoots into it, so 3–6% of segments are retransmitted.
  - The drops hit every public flow on the host, including S3 GET requests and their ACKs.
- **Correction to the stop-storm entry above:** prod's public egress does **not** run past 3 Gb/s. It is pinned at ~1.05 Gb/s, and 2–3 Gb/s appears only in 1 s bursts.
- **What would help instead:**
  - **The shaper:** #1687's `PT_PUBLIC_EGRESS_MBIT`, at about 1000 on prod. It is **not prod-safe as written**. `egress-shape.sh` puts cake on `eno12399np0`, and the private VLAN `pn2832` (L2 cache pushes up to 819 Mb/s seen on .125, plus CP and DB traffic) transmits through that same root qdisc. The private traffic would be throttled under a cap it is not subject to. It needs a classful root that leaves 802.1Q-tagged frames unshaped first. **Made prod-safe in #1703** (see "Prod-safe shaper" at the end of this section).
  - **The real ceiling:** buy more public bandwidth on the EM offer, or send snapshot pushes through the private network (via the L2 nodes).
- **Side finding, family-independent:** 10 of 28,160 chunk GETs took ~30 s.
  - The 10: 5 v4 and 5 v6, with the shaper on and off.
  - One was on a single reused connection (`conns=1`), so it is an S3-side stall, not a dial or loss stall.
  - Prod bounds it with the 1 s CAS hedge (`internal/cas/hedge.go:32`) and the 8 s chunk timeout (`internal/cas/materialize.go:60`).
- **Reproduce:**
  - Tool and scripts: `research_notes/autoeng-loop/s3fam/`, run under `lane-run` from the bench CP. To build, copy `hosts/host-agent/go.sum` next to it, then `CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build`.
  - Raw data: `results.jsonl` and `load.jsonl` there, plus `/root/s3fam/` on the bench CP.
  - Prod probes: `ss_window.py`, `prod_rate.sh` (both read-only; `nice -n 19`).
- **Prod-safe shaper: PR #1703 (`ready-for-test`, not merged, 2026-10-18).**
  - **Prod layout** (read-only, node-1 51.158.248.121):
    - `pn2832` is an 802.1Q VLAN sub-interface (id 2832) of `eno12399np0`, and it is `noqueue`, so its frames queue in the NIC's root qdisc. `tx-vlan-offload` is on.
    - Public sources are `51.158.248.121` and the SLAAC GUA `2001:bc8:50c0:314:…`.
    - Guests leave through `eno12399np0` after `masquerade` and NAT66, which run before the qdisc.
    - The prod unit has no `ExecStartPre` hook yet; the hosts predate #1687.
  - **Classifier:** a 2-band `prio` root.
    - `e5:1` is cake at `PT_PUBLIC_EGRESS_MBIT`, and takes only untagged IPv4/IPv6 to internet destinations.
    - `e5:2` is `fq_codel`, unshaped. It takes VLAN-tagged frames, private destinations (the meter's `meterInternal4/6` list), non-IP, and everything unmatched (the priomap default).
    - Private rules go in first, and any `tc` failure removes the tree, so a failure can only under-shape.
  - **Band order matters.** With the unshaped band first, a ~15 Gb/s private flood (the root's dequeue ceiling on the lane's 8 cores) starved the cake band from 966 to 0–470 Mbit/s, and the upload beside it fell from 119 to 83 MB/s (`run1-private-first/`).
    - With cake first, its own rate caps it, and `prio` falls through to `e5:2` while cake is throttled.
    - Same flood: public held 962–971 Mbit/s and the upload 111.8 MB/s.
  - **Lane at 950** (.228, ABBA × 2, v4 + v6, 16-stream 4 GiB PUT plus 1 MiB GETs inside the upload window):
    - upload 120.5 / 118.4–119.0 → 113.2 / 111.6–111.8 MB/s (−6%), retr 2.95–3.61% → 0.02–0.04%;
    - **GET-socket retr 2.14% / 2.48% → 0.00%** (0/2,917 and 0/2,701);
    - c1s64 p99 260–330 → 143–234 ms.
    - One v6 shaped run read 80.3 MB/s: 15 s of S3-side start stall (0 bytes out), then 965 Mbit/s.
  - **Private path:** test VLAN 3999 on `eno12399np0` with a static neighbour (the lane has no private network, and the hosts have no L2 path between them), GSO UDP.
    - alone: 18.2 → 16.1 Gb/s;
    - beside the saturating upload: 17.3 → 12.5 Gb/s;
    - cake +0 bytes from it.
    - That is the cost of one root qdisc instead of `mq`, against a prod private peak of ~0.8 Gb/s.
  - **Real kernel** (`sudo bash infra/test/egress-shape.test.sh` on the lane, 6.8.0-88 + iproute2 6.1.0, netns + veth + VLAN): 7/7 probes classified right; `0` restores the default.
  - **Agent-start wiring** (temporary drop-in with the merged `ExecStartPre=-` line): 950 shaped, 50 refused, unset back to `mq`, tc broken logged as `FAILED … restoring the kernel default`. The agent was `active` every time.
  - **Not viable:** keeping `mq` and steering public traffic to one cake TX queue (clsact `skbedit queue_mapping`). Prod's iproute2 6.1 lacks `skbedit … hash-type`, so private traffic cannot be spread over the other queues.
  - **Prod canary (later, one host):** `PT_PUBLIC_EGRESS_MBIT=950` in `/etc/platinum/host.env` + agent restart, after a roll ships the hook. Watch:
    - S3 GET-socket retrans;
    - `[cas] materialized … fetch_ms` p99 as a DiD against the controls;
    - publish time `snap_refs_uploaded_at − stopped_at`;
    - guardrails: pn2832 retrans and throughput, and `e52:` drops.
  - **Evidence:** `research_notes/autoeng-loop/egress-shape/` holds the driver, sampler, analysis, the `netblast` source, and both runs' raw JSONL and per-second samples. Lane lock held 12:53–13:41 UTC; both hosts were restored to their recorded state.

## placement: cpu_used_pct counts guest time twice and niced backups as busy, so hosts refuse starts while their guests idle (2026-10-18, Load Lab nightly + rerun on the healthy lane; PR #1700)

- **What a user sees:** `POST /start` → `503 host saturated — cannot start sandbox right now` (retry_after 10), a fork → `503 host saturated — cannot place fork`, and a create → `503 no capacity` with `excluded_hosts: [{reason: cpu_saturated}]`. These come while the host's VMs use ~3% of its CPU, because the host is running its own background work.
- **Size:**
  - **Lane (2 × 8 CPUs, prod code `e4ebc8cd8386`)**, Load Lab rerun `ll-20261018T115748-5f99` (resume-storm preset, healthy hosts, `suspect: []`):
    - each host sat at ≥ 85% (the CP's refuse line) for **275 s / 290 s of 940 s**;
    - without the niced backup `tar`+`zstd` share it would have been **35 s / 55 s**;
    - victims W8 (`start → 503 host saturated`) and `lifecycle.create_exec_delete` (11 of 390 `503 no capacity: cpu_saturated`) failed in other orgs.
    - W12 (autostop and wake): the preview-URL wake took **93.7 s** against 0.6 s in C0. Between 12:26:24 and 12:27:57 the hosts were ≥ 85% for 64–69% of the samples, backup `tar|zstd` was ~50% of the host and VMs 3–4%. Reps 2 and 3, with no backup running, woke in 0.57 s and 0.60 s.
  - **Second run**, the release subset (`ll-20261018T144108-ae50`: C1+C2+C3+C6 at knee, 1 GB `pt-base` boxes, healthy lane):
    - the hosts were ≥ 85% for 300 s / 540 s of ~1,600 s;
    - without the niced backup share it would have been 55 s / 140 s;
    - VMs used 14–15% of the host in those samples;
    - W1 and W8 were ✗ on `start → 503 host saturated` and `create → 503 no capacity: cpu_saturated`.
  - **Prod (48 CPUs/host)**, read-only `/proc/stat` over 20 s, 2026-10-18 12:45 UTC. Guests are counted twice, so every host over-reports, and nice was 0–5% at that hour.

    | host | real busy | guest | published |
    |---|---|---|---|
    | node-2 | 26.9% | 15.8% | **36.9%** |
    | node-4 | 13.4% | 6.5% | 18.7% |
    | node-1 | 15.9% | 5.9% | 20.5% |
    | node-5 | 11.4% | 4.4% | 15.1% |
    | node-6 | 6.6% | 1.5% | 8.0% |

    On a guest-heavy host the 85% line fires at about 77% real CPU.
- **Evidence:**
  - A `/proc/*/stat` sampler on both lane hosts (5 s; no cmdline, no ps) attributed the ≥ 85% samples: backup `tar|zstd` 41–44% of the host, host-agent 39–43%, VMs 3–4%.
  - Host-agent journal: `op=sandbox.backup`, 2.9 GB tarballs, 4 in flight per host (`BACKUP_INFLIGHT_PER_HOST`, reconciler.ts:251), the first one 3 min after a box starts (`FIRST_BACKUP_AFTER_MIN`, reconciler.ts:172).
  - The host-agent share is the stop-snapshot push hashing whole rootfs files, holes included. That is the known #1691 (open), not this bug.
- **Cause:** `hosts/host-agent/cmd/host-agent/main.go` `readCPUStat` (gh/main :7991–8025) sums all ten `/proc/stat` columns and treats only idle+iowait as free.
  - `guest`/`guest_nice` are already inside `user`/`nice` (kernel `account_guest_time`), so they are counted twice.
  - `nice` counts as busy, though `stageBackupTarball` (:5948), `archiveTarArgs`/`restoreTarArgs` (:8266, :8289) and fsck run at nice 19 and builds at nice 10, precisely so they yield to guests.
  - The CP refuses on it in `scheduler.ts:247` (`cpu_saturated`) and `api/sandboxes.ts:8014` (resident start).
- **Fix:** PR #1700 (`ready-for-test`, not merged).
  - `parseCPUStatLine` makes total = user…steal and idle = idle + iowait + (nice − guest_nice). A niced vCPU still counts as busy. 5 unit tests, one of them the node-2 sample.
  - **Behaviour change:** the effective refuse point on guest-heavy hosts moves from ~77% to 85% real CPU. To keep the old line, set `overcommit.host_cpu_refuse_pct` ≈ 78 (live app_config).

## compat: a pt-base create served by a guest-contract build echoes `inline-<hash>-g1`, not `pt-base` (2026-10-18, dev)

- **FIX: PR #1695** (open, `ready-for-test`).
- **Checks:**
  - `compat.daytona_rest_sandbox`: "create echoed cpu/memory/snapshot 1/1/inline-193026da22036ea5-g1, asked 1/1/pt-base";
  - `compat.native_parity`: Daytona `snapshot` and E2B `templateID` disagree with native;
  - the get_info row of `compat.e2b_py_sdk`: `template_id='inline-193026da22036ea5-g1'`.
  - All three fail on Dev in every run since #1633 went live with `flags.inline_guest_contract=true`.
- **Repro:** on Dev, `POST /api/daytona/sandbox {"snapshot":"pt-base"}`. The answer, a get, a list and `GET /api/e2b/sandboxes/:id` all return `snapshot`/`templateID` = `inline-193026da22036ea5-g1`.
- **Cause:** two fixes landed in sequence, and the second regressed the first.
  - #1631 made a default create echo `pt-base`: `displayTemplateName` recognised `inline-<hash>` and `inline-<hash>-<region>`.
  - #1633 then added the guest contract to the name: `inline-<hash>-g<N>[-<region>]`.
- **Fix:** `displayTemplateName` accepts every name `templates.ts` composes for the default image:
  - a contract suffix, a region suffix, or both;
  - the older-contract names a create is served while the current build runs.
  - Any other name is shown unchanged.
  - The new test fails with `Received: "inline-193026da22036ea5-g1"`, the exact Dev name.

## templates: a presigned build-context upload is 403 SignatureDoesNotMatch with a Scaleway key@project access key (2026-10-18, bench)

- **FIX: PR #1696** (open, `ready-for-test`).
- **Checks:** `template.deep.from_build_context` and `template.deep.from_patch_new_template_source_untouched`. Every bench run fails with "PUT to the presigned URL -> 403 … SignatureDoesNotMatch". This still holds after the bench moved to prod code (run `20261018T134916-4f55f4`).
- **Repro (bench CP):** `POST /v1/templates/from-build/presign`, then PUT 5 bytes to `upload_url`. The answer is 403, with or without a Content-Type.
  - botocore's presign of the same key@project credential gets 200.
  - Header-signed PutObject with that key also works.
- **Cause:** Bun's `S3Client.presign()` writes the access key into `X-Amz-Credential` without encoding the `@`, and signs that raw form (`X-Amz-Credential=AK@proj%2F20261018%2F…`). S3 re-encodes the query per RFC 3986 before verifying, so the signatures never match.
  - The bench needs `<AK>@<project>` because its key's preferred project is the shared one.
  - Prod's key, and the planned `platinum-prod-hosts-s3` key, default to platinum-prod, so prod is not affected today.
- **Fix:** `presignObjectUrl` (s3.ts) signs with aws4fetch, which is already a dependency.
  - **Test:** an independent SigV4 verifier. It accepts Bun's URL for a plain key and rejects it for key@project, the same verdicts Scaleway gives.
  - **Live, with the bench's real credential:** presigned PUT → 200, GET → 200.
- **Still open (same root):** `casGC.readManifestText` presigns its manifest GETs with Bun. On a key@project lane, the out-of-process nightly sweep would fail closed. It was left out of #1696 so that the prod GC read path does not change.

## archive: an unarchived box stalls ~50 s on its first flush on a big-RAM host — the tarball carries its holes as zeros (2026-10-18, dev)

- **FIX: PR #1705** (open, `ready-for-test`).
- **Check:** `startkind.unarchive`. It became newly failing on Dev in run `20261018T123028-516611` and failed its retry. The message said "guest clock off by 23 s"; the check's text was harness-fixed afterwards to name the stalled exec.
- **Repro (Dev host 51.159.110.159, 251 GB RAM):**
  1. Create, stop, archive, start.
  2. The first `date` exec takes **57.18 s** and prints the correct time at its end, so the guest clock is right.
  3. Meanwhile host Dirty climbs to **11,264 MiB** during the 13 s extraction of a 146 MB tarball, then drains through Writeback over ~55 s.
  4. Host journal: `fs_thaw after resume failed (… i/o timeout); the guest's own 60000ms watchdog thaws it`.
- **Scope:**
  - on that host, 6 of 24 unarchive resumes since 10-16 failed the thaw, against 0 of 1,227 other resumes;
  - the two 31 GB hosts had 0 of 107.
- **Cause:** `archiveTarArgs` and `stageBackupTarball` run tar without `--sparse`.
  - Every hole of the 10 GiB rootfs and the 1 GiB memory image is archived as zeros, and `tar -x` writes all of them back.
  - On a 251 GB host, background writeback starts only past ~25 GB of dirty data, so nothing is written.
  - The resumed guest's first flush pays for all of it: the thaw's journal commit becomes a virtio FLUSH, then an `fdatasync` of `rootfs.ext4`.
  - The thaw RPC gives up at 5 s, and the guest stays frozen until its 60 s watchdog. Its writes and most execs block for that whole time.
  - The CAS unarchive path writes holes, so it is not affected.
- **Fix:**
  - write archives and backups with `--sparse`;
  - after any tarball unarchive or backup restore, punch zero runs back to holes with the existing `punchZeroBlocks`. This covers the dense archives that already exist.
  - **Tests:** before the fix, 512/512 MiB stay allocated after a round trip and 256 MiB after a dense restore; after it, both are sparse and byte-identical. The whole `cmd/host-agent` suite passes on Linux.
- **Prod:** worth a look. Prod hosts are large too, and any unarchive that falls back to the tarball path, plus any backup restore, takes the same dense path.

## triage: every failing check on Dev and bench, classified and acted on (2026-10-18)

Before:
- Dev: run `20261018T072006-42ffd4`, 204 pass / 8 fail;
- bench: run `20261017T130503-635a7b`, 184 pass / 30 fail.

Platform bugs are the three sections above: #1695, #1696 and #1705.

### Dev
| check | class | action |
|---|---|---|
| compat.daytona_rest_sandbox, compat.native_parity, compat.e2b_py_sdk | PLATFORM | #1695 |
| startkind.unarchive (newly failing) | PLATFORM | #1705. The harness message now names the stalled exec instead of a clock skew. |
| compat.daytona_ts_sdk | HARNESS | The typed "node is not installed in this sandbox's template" counts as a missing runtime (WARN). giga-sync ships `verify/compat`; before, `/opt/giga-sdk` ran a hand copy from 10-16. PASS `20261018T121445-1e5e39`. |
| volume.deep.crud_contract_quota_errors, volume.deep.history_tags_restore_fork | HARNESS | 403 quota_exceeded in a 3-volume org. A killed manual run had leaked `giga-merge-c01b6855`, and `isolation.account_resources_cross_org` held a volume outside the lock. Fixed with one `gutil.VOLUME_LOCK` and a sweep of giga-* volumes older than 2 h. PASS `20261018T120937-b05514`. |
| guest.target_template_runs_current_agent | DEV-ENV | The new host 51.159.110.159 had no `PT_PLATFORM_AGENT=1`; it is now set. PASS `20261018T120330-fac866`. The setting is hand-made on every Dev host, so the next new host will miss it again. |
| compat.e2b_envd_domain | DEV-ENV | #1697: `PT_E2B_DOMAIN=e2b.sbx-dev.platinum.dev`, served by the existing DNS wildcard. Its certificate is already issued (LE `*.e2b.sbx-dev.platinum.dev`). |
| snapshot.deep.parallel_forks_diverge, continuity.matrix | FLAKY (already in the flaky baseline) | The fork 503 was reserveCapacity on a full parent host during the parallel pass; it PASSES alone (`20261018T134848-ec478b`). The matrix cell W5×C6 had one 1.4 s stdin write. |

### bench
- **BENCH-ENV, stale CP (18 checks):** the CP moved to gh/prod; see bench-env.md. The 18 FIXED are:
  - errors.account_routes_machine_codes;
  - files.deep.misuse_is_4xx_not_500, files.deep.replace_never_silently_noops, files.deep.stat_empty_file_has_size, files.deep.upload_cap_and_throughput;
  - network.port_param_validation, toolbox.process.execute_requires_command;
  - pty.terminal_refusals_are_http, pty.terminal_websocket;
  - env.patch_merges_and_reaches_new_exec, lifecycle.expired_wait_is_202, volume.deep.single_write_cap_413;
  - compat.daytona_py_sdk, compat.metadata_roundtrip, compat.e2b_rest, compat.e2b_py_sdk;
  - flow.fork_fanout_5, compat.daytona_rest_sandbox.
- **compat.daytona_rest_sandbox** also needed a HARNESS fix: toolbox-proxy-url is judged against `ctx.t.api`, not a literal https.
- **snapshot.deep.parallel_forks_diverge, snapshot.deep.fork_is_a_cold_boot:** fixed with the CP move (#1680).
- **startkind.resume.local_under_host_load:** HARNESS. The box is now made before the load, and the load ends before the start. It passes for the first time: 1,536 MiB dirty, RAM kept.
- **compat.own_clients_core_flow, compat.daytona_ts_sdk:** BENCH-ENV capacity. kortix-twin is 4c/8 GB a box on one 8-CPU host. `meta.sdk_template=pt-base` (#1713).
- **BENCH-ENV n/a while `git:62b3e0c7e288` (#1713):**
  - exec.deep.home_is_users_home, process.deep.ctrl_c_and_sigint_interrupt, snapshot.deep.scrub_flags_keep_secrets_out_of_clones and secrets.binding_injects_on_egress: the twin's guest side is the rating baseline, fixed by #1621/#1619/#1640, and all pass on Dev. httpbin.org answered 3/3, so the egress check is not EXTERNAL.
  - compat.daytona_preview_token: the twin's edge proxy dates from 10-14, before #1635.
  - compat.e2b_envd_domain: there is no E2B domain on the bench.
- **template.deep.from_build_context, template.deep.from_patch_new_template_source_untouched:** PLATFORM, #1696. They stay failing until the fix is on the bench CP.

### Results after the triage (2026-10-18 17:00 UTC)
- **Dev: 204 pass / 8 fail → 211 / 1.**
  - Run `20261018T142033-b74a10` (git:55d3bf317351) has #1695 and #1697 deployed.
  - The 1 failure left, `compat.e2b_envd_domain`, was a probe bug: no access token on envd `/health`. Fixed in #1714 (harness). It passes in `20261018T150837-62547c`, and a forged token gets 401.
  - The real e2b SDK now passes 10/10 rows with envd over `e2b.sbx-dev.platinum.dev`.
  - A forced run at 15:25, `20261018T152513-75d6e8`, failed 6 start-kind checks with capacity 503s. Two hosts were full on paper and the big host was excluded (cpu_saturated / disk_commitment_limit) under another org's load. All 6 pass alone in `20261018T164239-b1139d`.
  - `startkind.unarchive` passed that time with `unarchive_ttfc` = 78 s. That is #1705's stall again, now inside the start.
- **bench: 184 / 30 → 207 / 10 after the CP move (`20261018T134916-4f55f4`) → 209 / 2 with #1713 (`20261018T165634-448aec`).**
  - The two SDK checks pass on pt-base.
  - Six checks skip as n/a.
  - The 2 still failing are `template.deep.from_build_context` and `template.deep.from_patch_new_template_source_untouched`. They are #1696, which is merged to main but not yet in prod, so the bench CP does not have it.

## Load Lab: finished runs left 62 sandboxes behind on the lane (2026-10-18)

- **What:** runs `ll-20261018T121207-f5c9` and `ll-20261018T144108-ae50` ended, but 62 of their boxes stayed running across 5 lane orgs, holding 62 of the lane's 80 vCPU. Every later lane number was skewed by them.
- **Why giga's sweep missed them:** the boxes carry the run id in their *name*, not in `metadata.giga_run`. They are also spread over several orgs, while `giga.py sweep` lists with a single target key.
- **Cleanup:** 62 deleted per org with each lane org's own key under the lane lock (`/root/ll-sweep.py` on the bench CP).
- **Fix wanted:**
  - the Load Lab engine's own end-of-run sweep must cover every org it created boxes in;
  - Load Lab creates should carry `metadata.giga_run=<ll id>`;
  - `giga.py sweep` should take a multi-org key list for the lane;
  - LOADLAB.md's 'leave nothing behind' rule needs a nightly assertion: 0 `ll-*` boxes older than their run's end.
- **Correction (root cause, PR #1738):** the boxes *were* tagged with `metadata.giga_run`, and their names were empty.
  - **Cause:** under C6's flood their DELETEs drew 429 six times in a row. `aggressors.py:62-68` then dropped them from the books, and the end-of-run sweep (`loadlab_engine.py:1040-1047`) only checked.
  - **Other exit paths:** an exception mid-run, a stop that outlasted the grace period (SIGKILL), crash or reboot with no startup recovery, and a single-key `giga.py sweep`.
  - **Proof on the lane:** 0 boxes left in all 12 orgs across a normal run, a SIGKILL plus restart, and a stop with 6 refused deletes.
