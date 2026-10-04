# Sync latency probe: a writer drops ROOT/lat/<me>-<n> holding its write time
# every second (alternately with and without fsync); every watcher polls the folder and logs when each name first
# shows up. Latency = seen - written (guest clocks; kvm-clock keeps them close).
#   python3 lat.py <root> <me> <seconds> <write 0|1>
import json, os, sys, time

root, me, dur, write = sys.argv[1], sys.argv[2], float(sys.argv[3]), sys.argv[4] == "1"
d = os.path.join(root, "lat")
if write:
    os.makedirs(d, exist_ok=True)
seen, log = set(), open("/tmp/tt-lat.jsonl", "a")
end, n, nxt = time.time() + dur, 0, 0
while time.time() < end and not os.path.exists("/tmp/tt.stop"):
    now = time.time()
    if write and now >= nxt:
        n += 1
        # Odd writes fsync (an editor's save), even ones do not (a plain
        # write that waits for the background commit).
        sync = n % 2 == 1
        p = os.path.join(d, "%s-%d-%s" % (me, n, "f" if sync else "n"))
        t = p + ".tmp"
        with open(t, "w") as f:
            f.write("%.6f" % time.time())
            if sync:
                f.flush()
                os.fsync(f.fileno())
        os.replace(t, p)
        nxt = now + 1
    try:
        names = os.listdir(d)
    except FileNotFoundError:
        names = []
    for name in names:
        if name in seen or name.endswith(".tmp") or name.startswith(me + "-"):
            continue
        seen.add(name)
        try:
            w = float(open(os.path.join(d, name)).read() or "nan")
        except (OSError, ValueError):
            seen.discard(name)
            continue
        log.write(json.dumps({"name": name, "ms": round((time.time() - w) * 1000), "w": w}) + "\n")
        log.flush()
    time.sleep(0.05)
open("/tmp/tt-lat.done", "w").write(str(n))
