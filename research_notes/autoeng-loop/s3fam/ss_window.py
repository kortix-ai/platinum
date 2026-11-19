#!/usr/bin/env python3
# Read-only TCP sampler: polls `ss -tin` (no -p) every STEP seconds for DUR seconds and
# reports, per peer group (family + /64 or /24 + port), the window delta of
# data_segs_out, retrans (total), bytes_sent, bytes_retrans, bytes_received.
# Usage: ss_window.py DUR STEP
import re, subprocess, sys, time, ipaddress, collections

dur = float(sys.argv[1]) if len(sys.argv) > 1 else 60
step = float(sys.argv[2]) if len(sys.argv) > 2 else 2
want_ports = None  # all

def sample():
    out = subprocess.run(["ss", "-tinH", "state", "established"], capture_output=True, text=True, timeout=20).stdout
    lines = out.splitlines()
    socks = {}
    cur = None
    for ln in lines:
        if not ln.startswith("\t") and not ln.startswith(" "):
            parts = ln.split()
            # state filter drops the State column: Recv-Q Send-Q Local Peer
            if len(parts) >= 4:
                cur = (parts[2], parts[3])
            else:
                cur = None
            continue
        if cur is None:
            continue
        d = {}
        for k in ("bytes_sent", "bytes_retrans", "bytes_received", "data_segs_out", "segs_out", "lost"):
            m = re.search(r"\b" + k + r":(\d+)", ln)
            if m:
                d[k] = int(m.group(1))
        m = re.search(r"\bretrans:(\d+)/(\d+)", ln)
        d["retrans"] = int(m.group(2)) if m else 0
        m = re.search(r"\brtt:([\d.]+)/", ln)
        d["rtt"] = float(m.group(1)) if m else 0.0
        m = re.search(r"\bmss:(\d+)", ln)
        d["mss"] = int(m.group(1)) if m else 0
        m = re.search(r"\bpmtu:(\d+)", ln)
        d["pmtu"] = int(m.group(1)) if m else 0
        socks[cur] = d
        cur = None
    return socks

def group(peer):
    host, _, port = peer.rpartition(":")
    host = host.strip("[]")
    if host.startswith("::ffff:"):
        host = host[7:]
    try:
        ip = ipaddress.ip_address(host.split("%")[0])
    except ValueError:
        return ("?", peer)
    if ip.version == 6:
        net = ipaddress.ip_network(str(ip) + "/64", strict=False)
        return ("v6", f"{net}:{port}")
    if ip.is_private:
        return ("v4priv", f"{ipaddress.ip_network(str(ip) + '/24', strict=False)}:{port}")
    return ("v4", f"{ipaddress.ip_network(str(ip) + '/24', strict=False)}:{port}")

first = {}
last = {}
t0 = time.time()
while True:
    s = sample()
    for k, v in s.items():
        if k not in first:
            first[k] = v if time.time() - t0 < step / 2 else {kk: 0 for kk in v}
        last[k] = v
    if time.time() - t0 >= dur:
        break
    time.sleep(step)

agg = collections.defaultdict(lambda: collections.Counter())
meta = collections.defaultdict(lambda: {"rtt": [], "mss": set(), "pmtu": set()})
for k, v in last.items():
    f = first[k]
    g = group(k[1])
    c = agg[g]
    c["socks"] += 1
    for kk in ("data_segs_out", "retrans", "bytes_sent", "bytes_retrans", "bytes_received", "segs_out"):
        c[kk] += max(0, v.get(kk, 0) - f.get(kk, 0))
    meta[g]["rtt"].append(v["rtt"])
    meta[g]["mss"].add(v["mss"])
    meta[g]["pmtu"].add(v["pmtu"])

fam = collections.defaultdict(collections.Counter)
print(f"window {dur:.0f}s step {step:.0f}s")
print(f"{'fam':7} {'peer':38} {'socks':>5} {'segs_out':>9} {'retr':>6} {'retr%':>6} {'MB_out':>8} {'MB_in':>8} {'rtt_ms':>7} mss/pmtu")
for g, c in sorted(agg.items(), key=lambda x: -x[1]["data_segs_out"]):
    if c["data_segs_out"] < 50 and c["bytes_received"] < 1e6:
        continue
    pct = 100.0 * c["retrans"] / c["data_segs_out"] if c["data_segs_out"] else 0
    rtts = sorted(meta[g]["rtt"])
    print(f"{g[0]:7} {g[1]:38} {c['socks']:5d} {c['data_segs_out']:9d} {c['retrans']:6d} {pct:6.2f} {c['bytes_sent']/1e6:8.1f} {c['bytes_received']/1e6:8.1f} {rtts[len(rtts)//2]:7.2f} {sorted(meta[g]['mss'])}/{sorted(meta[g]['pmtu'])}")
for g, c in agg.items():
    fam[g[0]] += c
print("-- by family")
for f, c in fam.items():
    pct = 100.0 * c["retrans"] / c["data_segs_out"] if c["data_segs_out"] else 0
    print(f"{f:7} socks={c['socks']} segs_out={c['data_segs_out']} retrans={c['retrans']} retr%={pct:.2f} MB_out={c['bytes_sent']/1e6:.1f} MB_in={c['bytes_received']/1e6:.1f}")
