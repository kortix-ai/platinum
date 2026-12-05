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

## See also

- [Browsers](../browsers.md), for the options `PlatinumBrowser` takes
- [Python SDK](../sdk/python.md)
