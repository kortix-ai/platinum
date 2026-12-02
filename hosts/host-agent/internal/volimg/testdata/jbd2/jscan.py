#!/usr/bin/env python3
"""Walk the jbd2 log of an ext4 image (no checksums) and print where it is.

Usage: jscan.py IMAGE   prints one JSON object:
  first, last, maxlen   the log area [first, last) and the journal length
  start, seq, end_seq   where the log starts and the first tid not in it
  wraps                 whether the log passes the wrap point
  data                  [journal block, tid] of every logged data block
The wrap point is the kernel's: s_maxlen, less the fast-commit area when the
journal has one (fs/jbd2/journal.c). gen.sh uses it to pick its cuts.
"""
import json, struct, subprocess, sys

img = sys.argv[1]
bs = 4096
blocks = [int(b) for b in subprocess.run(["debugfs", "-R", "blocks <8>", img], capture_output=True, text=True, check=True).stdout.split()]
f = open(img, "rb")


def jblk(n):
    f.seek(blocks[n] * bs)
    return f.read(bs)


sb = jblk(0)
maxlen, first, seq, start = struct.unpack(">IIII", sb[16:32])
incompat = struct.unpack(">I", sb[40:44])[0]
nfc = struct.unpack(">I", sb[0x54:0x58])[0] or 256
last = maxlen - nfc if incompat & 0x20 else maxlen
tsz = 16 if incompat & 0x10 else (12 if incompat & 0x2 else 8)
out = {"first": first, "last": last, "maxlen": maxlen, "start": start, "seq": seq, "wraps": False, "data": []}


def wrap(b):
    if b >= last:
        out["wraps"] = True
        return b - (last - first)
    return b


blk = start
while start:
    h = jblk(blk)
    magic, typ, s = struct.unpack(">III", h[:12])
    if magic != 0xC03B3998 or s != seq:
        break
    blk = wrap(blk + 1)
    if typ == 1:
        off = 12
        while off + tsz <= bs - 4:
            flags = struct.unpack(">I", h[off + 4:off + 8])[0] if tsz == 16 else struct.unpack(">H", h[off + 6:off + 8])[0]
            out["data"].append([blk, seq])
            off += tsz + (0 if flags & 2 else 16)
            blk = wrap(blk + 1)
            if flags & 8:
                break
    elif typ == 2:
        seq += 1
    elif typ != 5:
        break
out["end_seq"] = seq
out["end_block"] = blk
print(json.dumps(out))
