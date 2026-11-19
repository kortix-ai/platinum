---
title: Fork a sandbox for every eval run
description: Prepare one sandbox, then fork it once per eval case. Each case starts from the same disk and cannot touch the others.
date: 2026-11-12
author: Platinum team
tags: [snapshots, evals, cli]
image: /brand/3d/platinum-3d-lattice-1920x1200.jpg
imageAlt: A platinum lattice of cubes on a dark field
---

This is a test fixture for the blog pages, not a published post. It exercises every element a real post uses:
sections, lists, a table, a quote, code in three languages, and a captioned figure.

## Prepare the parent once

Install the dependencies and the eval harness in one sandbox. Every fork starts from this disk, so do the slow
work here.

```bash
pt sandbox create -t pt-base --name eval-parent
pt sandbox exec $SBX 'pip install -r /work/requirements.txt'
```

## Fork per case

`fork` takes a snapshot and clones it in one call. The parent keeps running untouched.

```ts
const f = await sbx.fork();
const child = await client.sandboxes.connect(f.id);
await child.waitRunning();
```

```python
f = sbx.fork()
child = client.sandboxes.connect(f["id"])
child.wait_running()
```

> Each fork reserves the parent's full CPU, RAM, and disk. Capacity limits how far you can fan out.

![A platinum cube rendered in the site's voxel style](/brand/3d/platinum-3d-cube-1920x1200.jpg "Every fork starts from the parent's disk at the moment of the fork.")

## What each operation keeps

| Operation | You get | Use when |
|---|---|---|
| `snapshot` → `restore` | the sandbox rolled back to a point in time | checkpoints, undo |
| `clone` | a new sandbox from a snapshot | duplicate a prepared sandbox |
| `fork` | a new sandbox beside the running parent | branch a live sandbox |

### Things a fork does not carry

- Memory and running processes: the fork cold-boots from disk.
- Mounted volumes: detach them first, or `fork` answers `volume_busy`.
- `/tmp`: it does not survive.

Read [Snapshots](/docs/snapshots) for the full list.
