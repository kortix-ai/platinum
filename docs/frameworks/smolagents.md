---
title: smolagents
description: Run the Python a smolagents CodeAgent writes in a Platinum sandbox.
---

`PlatinumExecutor` is a smolagents code executor: a `CodeAgent` runs each step of its Python in a Platinum sandbox instead of on your machine.

## Install

```bash
pip install 'platinum-sdk[smolagents]'
```

## Run an agent

```python
from smolagents import CodeAgent, InferenceClientModel
from platinum.smolagents import PlatinumExecutor

with CodeAgent(tools=[], model=InferenceClientModel(), executor=PlatinumExecutor()) as agent:
    agent.run("What is the 20th Fibonacci number?")
```

Leaving the `with` block deletes the sandbox.

## Keep state between steps

The code runs in one Python interpreter in the sandbox, so variables, imports and the agent's tools stay defined from one step to the next.

## Install packages

Pass the agent's extra imports. The ones the sandbox cannot import yet are installed with `pip` before the first step.

```python
executor = PlatinumExecutor(additional_imports=["numpy", "pandas"], cpu=2, ram_mb=4096)
```

smolagents' own tool code imports `numpy` and `pillow`, so they are installed at start too. A sandbox without internet access needs them built in.

```python
from platinum import Template

image = Template.from_python_image("3.12-slim").pip_install(["numpy", "pillow"])
executor = PlatinumExecutor(image=image, allow_internet_access=False)
```

## Errors and timeouts

| What happens | What the model sees |
| --- | --- |
| The code raises | The error, its traceback and the output before it |
| A step runs past `timeout` (30 s by default, up to 75 s) | That the step was interrupted. The interpreter keeps its state. |
| The interpreter exits | That earlier variables are gone. The tools are defined again. |
| A step still runs past its interrupt | That the next step did not run. The interpreter restarts with the tools defined again. |

A failure of Platinum itself, such as a missing key or a deleted sandbox, stops the run.

## Use a sandbox you already have

```python
from platinum import Platinum

sbx = Platinum().sandboxes.create(template="pt-base", wait_for_running=True)
executor = PlatinumExecutor(sandbox=sbx)
```

The executor leaves a sandbox you pass in running.

## See also

- [Templates](../templates.md), to boot with your packages already installed
- [Commands and code](../exec.md)
- [Python SDK](../sdk/python.md)
