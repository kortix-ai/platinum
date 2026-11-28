#!/usr/bin/env python3
"""Transparent TCP splice proxy for the Azure Storage relay.

nft REDIRECTs TCP arriving from the tunnel (ports 80/443) to this listener.
For each connection we read the original destination (SO_ORIGINAL_DST),
open our own connection to it and splice bytes both ways in the kernel.

Why terminate TCP here instead of just forwarding packets: the loss is on
the relay -> host leg, and Azure's senders run a loss-based congestion
control over the full end-to-end RTT. Splitting the connection lets the
relay send toward the host with BBR (set below and system-wide by
relay-setup.sh), which shrugs off that loss, while the Azure -> relay leg
is short and clean. TLS is untouched: we only move bytes.

Usage: splice-proxy.py LISTEN_ADDR PORT
A connection made directly to LISTEN_ADDR:PORT (original destination is
the listener itself) is closed at once; the host health check uses that.
"""
import fcntl
import os
import socket
import struct
import sys
import threading

SO_ORIGINAL_DST = 80
PIPE_SIZE = 1 << 20
MAX_CONNS = int(os.environ.get("AZR_PROXY_MAX_CONNS", "4096"))
CONNECT_TIMEOUT = float(os.environ.get("AZR_PROXY_CONNECT_TIMEOUT", "10"))
TOWARD_HOST_CC = os.environ.get("AZR_PROXY_CC", "bbr").encode()

slots = threading.BoundedSemaphore(MAX_CONNS)


def original_dst(sock):
    raw = sock.getsockopt(socket.SOL_IP, SO_ORIGINAL_DST, 16)
    port = struct.unpack("!H", raw[2:4])[0]
    return socket.inet_ntoa(raw[4:8]), port


def tune(sock, cc=None):
    sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
    if cc:
        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_CONGESTION, cc)
        except OSError:
            pass  # module not loaded: the system default applies


def pump(src, dst, done):
    r, w = os.pipe()
    try:
        try:
            fcntl.fcntl(w, fcntl.F_SETPIPE_SZ, PIPE_SIZE)
        except OSError:
            pass
        while True:
            n = os.splice(src.fileno(), w, PIPE_SIZE)
            if n == 0:
                break
            while n:
                n -= os.splice(r, dst.fileno(), n)
    except OSError:
        pass
    finally:
        os.close(r)
        os.close(w)
        try:
            dst.shutdown(socket.SHUT_WR)
        except OSError:
            pass
        done()


def connect_upstream(client, listen):
    """Return a connected upstream socket, or None (probe or failure)."""
    try:
        dst = original_dst(client)
        if dst == listen:
            return None  # health probe
        upstream = socket.create_connection(dst, timeout=CONNECT_TIMEOUT)
    except OSError:
        return None
    upstream.settimeout(None)
    tune(upstream)
    tune(client, TOWARD_HOST_CC)
    return upstream


def handle(client, listen):
    upstream = connect_upstream(client, listen)
    if upstream is None:
        client.close()
        slots.release()
        return
    left = [2]
    lock = threading.Lock()

    def done():
        with lock:
            left[0] -= 1
            if left[0]:
                return
        client.close()
        upstream.close()
        slots.release()

    threading.Thread(target=pump, args=(upstream, client, done), daemon=True).start()
    pump(client, upstream, done)


def main():
    if len(sys.argv) != 3:
        sys.exit("usage: splice-proxy.py LISTEN_ADDR PORT")
    listen = (sys.argv[1], int(sys.argv[2]))
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(listen)
    srv.listen(1024)
    print(f"splice-proxy listening on {listen[0]}:{listen[1]}", flush=True)
    while True:
        client, _ = srv.accept()
        if not slots.acquire(blocking=False):
            client.close()
            continue
        threading.Thread(target=handle, args=(client, listen), daemon=True).start()


if __name__ == "__main__":
    main()
