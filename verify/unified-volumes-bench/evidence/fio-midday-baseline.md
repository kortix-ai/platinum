# Raw device baseline — midday-hot-storage

Measured 2026-09-19 on an idle box, **after** the RAID1 initial resync completed
(resync was still running earlier; results taken during it would have been invalid).

- Host: midday-hot-storage, AMD EPYC 4345P 8c/16t, 60 GiB RAM
- Device under test: `/dev/md1` — Linux RAID1 across two ~1 TB NVMe, ext4, 933 G
- fio 3.36, `--direct=1`, `--size=4G`, `--runtime=30 --time_based`, single job
- Random profiles use `--ioengine=libaio` (the sync engine silently caps queue depth to 1)

| Profile | bs | qd | fsync | IOPS | MB/s | clat p50 | clat p99 |
|---|---|---|---|---|---|---|---|
| seq write | 1M | 1 | 0 | 908 | 908 | 1.09 ms | 2.93 ms |
| seq read | 1M | 1 | 0 | 1710 | 1710 | 0.59 ms | 0.65 ms |
| rand read | 4k | 16 | 0 | 203 495 | 795 | 73 µs | 144 µs |
| rand write | 4k | 16 | 0 | 206 666 | 807 | 59 µs | 208 µs |
| **rand write, fsync every op** | 4k | 1 | **1** | **270** | **1** | 23 µs | 35 µs |

## The one number that matters

**A durable 4k write costs ~3.7 ms on this hardware** (270 fsync'd IOPS).

Read the last row carefully: the 23 µs `clat` is the *submission* latency and
**excludes the fsync**, which fio accounts separately. The honest figure is the
throughput — 270 ops/s — which means each acknowledged-durable write takes about
3.7 ms end to end. The unsynced random-write row (206 666 IOPS, 59 µs) measures
bytes reaching the page cache, not durability, and the two must never be quoted
side by side.

That is a **765× gap between "written" and "durably written"** on the same device.
It is exactly the substitution that makes an async-local-ack look fast against a
synchronous remote durable write, and it is why every latency comparison in this
work is required to state its durability rung.

## What this does NOT tell you

These are raw-device numbers. They are **not** comparable to any end-to-end
Volumes result and must be reported in a separate section. An end-to-end write
additionally pays the JuiceFS metadata round trip (~1.4 ms RTT to managed
Postgres, several transactions per small file), chunking, and the object PUT.

Object-store latency to Scaleway S3, cross-host visibility, and end-to-end
volume write latency are all **NOT MEASURED** here.
