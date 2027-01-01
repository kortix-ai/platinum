---
title: "Cloud browsers for AI agents compared (2026)"
sidebarTitle: All browsers
description: "Compare cloud browsers for AI agents: Browserbase, Hyperbrowser, Kernel, Steel and Platinum by isolation, session length, saved logins, self-hosting and price."
---

A cloud browser for AI agents is a remote Chromium that your agent drives over the Chrome DevTools Protocol (CDP). Browserbase, Hyperbrowser, Kernel, Steel and Platinum all sell one. They differ in session length, saved state, idle billing and where you can run them.

Choose by how long a task runs and what state must survive between runs. Compare prices only after that.

## Compare public capabilities

Rival facts come from each rival's own pages, checked December 2026. Platinum facts link the Platinum page that states them. Rows are alphabetical, not ranked. Platinum publishes this page and is one of the providers listed. "Not documented" means the linked pages do not state it, not that the product lacks it.

| Provider | Isolation | Longest session | Saved logins | Self-host |
|---|---|---|---|---|
| Browserbase | [A dedicated VM per browser, on its own subnet](https://www.browserbase.com/browsers) (checked December 2026) | [Up to 6 hours](https://www.browserbase.com/browsers); [15 minutes on Free](https://www.browserbase.com/pricing) (checked December 2026) | [Contexts keep the Chromium user data directory](https://docs.browserbase.com/features/contexts) (checked December 2026) | Not documented on its [browsers page](https://www.browserbase.com/browsers) (checked December 2026) |
| Hyperbrowser | [Isolated browser instances](https://www.hyperbrowser.ai/docs/sessions/overview) (checked December 2026) | [Timeout of 1 to 720 minutes](https://www.hyperbrowser.ai/docs/sessions/overview) (checked December 2026) | [Profiles keep the user data directory](https://www.hyperbrowser.ai/docs/sessions/profiles) (checked December 2026) | Not documented on its [home page](https://www.hyperbrowser.ai/) (checked December 2026) |
| Kernel | [Sandboxed Chromium instances](https://www.kernel.sh/docs/browsers/create-a-browser) (checked December 2026) | Not stated; [standby and a timeout](https://www.kernel.sh/docs/browsers/standby) govern it (checked December 2026) | [Profiles keep the user data directory, open tabs included](https://www.kernel.sh/docs/browsers/profiles.md) (checked December 2026) | [Browser images under Apache-2.0](https://github.com/kernel/kernel-images) (checked December 2026) |
| Platinum | [A microVM per browser](/docs/browsers) | [No limit unless you set one, up to 7 days](/docs/browsers-manage#cap-how-long-a-browser-runs) | [Storage state or a whole profile directory](/docs/browsers-profiles) | [The whole platform on your machines](/docs/self-hosting) |
| Steel | [Isolated cloud browser sessions](https://steel.dev/) (checked December 2026) | [15 minutes, 1 hour or 24 hours, by plan](https://steel.dev/pricing) (checked December 2026) | [A profile saved when the session is released](https://steel.dev/docs/logins/stay-signed-in) (checked December 2026) | [Browser runtime under Apache-2.0, in Docker](https://github.com/steel-dev/steel-browser) (checked December 2026) |

## Compare list prices

Prices are USD list rates. Each rival cell links its pricing page, checked December 2026. A plan fee comes on top of usage where a rival charges one.

| Provider | Browser time | Proxy traffic | CAPTCHA solves | Start for free |
|---|---|---|---|---|
| Browserbase | [$0.12 per hour on Developer, $0.10 on Startup, after included hours](https://www.browserbase.com/pricing) | [$12 per GB on Developer, $10 on Startup](https://www.browserbase.com/pricing) | [Included from Developer up](https://www.browserbase.com/pricing) | [1 browser hour on Free](https://www.browserbase.com/pricing) |
| Hyperbrowser | [$0.10 per hour](https://www.hyperbrowser.ai/pricing) | [$10 per GB](https://www.hyperbrowser.ai/pricing) | [Automatic from Startup up](https://www.hyperbrowser.ai/pricing) | [5,000 credits, worth $5](https://www.hyperbrowser.ai/pricing) |
| Kernel | [$0.0000166667 per GB-second of memory; idle time is free](https://www.kernel.sh/pricing) | [5 GB included on Hobbyist, 20 GB on Start-up](https://www.kernel.sh/pricing) | [In stealth mode, from Free up](https://www.kernel.sh/pricing) | [$5 of usage a month](https://www.kernel.sh/pricing) |
| Platinum | [$0.0864 per running hour for 2 vCPU and 2 GiB](/docs/billing), plus 10 GB of disk | [$8 per GiB, both directions](/docs/billing) | [$0.0008 to $0.003 per solve that works](/docs/browsers-captcha#what-it-costs) | [Buy credit from $5](/docs/billing#add-credits) |
| Steel | [$0.10 per hour on Launch, $0.08 on Scale](https://steel.dev/pricing) | [$10 per GB on Launch, $6 on Scale](https://steel.dev/pricing) | [$3 per 1,000 on Launch, $1 on Scale](https://steel.dev/pricing) | [$30 of credit, once](https://steel.dev/pricing) |

Platinum's browser rate is the [sandbox rate](/docs/billing) for its fixed size: 2 × $0.0324 for vCPU plus 2 × $0.0108 for memory. A paused Platinum browser bills only its disk. Kernel bills memory, not hours, so its hourly cost depends on the memory size you pick. CAPTCHA solving and auto mode on Platinum are enabled per organization.

## Compare what a session keeps

Every provider here saves cookies and site storage between runs. They differ in when the save happens and who may write.

- Platinum saves on demand, or on every stop with `persist`. A [full profile](/docs/browsers-profiles#save-a-whole-profile-directory) keeps IndexedDB and service workers, and you can roll it back to an earlier version.
- Steel saves when you release the session. The last session released wins ([profiles](https://steel.dev/docs/logins/stay-signed-in), checked December 2026).
- Browserbase saves a Context when the session closes with `persist: true` ([contexts](https://docs.browserbase.com/features/contexts), checked December 2026).
- Kernel saves on delete or timeout with `save_changes`, and only one browser should write a profile at a time ([profiles](https://www.kernel.sh/docs/browsers/profiles.md), checked December 2026).
- Hyperbrowser saves with `persistChanges: true` and loads read-only otherwise ([profiles](https://www.hyperbrowser.ai/docs/sessions/profiles), checked December 2026).

Idle time is the second difference. A Kernel browser enters standby after ten seconds without a client, and standby costs nothing ([standby](https://www.kernel.sh/docs/browsers/standby), checked December 2026). A Platinum browser runs until you pause it or its [idle timeout](/docs/browsers-manage#set-an-idle-timeout) fires. Memory may not survive a Platinum pause, so plan to lose open tabs.

## When to pick each provider

- **Choose Browserbase** when you drive browsers from Selenium or Stagehand, or want a hosted region in Asia Pacific. It also sells Search, Fetch and Functions beside its browsers ([home](https://www.browserbase.com/), checked December 2026). See [Browserbase alternative](/docs/compare/browserbase-alternative).
- **Choose Hyperbrowser** when you want browsers, sandboxes and a web data API from one vendor at one credit rate ([home](https://www.hyperbrowser.ai/), checked December 2026). See [Hyperbrowser alternative](/docs/compare/hyperbrowser-alternative).
- **Choose Kernel** when an agent waits often and you want idle time free, or needs GPU rendering or warm browser pools ([docs](https://www.kernel.sh/docs/browsers/create-a-browser), checked December 2026). See [Kernel alternative](/docs/compare/kernel-alternative).
- **Choose Platinum** when an agent works for hours or days, a person must step in, or you need browsers, sandboxes and volumes on one API you can self-host.
- **Choose Steel** when you want an Apache-2.0 browser runtime you can start with one `docker run` ([steel-browser](https://github.com/steel-dev/steel-browser), checked December 2026). See [Steel alternative](/docs/compare/steel-alternative).

## Related reading

- [Browsers](/docs/browsers): create a browser and connect Playwright to it.
- [Saved profiles](/docs/browsers-profiles): sign in once and start later browsers signed in.
- [Manage browsers](/docs/browsers-manage): pause, resume, share a live view and hand off to a person.
- [AI agent sandboxes compared](/docs/compare/agent-sandboxes): the same comparison for code execution.
