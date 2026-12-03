"""Platinum browsers for browser-use 1.0 (``browser_use``).

Run a browser-use agent on a Platinum browser::

    pip install "platinum-sdk[browser-use]"

    from browser_use import Agent
    from platinum.browser_use import PlatinumBrowser

    async with PlatinumBrowser(headful=True) as browser:          # PT_TOKEN / PT_API_URL
        result = await Agent("Find the opening hours of ...", browser=browser).run()

browser-use drives any Chrome DevTools Protocol endpoint through
``browser_use.Browser(cdp_url=...)``, but on such a browser it only stops its
own connection: it never ends the remote browser. :class:`PlatinumBrowser`
owns the Platinum side of the run:

- On enter it creates the Platinum browser with the options given (the same
  as ``browsers.create``), mints a CDP URL that lives ``ttl_seconds``, waits
  until that URL answers (browser-use's daemon tries to connect once), prints
  the browser's dashboard link to stderr and returns a
  ``browser_use.Browser(cdp_url=...)`` for the agent.
- On exit, also when the agent raised or the task was cancelled, it stops
  browser-use's connection, saves the browser into ``profile_id`` when
  ``save_profile`` is set, then deletes the browser (``on_exit="delete"``,
  the default) or pauses it (``on_exit="pause"``).
- A browser started from a saved profile is created with
  ``cdp_access="restricted"`` unless ``cdp_access`` says otherwise. In
  browser-use 1.0 the model writes Python and raw CDP calls, and a restricted
  browser refuses the calls that export cookies and stored data.

The CDP URL is a credential: it is never printed or logged here. Every
browser-use process that runs a new connection needs the URL to be valid, so
``ttl_seconds`` must cover the whole ``async with`` block.
``import platinum`` never imports this module or ``browser_use``.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import sys
import urllib.parse
from collections.abc import Mapping
from types import TracebackType
from typing import Any, Optional, Union

try:
    import websockets
    from browser_use import Browser
except ImportError as _import_error:  # pragma: no cover - exercised only without the extra
    raise ImportError(
        "platinum.browser_use requires the optional `browser-use` dependency "
        "(Python 3.11+). Install it with: pip install 'platinum-sdk[browser-use]'"
    ) from _import_error

from . import ConflictError, NotFoundError, PlatinumError
from .aio import AsyncPlatinum

__all__ = ["CDP_READY_TIMEOUT_S", "DEFAULT_TTL_SECONDS", "PlatinumBrowser", "dashboard_url", "wait_for_cdp"]

logger = logging.getLogger(__name__)

#: Lifetime of the CDP URL the agent connects with, unless ``ttl_seconds`` says otherwise.
#: browser-use's ``Agent.run`` stops after 1700 s by default.
DEFAULT_TTL_SECONDS = 3600
_TTL_MIN, _TTL_MAX = 60, 86400  # what POST /v1/browsers/:id/cdp-url accepts
_ON_EXIT = ("delete", "pause")
_CDP_ACCESS = ("full", "restricted")
# The api label of an API host, with an optional lane: api.<dom>, api-<lane>.<dom>, <region>.api.<dom>.
_API_LABEL = re.compile(r"^api(?:-([a-z0-9-]+))?$", re.IGNORECASE)
#: Seconds the adapter waits for a new browser's CDP URL to answer before it hands the URL to browser-use.
#: browser-use's daemon makes one connection attempt with a 10 s opening handshake, and the first
#: connection to a just-created browser on Dev took longer than that (2026-12-03).
CDP_READY_TIMEOUT_S = 90.0
_HANDSHAKE_TIMEOUT_S = 30.0
# A CDP URL carries its credential in the query (wss://...?t=<token>).
_TOKEN = re.compile(r"([?&]t=)[^&\s'\"]+")


def _redact(text: str) -> str:
    return _TOKEN.sub(r"\1<redacted>", text)


async def wait_for_cdp(url: str, timeout: float = CDP_READY_TIMEOUT_S) -> float:
    """Until the CDP URL accepts a connection and answers ``Browser.getVersion``, trying again
    every second for up to ``timeout`` seconds. Returns the seconds it took. Raises
    :class:`~platinum.PlatinumError` (without the URL) when it never answers."""
    loop = asyncio.get_running_loop()
    start = loop.time()
    deadline = start + timeout
    last = "no attempt"
    while True:
        left = deadline - loop.time()
        if left <= 0:
            raise PlatinumError(0, None, f"the browser's CDP URL did not answer within {timeout:g} s: {_redact(last)}")
        try:
            async with websockets.connect(url, open_timeout=min(left, _HANDSHAKE_TIMEOUT_S), close_timeout=2,
                                          max_size=None, compression=None) as ws:
                await ws.send(json.dumps({"id": 1, "method": "Browser.getVersion"}))
                while True:  # events may arrive before the answer
                    msg = json.loads(await asyncio.wait_for(ws.recv(), max(deadline - loop.time(), 0.1)))
                    if isinstance(msg, dict) and msg.get("id") == 1:
                        return loop.time() - start
        except (OSError, asyncio.TimeoutError, websockets.exceptions.WebSocketException, ValueError) as e:
            last = f"{type(e).__name__}: {e}"
        await asyncio.sleep(min(1.0, max(deadline - loop.time(), 0.0)))


def dashboard_url(api_url: str) -> str:
    """The dashboard's Browsers tab for an API origin, as the CLI pairs them: ``api.<dom>`` ->
    ``<dom>``, ``api-<lane>.<dom>`` -> ``<lane>.<dom>``, ``<region>.api.<dom>`` -> ``<dom>``.
    ``PLATINUM_WEB_URL`` overrides it."""
    web = os.environ.get("PLATINUM_WEB_URL", "").strip().rstrip("/")
    if not web:
        u = urllib.parse.urlsplit(api_url.rstrip("/"))
        labels = (u.hostname or "").split(".")
        i = next((n for n, label in enumerate(labels) if _API_LABEL.match(label)), -1)
        if 0 <= i < len(labels) - 1:
            m = _API_LABEL.match(labels[i])
            lane = m.group(1) if m else None
            host = ".".join(([lane] if lane else []) + labels[i + 1:])
            netloc = host + (f":{u.port}" if u.port else "")
            web = urllib.parse.urlunsplit((u.scheme, netloc, "", "", ""))
        else:
            web = urllib.parse.urlunsplit((u.scheme, u.netloc, "", "", ""))
    return f"{web}/dashboard#browsers"


class PlatinumBrowser:
    """A Platinum browser for one browser-use session: ``async with`` it to get a
    ``browser_use.Browser``.

    ``name``, ``profile_id``, ``headful``, ``proxy``, ``fingerprint``, ``region``,
    ``idle_timeout_minutes``, ``cdp_access`` and ``web_bot_auth`` are passed to
    ``browsers.create`` as given (see the Browsers docs). ``cdp_access`` defaults to
    ``"restricted"`` when ``profile_id`` is set and to the API's ``"full"`` otherwise.

    ``on_exit``: ``"delete"`` (default) deletes the browser and its disk; ``"pause"``
    keeps it paused, billed for its disk only, to resume later.
    ``save_profile=True`` saves the browser's cookies and localStorage into
    ``profile_id`` before that.
    ``ttl_seconds``: lifetime of the CDP URL, 60 to 86400 (default 3600).
    ``browser_options``: more ``browser_use.Browser`` options that work on a CDP URL,
    such as ``keep_alive`` or ``allowed_domains``.
    ``client``: an :class:`~platinum.aio.AsyncPlatinum` to use; otherwise one is made
    from ``token`` and ``api_url`` (or ``PT_TOKEN`` and ``PT_API_URL``) and closed on exit.

    After enter, ``id`` is the browser's id and ``info`` its create answer without the
    CDP URL.
    """

    def __init__(
        self,
        *,
        name: Optional[str] = None,
        profile_id: Optional[str] = None,
        headful: Optional[bool] = None,
        proxy: Optional[dict[str, Any]] = None,
        fingerprint: Union[dict[str, Any], bool, None] = None,
        region: Optional[str] = None,
        idle_timeout_minutes: Optional[int] = None,
        cdp_access: Optional[str] = None,
        web_bot_auth: Optional[bool] = None,
        on_exit: str = "delete",
        save_profile: bool = False,
        ttl_seconds: int = DEFAULT_TTL_SECONDS,
        browser_options: Optional[Mapping[str, Any]] = None,
        client: Optional[AsyncPlatinum] = None,
        token: Optional[str] = None,
        api_url: Optional[str] = None,
    ) -> None:
        if on_exit not in _ON_EXIT:
            raise ValueError(f"on_exit must be 'delete' or 'pause', not {on_exit!r}")
        if cdp_access is not None and cdp_access not in _CDP_ACCESS:
            raise ValueError(f"cdp_access must be 'full' or 'restricted', not {cdp_access!r}")
        if not isinstance(save_profile, bool):
            raise TypeError(f"save_profile must be True or False, not {save_profile!r}")
        if save_profile and not profile_id:
            raise ValueError("save_profile=True needs profile_id: the saved profile to write the browser into")
        if isinstance(ttl_seconds, bool) or not isinstance(ttl_seconds, int) or not _TTL_MIN <= ttl_seconds <= _TTL_MAX:
            raise ValueError(f"ttl_seconds must be whole seconds from {_TTL_MIN} to {_TTL_MAX}, not {ttl_seconds!r}")
        options = dict(browser_options or {})
        if "cdp_url" in options:
            raise ValueError("browser_options cannot set cdp_url: PlatinumBrowser mints it")
        if client is not None and (token is not None or api_url is not None):
            raise ValueError("pass client=... or token/api_url, not both")
        # A signed-in profile is the case where an exported cookie is a stolen session.
        self.cdp_access: Optional[str] = cdp_access if cdp_access is not None else ("restricted" if profile_id else None)
        self._create: dict[str, Any] = {
            "name": name, "profile_id": profile_id, "headful": headful, "proxy": proxy,
            "fingerprint": fingerprint, "region": region, "idle_timeout_minutes": idle_timeout_minutes,
            "cdp_access": self.cdp_access, "web_bot_auth": web_bot_auth,
        }
        self.profile_id = profile_id
        self.on_exit = on_exit
        self.save_profile = save_profile
        self.ttl_seconds = ttl_seconds
        self._options = options
        self._client = client
        self._owns_client = client is None
        self._token, self._api_url = token, api_url
        self.id: Optional[str] = None
        self.info: dict[str, Any] = {}
        self.browser: Optional[Browser] = None
        #: Seconds the new browser's CDP URL took to answer.
        self.cdp_ready_s: Optional[float] = None
        self._entered = False

    def __repr__(self) -> str:  # never the CDP URL
        return f"PlatinumBrowser(id={self.id!r}, cdp_access={self.cdp_access or 'full'!r}, on_exit={self.on_exit!r})"

    @property
    def client(self) -> AsyncPlatinum:
        if self._client is None:
            self._client = AsyncPlatinum(token=self._token, api_url=self._api_url)
        return self._client

    async def __aenter__(self) -> Browser:
        if self._entered:
            raise RuntimeError("a PlatinumBrowser is entered once; make a new one for another browser")
        self._entered = True
        client = self.client
        try:
            made = await client.browsers.create(**self._create)
            self.id = str(made["id"])
            self.info = {k: v for k, v in made.items() if k not in ("cdp_url", "cdp_url_expires_at")}
            minted = await client.browsers.cdp_url(self.id, ttl_seconds=self.ttl_seconds)
            self.cdp_ready_s = await wait_for_cdp(minted["cdp_url"])
            self.browser = Browser(cdp_url=minted["cdp_url"], **self._options)
        except BaseException as e:
            await self._close(e)
            raise
        print(f"Platinum browser {self.id}: {dashboard_url(client.api_url)}", file=sys.stderr, flush=True)
        return self.browser

    async def __aexit__(self, exc_type: Optional[type[BaseException]], exc: Optional[BaseException],
                        tb: Optional[TracebackType]) -> None:
        await self._close(exc)

    async def _close(self, exc: Optional[BaseException]) -> None:
        """Stop browser-use's connection, save the profile when asked, then delete or pause the
        browser. A cancel that arrives meanwhile waits for it, then is raised, so a cancelled
        task still ends what it started. A failure here is raised when the block itself
        succeeded, and added to the block's exception otherwise."""
        task = asyncio.ensure_future(self._finish())
        cancelled = False
        while not task.done():
            try:
                await asyncio.shield(task)
            except asyncio.CancelledError:
                cancelled = True
        try:
            errors = task.result()
        finally:
            if self._owns_client and self._client is not None:
                client, self._client = self._client, None
                await client.aclose()
        if cancelled:
            raise asyncio.CancelledError
        if not errors:
            return
        if exc is None:
            raise errors[0]
        for e in errors:
            logger.warning("PlatinumBrowser %s: %s: %s", self.id, type(e).__name__, _redact(str(e)))
            if hasattr(exc, "add_note"):
                exc.add_note(f"PlatinumBrowser cleanup of {self.id}: {type(e).__name__}: {_redact(str(e))}")

    async def _finish(self) -> list[BaseException]:
        errors: list[BaseException] = []
        if self.browser is not None:
            try:
                await self.browser.stop()  # browser-use's daemon only; the remote browser keeps running
            except Exception as e:  # noqa: BLE001 - the Platinum side must still be cleaned up
                logger.debug("browser-use stop: %s", _redact(str(e)))
        if self.id is None:
            return errors
        client = self.client
        if self.save_profile and self.profile_id:
            try:
                await client.browsers.save_profile(self.id, self.profile_id)
            except Exception as e:  # noqa: BLE001 - still delete or pause
                errors.append(e)
        try:
            if self.on_exit == "pause":
                await self._pause(client, self.id)
            else:
                await client.browsers.delete(self.id)
        except NotFoundError:
            pass  # already gone
        except Exception as e:  # noqa: BLE001
            errors.append(e)
        return errors

    @staticmethod
    async def _pause(client: AsyncPlatinum, browser_id: str) -> None:
        """Pause, where a browser its idle timeout already paused counts as paused."""
        try:
            await client.browsers.pause(browser_id)
        except ConflictError:
            if (await client.browsers.get(browser_id)).get("status") not in ("paused", "pausing"):
                raise
