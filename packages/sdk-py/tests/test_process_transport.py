"""Loopback HTTP/SSE parity with sdk-ts/test/process-transport.test.ts.

These use the real httpx transports, not MockTransport. They prove SDK framing
and bounded connection cleanup, not guest execution or live-fleet behavior.
"""

import asyncio
import socketserver
import threading
from contextlib import contextmanager
from urllib.parse import parse_qs, urlsplit

import pytest

from platinum import AsyncPlatinum, AsyncProcess, Platinum, Process

STDOUT = 'event: stdout\ndata: {"data":"AMOpCv8=","encoding":"base64","offset":5}\n\n'
STDERR = 'event: stderr\ndata: {"data":"d2Fybg0K","encoding":"base64","offset":6}\n\n'
EXIT = 'event: exit\ndata: {"exit_code":7,"stdout_offset":5,"stderr_offset":6}\n\n'


@contextmanager
def sse_server(newline):
    body = (": keepalive\n\n" + STDOUT + STDERR + EXIT).replace("\n", newline).encode()
    requests = []
    active = []
    errors = []

    class Handler(socketserver.BaseRequestHandler):
        def handle(self):
            active.append(self.request)
            try:
                # Failure guards only; completion is driven by socket/thread
                # events, never a sleep intended to guess when I/O is ready.
                self.request.settimeout(2)
                headers = b""
                while b"\r\n\r\n" not in headers:
                    part = self.request.recv(4096)
                    if not part:
                        raise AssertionError("SDK closed before sending HTTP headers")
                    headers += part
                    assert len(headers) < 16_384
                requests.append(headers.split(b"\r\n")[0].decode())
                self.request.sendall(
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n"
                    + f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode()
                    + body
                )
            except Exception as error:
                errors.append(error)
            finally:
                active.remove(self.request)

    with socketserver.TCPServer(("127.0.0.1", 0), Handler) as server:
        server.timeout = 2
        thread = threading.Thread(target=server.handle_request, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_address[1]}"
        finally:
            thread.join(timeout=3)
            assert not thread.is_alive(), "owned HTTP fixture did not finish"
            assert active == []
            assert errors == []
        assert len(requests) == 1
        method, target, _ = requests[0].split(" ")
        url = urlsplit(target)
        assert method == "GET"
        assert url.path == "/v1/sandboxes/sbx_fixture/processes/p_fixture/stream"
        assert parse_qs(url.query)["encoding"] == ["base64"]


def assert_complete(events):
    assert [event.type for event in events] == ["stdout", "stderr", "exit"]
    out, err, exit_event = events
    # Independent oracle; never decode the fixture's own SSE to get expectations.
    assert out.data.hex() == "00c3a90aff"
    assert err.data.hex() == "7761726e0d0a"
    assert out.offset == 5
    assert err.offset == 6
    assert exit_event.exit_code == 7
    assert exit_event.stdout_offset == 5
    assert exit_event.stderr_offset == 6


@pytest.mark.parametrize("newline", ["\n", "\r\n", "\r"], ids=["LF", "CRLF", "CR"])
@pytest.mark.parametrize("asynchronous", [False, True], ids=["sync", "async"])
def test_process_stream_transport(newline, asynchronous):
    with sse_server(newline) as url:
        if asynchronous:
            async def consume():
                async with AsyncPlatinum(token="fixture-only", api_url=url, timeout=2) as client:
                    process = AsyncProcess(client, "sbx_fixture", {"handle": "p_fixture"})
                    events = [event async for event in process.stream(encoding="base64", max_seconds=1, max_reconnects=0)]
                    assert_complete(events)

            asyncio.run(asyncio.wait_for(consume(), timeout=3))
        else:
            with Platinum(token="fixture-only", api_url=url, timeout=2) as client:
                process = Process(client, "sbx_fixture", {"handle": "p_fixture"})
                assert_complete(list(process.stream(encoding="base64", max_seconds=1, max_reconnects=0)))
