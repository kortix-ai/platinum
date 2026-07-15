# Serve HTTP from inside a sandbox and reach it from the outside.
# The expose happens in the create call itself — spawn → public URL in one round-trip.
#
# Two guest facts this example depends on (both true for the default pt-base image):
#   1. Processes left running when an exec call returns are reaped — daemonize
#      with `setsid` (and detach stdio) if a server must outlive the exec.
#   2. `nc` is a portable fallback when a template lacks an HTTP server.
#
#   pip install platinum-sdk        (from source: pip install -e packages/sdk-py)
#   PT_API_URL=… PT_TOKEN=… python packages/sdk-py/examples/02_expose_service.py

import time

import httpx
from platinum import Platinum

dn = Platinum()  # PT_TOKEN / PT_API_URL from env

sbx = dn.sandboxes.create(
    template="pt-base",
    expose=[{"port": 8000, "public": True}],
    wait_for_running=True,
)
url = sbx.exposed_url(8000)
print(f"created {sbx.id} -> {url}")

BODY = "hello from a microVM\n"
SERVER = (
    "setsid sh -c 'while true; do "
    f'printf "HTTP/1.1 200 OK\\r\\nContent-Length: {len(BODY)}\\r\\nConnection: close\\r\\n\\r\\n{BODY.strip()}\\n"'
    " | nc -l -p 8000; done' >/dev/null 2>&1 < /dev/null & sleep 1; echo server up"
)

try:
    print(sbx.sh(SERVER).check().stdout.strip())

    # Brief retry: the very first connection can race the listener coming up.
    for attempt in range(1, 6):
        try:
            r = httpx.get(url, timeout=5.0)
            print("GET", r.status_code, "->", r.text.strip())
            break
        except httpx.TransportError:
            if attempt == 5:
                raise
            time.sleep(1)
finally:
    sbx.delete()
    print("deleted")
