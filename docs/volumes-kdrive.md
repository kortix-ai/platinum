---
icon: Folders
title: "Example: a versioned drive"
description: How KDRIVE builds a drive with full history on volumes.
---

[KDRIVE](https://kdrive.platinum.dev) is a cloud drive built on volumes. Each drive is one volume, and every change is a version.

## Map drive features to volume calls

| Drive feature | Volume call |
|---|---|
| Open a drive | `open("vx-<id>")`, created on first use |
| Upload, move, delete | one commit per action |
| Browse the drive as it was | reads with `at` |
| Version list | `history` |
| Checkpoints and pinned links | `tag` (`cp-<id>`, `ln-<id>`) |
| Restore a drive | `restore` |
| Duplicate a drive | `fork` |

## Record who changed what

Commits don't store paths or authors. KDRIVE keeps its own change log in Postgres, one row per action, with the commit id.

## See also

- **[Volumes](volumes.md)**: every call used on this page
- **[KDRIVE](https://kdrive.platinum.dev)**: the drive itself
