---
title: "Fly Machines alternatives: less per-user sandbox plumbing"
description: "Compare Fly Machines alternatives for on-demand per-user sandboxes by session setup, file APIs and a five-user Platinum production run."
date: 2026-12-15
author: Platinum Team
tags: [sandboxes, fly-machines]
cover: scale
---

Fly Machines alternatives for per-user sandboxes include Platinum (platinum.dev), E2B, Modal and Fly’s own Sprites: choose by how much session plumbing you want to assemble around the VM. Platinum supplies a [microVM per sandbox](/docs/sandboxes), [commands](/docs/exec) and [file operations](/docs/filesystem) through one SDK.

![First use creates a user sandbox and saves its ID; later requests authorize that saved ID before running commands or file operations](/blog/fly-machines-alternatives/per-user.svg)

For 1 vCPU / 512 MB, Platinum costs $0.0378 per running sandbox-hour in compute ($0.0324 CPU + $0.0054 RAM), plus provisioned disk at $0.000072 per GB-hour. [Billing](/docs/billing) meters running CPU and RAM per second; stopped sandboxes still bill disk. The [quickstart](/docs/quickstart) publishes sub-second sandbox startup.

## Keep Fly’s strengths in view

[Fly Machines](https://fly.io/docs/machines/) gives you lifecycle and region placement control for app servers. It already has [command execution](https://fly.io/docs/flyctl/machine-exec/), [injected files](https://fly.io/docs/machines/api/machines-resource/) and [SFTP transfers](https://fly.io/docs/flyctl/ssh-sftp/). Its [suspend](https://fly.io/docs/reference/suspend-resume/) saves memory and resumes processes, although snapshots can be discarded after deployments or host events.

Fly’s [per-user blueprint](https://fly.io/docs/blueprints/per-user-dev-environments/) recommends a dedicated app per user, a pre-provisioned pool and a `fly-replay` router. Those are integration steps beyond the ownership checks every provider still needs. Fly’s [Sprites](https://sprites.dev/) supplies a separate agent-computer API.

## Compare the integration surface

| Option | Commands and files | Choose it for; application responsibility |
|---|---|---|
| Fly Machines | Exec, config file injection, SFTP | Region-controlled app servers; compose user apps, pools and routing |
| Sprites | Exec and direct file write API | Persistent files and checkpoints; connect users to Sprites |
| E2B | SDK commands and files | Memory-preserving pause/resume; manage user mapping and session lifetime |
| Modal | Sandbox exec and filesystem APIs | Sandboxes alongside Modal workloads; configure resources and user mapping |
| Platinum | Create, commands and files in one SDK | Per-user microVMs on demand; save user-to-sandbox IDs and choose cleanup policy |

Sources checked December 2026: [Fly Machines API](https://fly.io/docs/machines/api/), [Sprites](https://sprites.dev/) and its [file-write API](https://docs.fly.io/sprites/api/2026-12-01/openapi.json), [E2B](https://e2b.dev/docs) and its [lifecycle](https://e2b.dev/docs/sandbox), [Modal](https://modal.com/docs/guide/sandbox) and its [filesystem API](https://modal.com/docs/guide/sandbox-files), plus the Platinum docs linked above.

## Spawn five users at once

Production run on 15 December 2026 (UTC), using `platinum-sdk` 0.8.0 and 1 vCPU / 512 MB RAM per sandbox, with all five creates concurrent.

To reproduce all five, use [tier t1 or higher](/docs/billing) (verified email and $5 paid), a positive organization credit balance, and at least 5 vCPU, 2.5 GiB RAM and 10 GB disk available in the pool. The free pool has only 4 vCPU. Install `platinum-sdk==0.8.0`; replace the token placeholder with a read from your server environment, not a literal secret.

```python
import concurrent.futures
from platinum import Platinum

client = Platinum(token="pt_live_…", api_url="https://api.platinum.dev")

USERS = ["alice", "bob", "carol", "dave", "erin"]

def spawn(user):
    sbx = client.sandboxes.create(name=f"demo-user-{user}", cpu=1, ram_mb=512,
                                  metadata={"user": user}, wait_for_running=True)
    sbx.files.write(f"/root/{user}.txt", f"{user}'s files\n".encode())
    r = sbx.sh("cat /proc/sys/kernel/random/boot_id; ls /root")
    return user, r.stdout.split(), sbx

with concurrent.futures.ThreadPoolExecutor(len(USERS)) as pool:
    rows = list(pool.map(spawn, USERS))

for user, (boot_id, *files), sbx in rows:
    print(f"{user:6} sandbox ran its first command | kernel boot {boot_id[:8]} | /root: {' '.join(files)}")
print("distinct kernels:", len({r[1][0] for r in rows}), "of", len(rows))
for *_, sbx in rows:
    sbx.delete()
```

```text
alice  sandbox ran its first command | kernel boot dd944dce | /root: alice.txt
bob    sandbox ran its first command | kernel boot 955fb5ca | /root: bob.txt
carol  sandbox ran its first command | kernel boot 295d141c | /root: carol.txt
dave   sandbox ran its first command | kernel boot 7ac33fe3 | /root: dave.txt
erin   sandbox ran its first command | kernel boot 90ed6137 | /root: erin.txt
distinct kernels: 5 of 5
```

If any worker fails, the quoted example skips its final deletion loop. Find `demo-user-` sandboxes in the [dashboard](https://www.platinum.dev/dashboard#sandboxes) and delete leftovers before retrying.

Look up the sandbox ID server-side using the authenticated user ID, rather than trusting a sandbox ID supplied by the caller. Restrict backend credentials with [API-key scopes](/docs/api-keys).
