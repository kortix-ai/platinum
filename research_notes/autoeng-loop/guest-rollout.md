# Guest fixes never reached default templates — analysis and fix (2026-10-16)

## What the eval saw

#1619 (snapshot scrub) and #1621 (^C/SIGINT, HOME) were merged and deployed to both Dev hosts. Each host's `/var/platinum/data/builds/invm-agent` contains `handleJobControlSignals`, `fixLoginEnv` and `snap.scrub2`.

Dev's default template still failed three checks:
- `exec.deep.home_is_users_home`;
- `process.deep.ctrl_c_and_sigint_interrupt`;
- `snapshot.deep.scrub_flags_keep_secrets_out_of_clones` (refused: "template built with an agent whose scrub…").

## Root cause

A guest runs the in-VM agent and pt-init that its template was BUILT with. Two things never refresh that:

1. **`PT_PLATFORM_AGENT` is off on every host** (prod, Dev, bench).
   - #1359 (2026-09-30) implemented it, off by default. The rollout step "enable on every host" was never done.
   - With it on, every cold boot runs an initramfs whose `/init` is the host's current agent. That agent installs itself on the root disk if the bytes differ, then execs the disk's own init.
   - It swaps the agent only. pt-init, env files, sysctl.d and the entrypoint's signal dispositions stay as built.
2. **Default templates never rebuild.**
   - A create with no template (or `pt-base`) resolves to a per-org `inline-<spec hash>` build (`defaultTemplate.ts`, `templates.ts resolveImageSpecToTemplate`).
   - `hashImageSpec` covers base_image, steps, entrypoint and ready_cmd. Nothing guest-side is in the key, so it never rebuilds.

## Numbers (prod read-only, 2026-10-16)

| | value |
|---|---|
| ready templates | 1,236 (368 used in 7 d) |
| default-image (`python:3.12-slim`) inline templates | 7, across 5 orgs; 4 used in 7 d |
| creates from those, 7 d | 136 of 32,886 (0.4%) |
| creates booting a template < 20 days old | 32,842 of 32,885 (99.9%) |
| `template.build_from_context` builds, 30 d | 1,306 (Kortix project templates rebuild constantly) |
| `template.build_from_spec` (inline/default) build time, 30 d | p50 66 s, p90 146 s (37 done, 2 failed) |
| prod hosts with `PT_PLATFORM_AGENT=1` | 0 |

So a guest fix reaches most prod creates within days, through Kortix template churn. It never reaches:
- default templates;
- long-lived custom templates (e.g. swegemma 2026-09-28, platinum-ci 2026-10-03);
- any sandbox created before the fix, until it cold-boots.

## Options

| | covers | cost / risk |
|---|---|---|
| (a) guest contract in the inline cache key | pt-init + agent, default templates only | A naive version blocks the first create after a bump for a build (66–146 s). Needs serve-stale + background build. Each bump adds 1 template per org to quota until the old one is reaped. |
| (b) `PT_PLATFORM_AGENT=1` on hosts | agent, every template, no rebuild | Measured on Dev: +60–80 ms create TTFC while a template's baked agent is stale (a 6 MB copy into the guest disk on first boot). Changes the boot path of every guest, so roll it host by host. pt-init is not covered. |
| (c) both | everything | both, each small |

## Chosen: (c), staged

- **(b) is the main lever.** It is already implemented and only needs a host env roll. It delivers every agent-side fix to every template.
  - Enabled on both Dev hosts 2026-10-16 17:50 UTC: `/etc/platinum/host.env` += `PT_PLATFORM_AGENT=1`, `systemctl restart platinum-host-agent`. Backups are `host.env.bak-platform-agent-*`.
  - The three checks flipped FAIL→PASS with no rebuild.
- **(a) is PR #1633**, behind `flags.inline_guest_contract`, default OFF. It covers what (b) cannot: pt-init and the image.
  - On a contract bump, a create is served the previous ready build at once while the current one builds in the background.
  - A failed current build is retried behind the old one at most every 15 min.
  - A guard test forces a contract decision whenever `template-from-docker.sh` changes.

### Dev measurement: create TTFC, `startkind.create.{hot_template,shape_small}`, 12 samples each

| | fast mode (ms) | slow mode (ms) |
|---|---|---|
| before (`PT_PLATFORM_AGENT` off) | 673–723 (~704) | 1408–1473 (~1435) |
| after (on) | 775–811 (~785) | 1439–1581 (~1494) |

The extra time is the agent install into each new guest disk while the template's baked agent differs. A rebuilt template (half (a)) removes it.

## Prod rollout (not done; prod config is out of scope for this change)

1. **Canary host:**
   - set `PT_PLATFORM_AGENT=1` in `/etc/platinum/host.env` and restart the host-agent;
   - watch for 24 h: failed-start / failed-create per 1k, create TTFC, the giga prod pulse and journey.
   - Roll back by removing the line and restarting. Guests already booted keep the copied agent; that is harmless, since it is the host's current one.
2. Fleet, host by host.
3. Merge #1633, set `flags.inline_guest_contract` on Dev, watch a default create be served the old build plus a background build, then turn it on in prod.

## The check that would have caught it

`guest.target_template_runs_current_agent` (verify/giga/checks_guest.py, heavy, Dev + bench) compares:
- the sha256 of the running invm-agent in a sandbox from the target's template;
- the same in a sandbox from a template built in this run (the agent the hosts ship).

Measured on Dev:
- `PT_PLATFORM_AGENT=1`: **PASS**, both `ff95e9fecfef` (17:58 UTC).
- Both hosts briefly back to `PT_PLATFORM_AGENT=0`: **FAIL**, "template 'pt-base' boots in-VM agent 75f9f530d6a0, a template built now boots ff95e9fecfef" (18:05 UTC).
- Re-enabled right after; both hosts are on.
- On bench it cannot run yet: from-image there answers 403 `region 'bench' is not enabled for this organization` (the bench-parity work).

## #1633 live on Dev (merged 9d9fe268d, Dev deployed 18:24 UTC; `flags.inline_guest_contract=true` on Dev)

- **18:25:37:** a default create was served the old build at once (API 786 ms, TTFC 872 ms), and `inline-193026da22036ea5-g1` started building in the background. The first probe at 18:24 beat the 20 s config refresh.
- **18:26:21:** the `-g1` build was ready, 18 s on Dev (`build_from_spec` done).
- **Next 10 min:** 17 creates landed on `-g1` and 2 on the old build (those served while it built).
- **On `-g1`:** all four checks PASS — HOME, ^C/SIGINT, scrub, `guest.target_template_runs_current_agent`.
- **Create TTFC on `-g1`:** fast mode 690–773 ms (~704), slow mode 1358–1460 ms (~1415), i.e. back to the pre-platform-boot baseline. The +60–80 ms agent-copy cost disappears once the template carries the current agent.
- **Dev now runs both halves:** `PT_PLATFORM_AGENT=1` on both hosts and `flags.inline_guest_contract=true`.
