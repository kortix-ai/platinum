---
title: "Cloudflare Sandbox alternative: let idle servers sleep"
description: "A Cloudflare Sandbox alternative for agent previews that sleep between requests: compare keepAlive, filesystem snapshots and Platinum memory restore."
date: 2026-12-05
author: Platinum
tags: [sandboxes, idle-agents]
cover: pause
unlisted: true
---

Platinum (platinum.dev) is a Cloudflare Sandbox alternative for agent code whose HTTP server must survive an idle stop without restarting. Cloudflare's Sandbox SDK fits Workers applications; Platinum fits a preview that sleeps between visits and resumes its in-memory state when the next request arrives.

Other hosted alternatives include E2B, Daytona, Modal and Vercel Sandbox; the [agent sandbox comparison](/docs/compare/agent-sandboxes) covers their trade-offs.

For the demonstration's 1 vCPU and 512 MB RAM, Platinum's [published compute rates](/docs/billing) total $0.0378 per running hour: $0.0324 for CPU plus $0.0054 for RAM. Stopped compute costs nothing; disk remains $0.000072 per provisioned GB-hour, with separately created snapshots billed separately.

## Decide what the next visitor must recover

An agent starts a development server, then waits for a person to review it. Keeping files is enough to rebuild that server. Keeping its memory lets the next visitor continue the same process, including state never written to disk.

![Idle preview request stops, sleeps and wakes the same Platinum server with its counter intact](/blog/cloudflare-sandbox-alternatives/idle-wake.svg)

| Option | Isolation | After idle or stop | Lifetime control |
|---|---|---|---|
| Cloudflare Sandbox SDK 0.x | Cloudflare Containers microVM, own kernel | Default sleep loses local files, processes and shell state; external storage needs its own recovery | `sleepAfter` defaults to 10 minutes; `keepAlive` prevents idle shutdown |
| Cloudflare Sandbox SDK 1.0 (Containers) | Cloudflare Containers microVM, own kernel | A container snapshot (public beta) restores the root filesystem, not memory or processes | Inactivity timeout up to 6 hours; activity can keep the instance running |
| Platinum | Cloud Hypervisor microVM on KVM | Memory-saving stops retain processes and RAM; disk-only stops require process restart | [No lifetime deadline](/docs/sandboxes-auto-stop#know-the-defaults); configurable idle-stop and retention timers |

Sources: Cloudflare [SDK lifecycle](https://developers.cloudflare.com/sandbox/sdk/concepts/sandboxes/), [SDK options](https://developers.cloudflare.com/sandbox/sdk/configuration/sandbox-options/), [current lifetime](https://developers.cloudflare.com/sandbox/concepts/lifetime/), [environment isolation](https://developers.cloudflare.com/sandbox/) and Platinum [isolation](/docs/compare/agent-sandboxes), [lifecycle](/docs/sandboxes-lifecycle); checked December 2026.

## Keep Workers integration when it is the better fit

The [0.x Sandbox class](https://developers.cloudflare.com/sandbox/sdk/) gives a Worker commands, file operations, background processes and service exposure. Its `keepAlive: true` option is a direct solution when the container should never sleep automatically. A longer `sleepAfter` also bridges gaps between visits without changing providers.

A kept-alive instance bills memory and disk through the wait ([idle billing](https://developers.cloudflare.com/sandbox/concepts/lifetime/#an-idle-instance-is-still-billed)). When Platinum auto-stops the sandbox, CPU and RAM billing stops; disk billing continues.

Cloudflare's current API offers container snapshots and mounted R2 buckets. Those can preserve a workspace across instances, but its lifetime docs explicitly exclude running processes from snapshots.

## Let a preview request wake the server

Production run on 4 December 2026 (UTC), platinum-sdk 0.8.0, 1 vCPU / 512 MB RAM: set a one-minute idle stop, then request the preview again.

`counter.py`, the server inside the sandbox:

```python
import http.server, os
hits = 0
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        global hits
        hits += 1
        body = f"pid {os.getpid()}, hits {hits}\n".encode()
        self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a): pass
http.server.HTTPServer(("0.0.0.0", 8080), H).serve_forever()
```

Host code:

```python
import time, urllib.request
from platinum import Platinum

client = Platinum(token="pt_live_…", api_url="https://api.platinum.dev")
COUNTER = open("counter.py").read()

sbx = client.sandboxes.create(name="demo-idle", cpu=1, ram_mb=512, auto_stop_minutes=1, wait_for_running=True)
sbx.files.write("/root/counter.py", COUNTER.encode())
sbx.process.start("python3 /root/counter.py")
url = sbx.expose(8080, public=True)["url"]
time.sleep(2)
print("before idle:", urllib.request.urlopen(url, timeout=20).read().decode().strip())

idle_since = time.time()
while client.sandboxes.get(sbx.id)["state"] != "stopped":
    time.sleep(10)
print(f"stopped by itself after {round((time.time() - idle_since) / 60, 1)} idle minutes")

t = time.time()
print("next request:", urllib.request.urlopen(url, timeout=120).read().decode().strip())
print(f"woke and answered in {round(time.time() - t, 1)} s")
sbx.delete()
```

```text
before idle: pid 201, hits 1
stopped by itself after 1.2 idle minutes
next request: pid 201, hits 2
woke and answered in 1.0 s
```

The host polls sandbox state, then sends HTTP to the exposed port; it does not call `start()`.

Use [preview URLs](/docs/networking) with authentication ([private-preview example](/blog/sandbox-preview-url)) for real applications: this demonstration explicitly makes the port public. Auto-resume needs a positive [balance](/docs/billing#zero-balance) and `auto_resume` left on (the default). Stop is not a durability guarantee: inspect `memory_saved` and `restore` in the [lifecycle API](/docs/sandboxes-lifecycle#check-what-a-stop-kept), and restart the service when restore is disk-only.

## When to pick each

- Choose **Cloudflare** when the application belongs in Workers and keeping the instance alive or reconstructing it from saved files suits the workflow.
- Choose **Platinum** when an idle preview should release compute and the next visitor should resume the saved server process. Keep a disk-only restart path for stops that cannot save memory.
