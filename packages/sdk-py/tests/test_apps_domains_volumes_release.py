"""Custom domains, volumes and the release command of an app."""
from typing import Any, Callable, Dict, List, Optional, Tuple

import httpx
import pytest

from platinum import AppDeploymentNotLiveError, ServerError, ValidationError
from test_apps import Seen, _both, _recorder

VOLUMES = {"/data": "cache", "/ref": {"volume": "ref", "read_only": True}}
CMD = ["npm", "run", "migrate"]
CALLS: List[Tuple[Callable[[Any], Any], str, str, Optional[Any]]] = [
    (lambda a: a.create(slug="web", port=80, volumes=VOLUMES, release_cmd=CMD), "POST", "/v1/apps",
     {"slug": "web", "port": 80, "volumes": VOLUMES, "release_cmd": CMD}),
    # Left out is not sent, {} is sent, None clears.
    (lambda a: a.update("app_1", port=80), "PATCH", "/v1/apps/app_1", {"port": 80}),
    (lambda a: a.update("app_1", volumes={}, release_cmd=CMD), "PATCH", "/v1/apps/app_1",
     {"volumes": {}, "release_cmd": CMD}),
    (lambda a: a.update("app_1", volumes=None, release_cmd=None), "PATCH", "/v1/apps/app_1",
     {"volumes": None, "release_cmd": None}),
    (lambda a: a.domains.list("app_1"), "GET", "/v1/apps/app_1/domains", None),
    (lambda a: a.domains.add("app_1", "api.example.com"), "POST", "/v1/apps/app_1/domains",
     {"hostname": "api.example.com"}),
    (lambda a: a.domains.verify("app_1", "dom_3"), "POST", "/v1/apps/app_1/domains/dom_3/verify", None),
    (lambda a: a.domains.remove("app_1", "dom_3"), "DELETE", "/v1/apps/app_1/domains/dom_3", None),
]


@pytest.mark.parametrize("call,method,path,body", CALLS)
def test_each_call_sends_its_route_sync_and_async(call: Callable[[Any], Any], method: str, path: str,
                                                  body: Optional[Any]) -> None:
    seen: Seen = []
    assert _both(call, _recorder(seen)) == [{"ok": True}] * 2
    assert seen == [(method, path, {}, body)] * 2


@pytest.mark.parametrize("call", [
    lambda a: a.create(slug="web", port=80, release_cmd="npm run migrate"),
    lambda a: a.update("app_1", release_cmd="npm run migrate"),
    lambda a: a.domains.verify("app_1", "dom?x"),
    lambda a: a.domains.remove("app_1", ""),
])
def test_a_shell_line_or_a_bad_id_is_refused_before_any_request(call: Callable[[Any], Any]) -> None:
    seen: Seen = []
    assert all(isinstance(r, ValidationError) for r in _both(call, _recorder(seen)))
    assert seen == []


@pytest.mark.parametrize("call", [
    lambda a: a.domains.add("app_1", "api.example.com"),
    lambda a: a.domains.verify("app_1", "dom_3"),
    lambda a: a.domains.remove("app_1", "dom_3"),
])
def test_a_domain_change_is_sent_once(call: Callable[[Any], Any]) -> None:
    seen: Seen = []
    timeout = {"error": "DNS did not answer", "code": "dns_timeout"}
    assert all(isinstance(r, ServerError) and r.code == "dns_timeout" for r in _both(call, _recorder(seen, 503, timeout)))
    assert len(seen) == 2


def test_a_waited_release_says_its_command_may_have_run() -> None:
    failed: Dict[str, Any] = {"deployment": {"id": "dep_9", "seq": 9, "status": "failed", "error": "migration failed",
                                             "release_cmd_may_have_run": True}}
    for r in _both(lambda a: a.deploy("app_1", wait_for_live=True), lambda req: httpx.Response(502, json=failed)):
        assert isinstance(r, AppDeploymentNotLiveError) and r.deployment and r.deployment["release_cmd_may_have_run"]
