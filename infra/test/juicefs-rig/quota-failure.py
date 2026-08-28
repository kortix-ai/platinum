#!/usr/bin/env python3
"""Require a JuiceFS write/create to fail with EDQUOT or ENOSPC."""
import errno
import os
import sys

target = sys.argv[1]
kind = sys.argv[2]
try:
    if kind == "bytes":
        with open(target, "wb", buffering=0) as handle:
            for _ in range(16):
                handle.write(b"x" * (1024 * 1024))
                handle.flush()
                os.fsync(handle.fileno())
    elif kind == "inodes":
        for index in range(1, 257):
            os.mkdir(f"{target}-{index}")
    else:
        raise SystemExit("unknown quota test kind")
except OSError as exc:
    if exc.errno in (errno.EDQUOT, errno.ENOSPC):
        print(errno.errorcode[exc.errno])
        raise SystemExit(0)
    print(errno.errorcode.get(exc.errno, str(exc.errno)), file=sys.stderr)
    raise SystemExit(2)
else:
    print("quota operation unexpectedly succeeded", file=sys.stderr)
    raise SystemExit(1)
