# Hash a mounted tree. Prints a summary; the full manifest goes to
# /tmp/tt-manifest.json.
#   python3 manifest.py tree <root> [sub]       -> {"n","digest","top":{dir:digest},"repl":[...],"conflicts":[...]}
#   python3 manifest.py model <root> <me>       -> writer <me>'s tree against its /tmp/tt-model.json
#   python3 manifest.py get <path>              -> the manifest entry lines under <path> (debugging)
import hashlib, json, os, stat, sys


def walk(base):
    out = {}
    for dp, dns, fns in os.walk(base):
        dns.sort()
        for name in dns + sorted(fns):
            p = os.path.join(dp, name)
            rel = os.path.relpath(p, base)
            if rel == "lost+found" or rel.startswith("lost+found/"):
                continue
            try:
                st = os.lstat(p)
                if stat.S_ISLNK(st.st_mode):
                    out[rel] = ["l", os.readlink(p)]
                elif stat.S_ISDIR(st.st_mode):
                    out[rel] = ["d", stat.S_IMODE(st.st_mode)]
                elif stat.S_ISREG(st.st_mode):
                    h = hashlib.sha256()
                    with open(p, "rb") as f:
                        for b in iter(lambda: f.read(1 << 20), b""):
                            h.update(b)
                    out[rel] = ["f", h.hexdigest(), stat.S_IMODE(st.st_mode)]
                else:
                    out[rel] = ["o", st.st_mode]
            except (FileNotFoundError, NotADirectoryError):
                out[rel] = ["gone"]  # changed while walked: the next pass sees it settled
    return out


def digest(items):
    h = hashlib.sha256()
    for k, v in items:
        h.update(json.dumps([k, v]).encode())
    return h.hexdigest()[:16]


cmd = sys.argv[1]
if cmd == "tree":
    base = os.path.join(sys.argv[2], sys.argv[3].lstrip("/")) if len(sys.argv) > 3 else sys.argv[2]
    m = walk(base)
    json.dump(m, open("/tmp/tt-manifest.json", "w"))
    top = {}
    for k in sorted(m):
        t = k.split("/")[0] if "/" in k else "."
        if t == "w" and k.count("/") >= 1:
            t = "/".join(k.split("/")[:2])
        top.setdefault(t, []).append((k, m[k]))
    print(json.dumps({
        "n": len(m), "digest": digest(sorted(m.items())),
        "top": {t: digest(v) for t, v in top.items()},
        "repl": [k for k in m if ".pt-repl" in k][:50],
        "conflicts": sorted(k for k in m if " (conflict " in k)[:500],
    }))
elif cmd == "model":
    root, me = sys.argv[2], sys.argv[3]
    want = json.load(open("/tmp/tt-model.json"))["model"]
    got = walk(os.path.join(root, "w", me))
    bad = []
    for k in sorted(set(want) | set(got)):
        w, g = want.get(k), got.get(k)
        if w and w[0] == "d":
            if not g or g[0] != "d":
                bad.append([k, "dir", w, g])
            continue
        if w != g:
            bad.append([k, "missing" if not g else "ghost" if not w else "differs", w, g])
    print(json.dumps({"want": len(want), "got": len(got), "bad": bad[:40], "nbad": len(bad)}))
elif cmd == "get":
    m = json.load(open("/tmp/tt-manifest.json"))
    pre = sys.argv[2].strip("/")
    for k in sorted(m):
        if k == pre or k.startswith(pre + "/") or pre == "":
            print(k, json.dumps(m[k]))
