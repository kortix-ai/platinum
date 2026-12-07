---
title: browser-use
description: Run a browser-use agent on a Platinum browser.
---

`PlatinumBrowser` creates a Platinum browser and connects a browser-use agent to it. browser-use and its model stay in your process.

## Install

```bash
pip install 'platinum-sdk[browser-use]'
```

## Run an agent

```python
import asyncio
from browser_use import Agent
from platinum.browser_use import PlatinumBrowser

async def main():
    async with PlatinumBrowser(headful=True) as browser:
        agent = Agent("Find the opening hours of the Louvre.", llm="anthropic:claude-sonnet-5-5", browser=browser)
        result = await agent.run()
        print(result.final_result())

asyncio.run(main())
```

Leaving the block deletes the browser. Pass `on_exit="pause"` to pause it instead.

## Keep a signed-in profile

Start from a [saved profile](../browsers-profiles.md) with `profile_id`, and pass `save_profile=True` to save the browser back into it when the block ends without an error. Add `save_require_origins` (and `save_min_cookies`) to [guard that save](../browsers-profiles.md#guard-a-save): a browser that was signed out during the run is not saved, the profile keeps its login, and the refusal is raised after the browser is deleted or paused.

```python
async with PlatinumBrowser(profile_id="bpf_01...", save_profile=True,
                           save_require_origins=["https://accounts.example.com"], save_min_cookies=2) as browser:
    ...
```

## See also

- [Browsers](../browsers.md), for the options `PlatinumBrowser` takes
- [Python SDK](../sdk/python.md)
