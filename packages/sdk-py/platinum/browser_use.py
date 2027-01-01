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
  as ``browsers.create``), an ``Idempotency-Key``, a ``platinum_browser_use``
  metadata tag and a server-side lifetime cap (``max_duration_minutes``,
  default ``ttl_seconds`` plus 10 minutes). It mints a CDP URL that lives
  ``ttl_seconds`` with ``rotate=True``, which ends the create's own URL, waits
  until that URL answers (browser-use's daemon tries to connect once), prints
  the browser's dashboard link to stderr and returns a
  ``browser_use.Browser(cdp_url=...)`` for the agent.
- On exit, also when the agent raised or the task was cancelled, it stops
  browser-use's connection, then deletes the browser (``on_exit="delete"``,
  the default) or pauses it (``on_exit="pause"``). Before a pause it rotates
  the CDP URL once more, so no URL handed out earlier can wake the paused
  browser. The API rotates only a running browser: when the idle timeout or
  ``max_duration_minutes`` already paused it during the block, the earlier
  URLs stay valid until they expire (this run's ``ttl_seconds`` after it was
  minted), and the adapter logs a warning. ``save_profile=True`` saves the
  browser into ``profile_id`` first, and only when the block ended without an
  exception. ``save_require_origins`` (and ``save_min_cookies``) guard that
  save: a browser whose cookie jar is short of them (the agent signed out, or
  the session expired) is not saved, the profile keeps what it had, and the
  refusal (a ``ConflictError``, code ``profile_save_refused``) is raised
  after the delete or pause.
- When the enter fails or is cancelled, the browser is deleted whatever
  ``on_exit`` says, and never saved. A cancel while the create is still
  waiting waits for the create, then deletes what it made. A create whose
  answer never came (a read timeout) is found by its tag and deleted. When
  even that cleanup is cut short (a second Ctrl-C under ``asyncio.run``
  cancels every task), the lifetime cap ends the browser on the server.
- A browser started from a saved profile is created with
  ``cdp_access="restricted"`` unless ``cdp_access`` says otherwise. In
  browser-use 1.0 the model writes Python and raw CDP calls. A restricted
  browser refuses the calls that read the cookie jar (httpOnly cookies
  included) and site storage in bulk. The page's own script is not stopped:
  ``Runtime.evaluate`` still reads ``document.cookie`` (without httpOnly
  cookies) and ``localStorage``, and the agent can still set cookies. None of
  it holds against an agent that reaches a Platinum API key: browser-use runs
  the model's Python as your user, and that user can read your environment.

The CDP URL is a credential: it is never printed or logged here. Every
browser-use process that runs a new connection needs the URL to be valid, so
``ttl_seconds`` must cover the whole ``async with`` block.
``import platinum`` never imports this module or ``browser_use``.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import re
import secrets
import sys
import urllib.parse
from collections.abc import Mapping, Sequence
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

__all__ = ["CDP_READY_TIMEOUT_S", "DEFAULT_TTL_SECONDS", "METADATA_KEY", "PlatinumBrowser", "dashboard_url", "wait_for_cdp"]

logger = logging.getLogger(__name__)

#: Lifetime of the CDP URL the agent connects with, unless ``ttl_seconds`` says otherwise.
#: browser-use's ``Agent.run`` stops after 1700 s by default.
DEFAULT_TTL_SECONDS = 3600
_TTL_MIN, _TTL_MAX = 60, 86400  # what POST /v1/browsers/:id/cdp-url accepts
_DURATION_MIN, _DURATION_MAX = 1, 10080  # what POST /v1/browsers accepts as max_duration_minutes
# Minutes the default lifetime cap adds to ttl_seconds: the create and the exit run outside the URL's life.
_DURATION_GRACE_MIN = 10
_ON_EXIT = ("delete", "pause")
_CDP_ACCESS = ("full", "restricted")
#: The metadata key on every browser the adapter makes. Its value is the PlatinumBrowser's own ``tag``, so
#: ``browsers.list(metadata={METADATA_KEY: tag})`` finds a browser whose create never answered.
METADATA_KEY = "platinum_browser_use"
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


def _note(exc: BaseException, text: str) -> None:
    add = getattr(exc, "add_note", None)  # Python 3.11+, which browser-use needs
    if add is not None:
        add(text)


def _may_have_made(e: BaseException) -> bool:
    """Whether a create that raised ``e`` may have left a browser: no answer came (a timeout, a dropped
    connection, a cancel), or a server error did. A 4xx refused the create before anything was made."""
    status = e.status if isinstance(e, PlatinumError) else None
    return not status or status >= 500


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
    keeps it paused, billed for its disk only, to resume later. A failed or cancelled
    enter deletes it either way.
    ``save_profile=True`` saves the browser's cookies and localStorage into
    ``profile_id`` before that, only when the block ended without an exception.
    ``save_require_origins`` (http(s) origins such as ``"https://github.com"``) and
    ``save_min_cookies`` make that a guarded save: refused, with the profile left as it
    was, when the jar holds fewer than ``save_min_cookies`` (default 1) cookies for an origin.
    ``ttl_seconds``: lifetime of the CDP URL, 60 to 86400 (default 3600).
    ``max_duration_minutes``: the server pauses or deletes the browser once it has run
    this long in one go, 1 to 10080 (default ``ceil(ttl_seconds / 60) + 10``).
    ``on_expire``: what the server does then, ``"pause"`` or ``"delete"`` (default: as
    ``on_exit``).
    ``browser_options``: more ``browser_use.Browser`` options that work on a CDP URL,
    such as ``keep_alive`` or ``allowed_domains``.
    ``client``: an :class:`~platinum.aio.AsyncPlatinum` to use; otherwise one is made
    from ``token`` and ``api_url`` (or ``PT_TOKEN`` and ``PT_API_URL``) and closed on exit.

    After enter, ``id`` is the browser's id and ``info`` its create answer without the
    CDP URL. ``tag`` is the value of the browser's ``platinum_browser_use`` metadata.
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
        save_require_origins: Optional[Sequence[str]] = None,
        save_min_cookies: Optional[int] = None,
        ttl_seconds: int = DEFAULT_TTL_SECONDS,
        max_duration_minutes: Optional[int] = None,
        on_expire: Optional[str] = None,
        browser_options: Optional[Mapping[str, Any]] = None,
        client: Optional[AsyncPlatinum] = None,
        token: Optional[str] = None,
        api_url: Optional[str] = None,
    ) -> None:
        if on_exit not in _ON_EXIT:
            raise ValueError(f"on_exit must be 'delete' or 'pause', not {on_exit!r}")
        if on_expire is not None and on_expire not in _ON_EXIT:
            raise ValueError(f"on_expire must be 'delete' or 'pause', not {on_expire!r}")
        if cdp_access is not None and cdp_access not in _CDP_ACCESS:
            raise ValueError(f"cdp_access must be 'full' or 'restricted', not {cdp_access!r}")
        if not isinstance(save_profile, bool):
            raise TypeError(f"save_profile must be True or False, not {save_profile!r}")
        if save_profile and not profile_id:
            raise ValueError("save_profile=True needs profile_id: the saved profile to write the browser into")
        if (save_require_origins is not None or save_min_cookies is not None) and not save_profile:
            raise ValueError("save_require_origins and save_min_cookies guard the save of save_profile=True")
        if isinstance(save_require_origins, str):
            raise TypeError("save_require_origins is a list of origins, not one string")
        if isinstance(ttl_seconds, bool) or not isinstance(ttl_seconds, int) or not _TTL_MIN <= ttl_seconds <= _TTL_MAX:
            raise ValueError(f"ttl_seconds must be whole seconds from {_TTL_MIN} to {_TTL_MAX}, not {ttl_seconds!r}")
        if max_duration_minutes is None:
            max_duration_minutes = math.ceil(ttl_seconds / 60) + _DURATION_GRACE_MIN
        elif (isinstance(max_duration_minutes, bool) or not isinstance(max_duration_minutes, int)
              or not _DURATION_MIN <= max_duration_minutes <= _DURATION_MAX):
            raise ValueError(f"max_duration_minutes must be whole minutes from {_DURATION_MIN} to {_DURATION_MAX}, "
                             f"not {max_duration_minutes!r}")
        options = dict(browser_options or {})
        if "cdp_url" in options:
            raise ValueError("browser_options cannot set cdp_url: PlatinumBrowser mints it")
        if client is not None and (token is not None or api_url is not None):
            raise ValueError("pass client=... or token/api_url, not both")
        # A signed-in profile is the case where an exported cookie is a stolen session. (Once #3930 lands, the
        # server also forces restricted CDP for a sealed profile's browser, whatever is sent here.)
        self.cdp_access: Optional[str] = cdp_access if cdp_access is not None else ("restricted" if profile_id else None)
        self.max_duration_minutes: int = max_duration_minutes
        self.on_expire: str = on_expire or on_exit
        #: This instance's own value of the METADATA_KEY tag, also the root of its Idempotency-Key.
        self.tag = secrets.token_hex(12)
        self._create: dict[str, Any] = {
            "name": name, "profile_id": profile_id, "headful": headful, "proxy": proxy,
            "fingerprint": fingerprint, "region": region, "idle_timeout_minutes": idle_timeout_minutes,
            "cdp_access": self.cdp_access, "web_bot_auth": web_bot_auth,
            "max_duration_minutes": self.max_duration_minutes, "on_expire": self.on_expire,
            "metadata": {METADATA_KEY: self.tag}, "idempotency_key": f"platinum-browser-use-{self.tag}",
        }
        self.profile_id = profile_id
        self.on_exit = on_exit
        self.save_profile = save_profile
        self.save_require_origins: Optional[list[str]] = list(save_require_origins) if save_require_origins is not None else None
        self.save_min_cookies = save_min_cookies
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
        self._entered = False  # __aenter__ ran
        self._began = False  # __aenter__ returned: the block runs
        self._closed = False
        self._create_task: Optional[asyncio.Future[dict[str, Any]]] = None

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
            # Shielded: a cancel that comes while the server is still making the browser leaves the create
            # running, and the cleanup waits for it to delete what it made.
            self._create_task = asyncio.ensure_future(client.browsers.create(**self._create))
            browser_id = self._took(await asyncio.shield(self._create_task))
            # rotate=True ends the create's own 1-hour URL: the agent's URL is the browser's only one.
            minted = await client.browsers.cdp_url(browser_id, ttl_seconds=self.ttl_seconds, rotate=True)
            self.cdp_ready_s = await wait_for_cdp(minted["cdp_url"])
            self.browser = Browser(cdp_url=minted["cdp_url"], **self._options)
            try:
                print(f"Platinum browser {self.id}: {dashboard_url(client.api_url)}", file=sys.stderr, flush=True)
            except (OSError, ValueError):  # a closed or broken stderr must not end the run
                pass
        except BaseException as e:
            await self._close(e)
            raise
        self._began = True
        return self.browser

    async def __aexit__(self, exc_type: Optional[type[BaseException]], exc: Optional[BaseException],
                        tb: Optional[TracebackType]) -> None:
        await self._close(exc)

    def _took(self, made: dict[str, Any]) -> str:
        self.id = str(made["id"])
        self.info = {k: v for k, v in made.items() if k not in ("cdp_url", "cdp_url_expires_at")}
        return self.id

    async def _close(self, exc: Optional[BaseException]) -> None:
        """Stop browser-use's connection, then save, delete or pause as asked, once. A cancel that
        arrives meanwhile waits for it, then is raised, so a cancelled task still ends what it
        started. Every failure here is logged and noted on the exception that leaves; with none,
        the first failure is raised."""
        if self._closed:
            return
        self._closed = True
        task = asyncio.ensure_future(self._finish(exc))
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
        notes = [f"PlatinumBrowser cleanup of {self.id or 'its browser'}: {type(e).__name__}: {_redact(str(e))}"
                 for e in errors]
        for note in notes:
            logger.warning("%s", note)
        if cancelled:
            leaving: BaseException = exc if isinstance(exc, asyncio.CancelledError) else asyncio.CancelledError()
        elif exc is not None:
            leaving = exc
        elif errors:
            for note in notes[1:]:
                _note(errors[0], note)
            raise errors[0]
        else:
            return
        for note in notes:
            _note(leaving, note)
        if cancelled:
            raise leaving

    async def _finish(self, exc: Optional[BaseException]) -> list[BaseException]:
        errors: list[BaseException] = []
        if self.browser is not None:
            try:
                await self.browser.stop()  # browser-use's daemon only; the remote browser keeps running
            except Exception as e:  # noqa: BLE001 - the Platinum side must still be cleaned up
                logger.debug("browser-use stop: %s", _redact(str(e)))
        client = self.client
        if self.id is None and self._create_task is not None:
            try:
                self._took(await self._create_task)  # a cancel came while the create was still waiting
            except (Exception, asyncio.CancelledError) as e:  # noqa: BLE001 - the enter raises its own error
                if _may_have_made(e):
                    await self._delete_tagged(client, errors)
                return errors
        if self.id is None:
            return errors
        if not self._began:
            # The enter failed: nobody got this browser to resume, and no agent ran on it.
            await self._delete(client, self.id, errors)
            return errors
        if exc is None and self.save_profile and self.profile_id:
            # Only after a block that ended cleanly: a restricted agent can still set cookies (Network.setCookie,
            # document.cookie), so a run that failed or was cancelled never writes the profile.
            try:
                await client.browsers.save_profile(self.id, self.profile_id, require_origins=self.save_require_origins,
                                                   min_cookies=self.save_min_cookies)
            except Exception as e:  # noqa: BLE001 - still delete or pause
                errors.append(e)
        if self.on_exit == "pause":
            await self._pause(client, self.id, errors)
        else:
            await self._delete(client, self.id, errors)
        return errors

    async def _delete_tagged(self, client: AsyncPlatinum, errors: list[BaseException]) -> None:
        """Delete the browsers that carry this instance's tag: what a create whose answer never came
        made. A create the server had not recorded yet is not listed; its lifetime cap ends it."""
        try:
            rows = (await client.browsers.list(metadata={METADATA_KEY: self.tag})).get("rows") or []
        except Exception as e:  # noqa: BLE001
            errors.append(e)
            return
        for row in rows:
            if isinstance(row, dict) and row.get("id"):
                self.id = self.id or str(row["id"])
                await self._delete(client, str(row["id"]), errors)

    @staticmethod
    async def _delete(client: AsyncPlatinum, browser_id: str, errors: list[BaseException]) -> None:
        try:
            await client.browsers.delete(browser_id)
        except NotFoundError:
            pass  # already gone
        except Exception as e:  # noqa: BLE001
            errors.append(e)

    async def _pause(self, client: AsyncPlatinum, browser_id: str, errors: list[BaseException]) -> None:
        """Rotate the CDP URL, then pause. Connecting to a paused browser's URL wakes it, and a
        rotation ends every earlier URL and open socket; the URL it mints is dropped unread.

        The API rotates only a running browser (409 ``browser_not_running``). A browser that its
        idle timeout or its ``max_duration_minutes`` already paused during the block counts as
        paused, but its earlier URLs stay valid until they expire: logged as a warning, not raised."""
        try:
            await client.browsers.cdp_url(browser_id, ttl_seconds=_TTL_MIN, rotate=True)
        except NotFoundError:
            return  # already gone
        except ConflictError as e:
            try:
                status = (await client.browsers.get(browser_id)).get("status")
            except NotFoundError:
                return
            except Exception as e2:  # noqa: BLE001 - still pause
                errors.append(e2)
                status = None
            if status in ("paused", "pausing"):
                logger.warning(
                    "PlatinumBrowser %s was already %s, so its CDP URL could not be rotated: the URLs handed out "
                    "earlier stay valid until they expire (this run's %d s after it was minted), and connecting to one "
                    "wakes the browser", browser_id, status, self.ttl_seconds)
                return
            if status is not None:
                errors.append(e)
        except Exception as e:  # noqa: BLE001 - still pause
            errors.append(e)
        try:
            await client.browsers.pause(browser_id)
        except NotFoundError:
            pass
        except ConflictError as e:
            try:
                if (await client.browsers.get(browser_id)).get("status") not in ("paused", "pausing"):
                    errors.append(e)
            except Exception as e2:  # noqa: BLE001
                errors.append(e2)
        except Exception as e:  # noqa: BLE001
            errors.append(e)
