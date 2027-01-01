---
title: Stop keeps the running processes
description: A stopped sandbox bills only its disk. Start resumes it with its memory and processes where they were.
date: 2026-10-30
author: Platinum team
tags: [sandboxes, billing]
---

This is a test fixture for the blog pages, not a published post.

## Stop and start

```bash
pt sandbox stop $SBX
pt sandbox start $SBX
```

Stop keeps memory and running processes where it can. A stopped sandbox bills only its disk.
