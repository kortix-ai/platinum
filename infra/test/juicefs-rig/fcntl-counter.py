#!/usr/bin/env python3
"""Increment a counter under POSIX fcntl(F_SETLK), not BSD flock(2)."""
import fcntl
import os
import sys

path = sys.argv[1]
iterations = int(sys.argv[2])
for _ in range(iterations):
    with open(path, "r+", encoding="ascii") as handle:
        fcntl.lockf(handle, fcntl.LOCK_EX)
        try:
            current = int(handle.read() or "0")
            handle.seek(0)
            handle.truncate()
            handle.write(str(current + 1))
            handle.flush()
            os.fsync(handle.fileno())
        finally:
            fcntl.lockf(handle, fcntl.LOCK_UN)
