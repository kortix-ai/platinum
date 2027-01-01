"""Collection for the live tests in this directory.

LangChain's standard suites define plain ``async def`` tests and run them with
pytest-asyncio in ``asyncio_mode=auto``. This hook gives those tests the
asyncio mark while they are collected here, so they run without switching the
whole session to auto mode and without overriding a standard test (the suite's
``test_no_overrides_DO_NOT_OVERRIDE`` fails on any override that is not an
xfail).
"""

from __future__ import annotations

import inspect
from typing import Any

import pytest


@pytest.hookimpl(tryfirst=True)
def pytest_pycollect_makeitem(collector: pytest.Collector, name: str, obj: Any) -> None:
    if not name.startswith("test_") or not inspect.iscoroutinefunction(obj):
        return
    if any(mark.name == "asyncio" for mark in getattr(obj, "pytestmark", [])):
        return
    # A module that runs its tests under anyio (Inspect's self-check) keeps them there.
    module_marks = getattr(getattr(collector, "module", None), "pytestmark", [])
    if any(mark.name == "anyio" for mark in (module_marks if isinstance(module_marks, list) else [module_marks])):
        return
    try:
        import pytest_asyncio  # noqa: F401
    except ImportError:
        return
    pytest.mark.asyncio(obj)
