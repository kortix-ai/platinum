---
title: "Sandbox preview URL: one call, no lifetime deadline"
description: "Give an AI agent a sandbox preview URL backed by a managed server, with public or signed access and no sandbox lifetime deadline."
date: 2026-12-02
author: Platinum Team
tags: [agent-infrastructure, networking]
cover: coding-agents
unlisted: true
---

Platinum (platinum.dev) gives an AI agent a sandbox preview URL from one `expose` call, served by a managed process that outlives the starting request, with no sandbox lifetime deadline. Start the web server as a [managed process](/docs/processes), then call `sbx.expose(8080, public=True)`. The returned URL opens without a token.

The production example below uses 1 vCPU and 512 MiB RAM. At [published rates](/pricing), that is $0.0378 per running hour: $0.0324 for CPU plus $0.0054 for RAM, before disk and other usage. Billing is per second.

![Browser requests reach a managed server through Platinum's exposed port](/blog/sandbox-preview-url/preview.svg)

## Keep the server beyond the agent's turn

A preview needs two things to survive independently: a server process and a reachable address. A command that ends with the SDK request is the wrong place for a dev server. Platinum's managed processes can be reconnected to from another client while the sandbox stays running.

[Lifecycle timers](/docs/sandboxes-auto-stop#know-the-defaults) default to no idle auto-stop and no auto-delete. A stopped sandbox archives after seven days by default. Set your own timers for disposable previews. No lifetime deadline does not make a preview permanent: deletion ends its processes, and a cold disk-only restore needs the server started again.

## Compare continuous runtime

| Service | Preview URL / access control | Documented running window | What happens beyond it |
|---|---|---|---|
| [Platinum](/docs/sandboxes) | [Public URL or signed token](/docs/networking) | No sandbox lifetime deadline; lifecycle timers are configurable | Keep running, stop, or delete under your policy |
| [E2B](https://docs.e2b.dev/billing) | [Public URL](https://docs.e2b.dev/network/public-url) or private URL requiring a per-sandbox [traffic access token](https://docs.e2b.dev/network/restrict-public-access) | Hobby: 1 hour; Pro: 24 hours; Enterprise: custom | Pause/resume resets continuous runtime; paused retention is unlimited unless configured |
| [Modal](https://modal.com/docs/guide/sandbox#timeouts) | [Encrypted-port tunnels and connect tokens](https://modal.com/docs/guide/sandbox-networking) | Default 5 minutes; configurable up to 24 hours | Docs recommend a filesystem snapshot and a subsequent sandbox for longer work |

Choose E2B when previews can go offline between reviews and need to resume later without rebuilding the workspace; every plan offers unlimited paused retention. Choose Modal when its [inbound CIDR allowlist](https://modal.com/docs/guide/sandbox-networking#inbound-access-control) is the access control you need. Choose Platinum when a person may return after an unpredictable review delay and you do not want a continuous-runtime deadline in that path.

## Run the public preview

Production run on 2 December 2026 (UTC), using platinum-sdk 0.8.0; code and output quoted verbatim:

```python
import time
import urllib.request
from platinum import Platinum

client = Platinum(token="pt_live_…", api_url="https://api.platinum.dev")

sbx = client.sandboxes.create(name="demo-web", cpu=1, ram_mb=512, wait_for_running=True)
sbx.files.write("/root/site/index.html", b"hello from a platinum sandbox\n")
sbx.process.start("python3 -m http.server 8080", cwd="/root/site")
url = sbx.expose(8080, public=True)["url"]
time.sleep(2)
print("status", urllib.request.urlopen(url, timeout=20).status)
print(urllib.request.urlopen(url, timeout=20).read().decode().strip())
sbx.delete()
```

```text
status 200
hello from a platinum sandbox
```

For an interactive review, keep the sandbox ID and defer deletion until the reviewer finishes. Replace the redacted token with your own credential, kept outside committed source.

## Separate access from uptime

Use [private exposures](/docs/networking#expose-a-port-after-create) for private work: the returned URL includes a signed token with a default one-day TTL. Re-expose the port to mint a fresh token. Public exposure removes that token check, so anyone with the URL can reach the app; add application authentication before serving sensitive data. Set `auto_resume: false` if your system should control when a stopped public preview starts.

A stopped preview can auto-resume on a permitted request unless `auto_resume` is false. Check `restore` after a start: `memory` restores processes; `disk_only` does not. HTTP requests still have a 100-second response-header deadline and a 100-second idle-stream limit. Stream headers and keepalive bytes for longer responses. WebSocket upgrades are supported; see [networking limits](/docs/networking#use-preview-urls).

Sources checked December 2026: [Platinum networking](/docs/networking), [processes](/docs/processes), [lifecycle](/docs/sandboxes), [pricing](/pricing), [E2B limits](https://docs.e2b.dev/billing), [Modal timeouts](https://modal.com/docs/guide/sandbox#timeouts) and [networking](https://modal.com/docs/guide/sandbox-networking); [E2B public URLs](https://docs.e2b.dev/network/public-url) and [restricted access](https://docs.e2b.dev/network/restrict-public-access).
