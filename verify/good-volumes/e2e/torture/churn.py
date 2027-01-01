# Drive-mode torture writer. Owns ROOT/w/<me>: churns it with the file
# operations real tools make, and keeps an exact model of what it left there.
# Also rewrites the shared hot files, logging every version it wrote.
#   python3 churn.py <root> <me> <seconds> <seed>
import hashlib, json, os, random, sys, time

root, me, dur, seed = sys.argv[1], sys.argv[2], float(sys.argv[3]), int(sys.argv[4])
rnd = random.Random(seed)
mine = os.path.join(root, "w", me)
hot = os.path.join(root, "shared")
os.makedirs(mine, exist_ok=True)
os.makedirs(hot, exist_ok=True)
model = {}  # rel path -> ["f", sha, mode] | ["l", target] | ["d", mode]
hotlog = open("/tmp/tt-hot.jsonl", "a")
ops = {}


def sha(b):
    return hashlib.sha256(b).hexdigest()


def blob(n):
    return rnd.randbytes(n) if n else b""


def put(rel, data, mode=0o644, atomic=True):
    p = os.path.join(mine, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    if atomic:  # the editor/atomic-replace pattern: temp, fsync, rename
        t = os.path.join(os.path.dirname(p), ".%s.tmp%d" % (os.path.basename(p), rnd.randrange(1 << 30)))
        with open(t, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(t, mode)
        os.replace(t, p)
    else:
        with open(p, "wb") as f:
            f.write(data)
        os.chmod(p, mode)
    model[rel] = ["f", sha(data), mode]
    for d in parents(rel):
        model.setdefault(d, ["d", None])


def parents(rel):
    parts = rel.split("/")[:-1]
    return ["/".join(parts[: i + 1]) for i in range(len(parts))]


def files():
    return [k for k, v in model.items() if v[0] == "f"]


def dirs():
    return [k for k, v in model.items() if v[0] == "d"]


def op_create():
    depth = rnd.choice([0, 0, 1, 2, 8])
    d = "/".join("d%d" % rnd.randrange(4) for _ in range(depth))
    n = rnd.choice([0, 1, 100, 4096, 70000, 300000])
    rel = (d + "/" if d else "") + "f%d.%s" % (rnd.randrange(60), rnd.choice(["txt", "json", "bin", "md"]))
    if model.get(rel, ["f"])[0] != "f" or any(model.get(x, ["d"])[0] != "d" for x in parents(rel)):
        return
    put(rel, blob(n), rnd.choice([0o644, 0o600, 0o755, 0o664]), atomic=rnd.random() < 0.6)


def op_vim_save():
    # vim: .swp beside, the original renamed to a backup, the new file
    # written, then the backup and swap removed.
    fs = files()
    if not fs:
        return
    rel = rnd.choice(fs)
    p = os.path.join(mine, rel)
    dn, bn = os.path.dirname(p), os.path.basename(p)
    swp = os.path.join(dn, "." + bn + ".swp")
    open(swp, "wb").write(b"swap" * 100)
    os.rename(p, p + "~")
    data = blob(rnd.choice([10, 5000]))
    with open(p, "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.chmod(p, model[rel][2])
    os.unlink(p + "~")
    os.unlink(swp)
    model[rel] = ["f", sha(data), model[rel][2]]


def op_append():
    fs = files()
    if not fs:
        return
    rel = rnd.choice(fs)
    p = os.path.join(mine, rel)
    with open(p, "ab") as f:
        f.write(b"appended %d\n" % rnd.randrange(1 << 20))
    model[rel][1] = sha(open(p, "rb").read())


def op_delete():
    fs = files() + [k for k, v in model.items() if v[0] == "l"]
    if not fs:
        return
    rel = rnd.choice(fs)
    os.unlink(os.path.join(mine, rel))
    del model[rel]


def op_rename():
    fs = files()
    if not fs:
        return
    rel = rnd.choice(fs)
    dst = (os.path.dirname(rel) + "/" if os.path.dirname(rel) else "") + "r%d-%s" % (rnd.randrange(1000), os.path.basename(rel))
    if dst in model:
        return
    os.rename(os.path.join(mine, rel), os.path.join(mine, dst))
    model[dst] = model.pop(rel)


def op_case_rename():
    fs = [f for f in files() if os.path.basename(f) != os.path.basename(f).upper()]
    if not fs:
        return
    rel = rnd.choice(fs)
    dst = (os.path.dirname(rel) + "/" if os.path.dirname(rel) else "") + os.path.basename(rel).upper()
    if dst in model:
        return
    os.rename(os.path.join(mine, rel), os.path.join(mine, dst))
    model[dst] = model.pop(rel)


def op_rename_dir():
    ds = [d for d in dirs() if "/" not in d]
    if not ds:
        return
    src = rnd.choice(ds)
    dst = "mv%d-%s" % (rnd.randrange(1000), src)
    if dst in model:
        return
    os.rename(os.path.join(mine, src), os.path.join(mine, dst))
    for k in list(model):
        if k == src or k.startswith(src + "/"):
            model[dst + k[len(src):]] = model.pop(k)


def op_rmtree():
    ds = [d for d in dirs() if "/" not in d]
    if not ds or rnd.random() < 0.7:
        return
    src = rnd.choice(ds)
    for k in sorted([k for k in model if k == src or k.startswith(src + "/")], key=lambda x: -x.count("/")):
        p = os.path.join(mine, k)
        if model[k][0] == "d":
            os.rmdir(p)
        else:
            os.unlink(p)
        del model[k]


def op_symlink():
    fs = files()
    if not fs:
        return
    tgt = rnd.choice(fs)
    rel = "ln%d" % rnd.randrange(20)
    if rel in model:
        return
    os.symlink(tgt, os.path.join(mine, rel))
    model[rel] = ["l", tgt]


def op_chmod():
    fs = files()
    if not fs:
        return
    rel = rnd.choice(fs)
    m = rnd.choice([0o600, 0o644, 0o664, 0o755, 0o700])
    os.chmod(os.path.join(mine, rel), m)
    model[rel][2] = m


def op_hot():
    k = rnd.randrange(3)
    data = ("%s %d %.6f\n" % (me, rnd.randrange(1 << 30), time.time())).encode()
    p = os.path.join(hot, "hot-%d.txt" % k)
    t = p + ".%s.tmp" % me
    open(t, "wb").write(data)
    os.replace(t, p)
    hotlog.write(json.dumps({"k": k, "sha": sha(data), "t": time.time()}) + "\n")
    hotlog.flush()


OPS = [(op_create, 30), (op_vim_save, 8), (op_append, 8), (op_delete, 8), (op_rename, 6), (op_case_rename, 3),
       (op_rename_dir, 2), (op_rmtree, 1), (op_symlink, 3), (op_chmod, 4), (op_hot, 4)]
W = [w for _, w in OPS]
end = time.time() + dur
n = 0
while time.time() < end and not os.path.exists("/tmp/tt.stop"):
    f = rnd.choices([o for o, _ in OPS], W)[0]
    try:
        f()
        ops[f.__name__] = ops.get(f.__name__, 0) + 1
    except OSError as e:
        # Our own folder changed under us: only a sync can do that. Record
        # what was there and carry on; the audit fails on any of these.
        ops["error"] = ops.get("error", 0) + 1
        there = ""
        if getattr(e, "filename", None):
            d = e.filename if os.path.isdir(e.filename) else os.path.dirname(e.filename)
            try:
                there = " contains %r" % sorted(os.listdir(d))[:20]
            except OSError:
                there = " (gone)"
        open("/tmp/tt-errors.log", "a").write("%.3f %s %r%s\n" % (time.time(), f.__name__, e, there))
    n += 1
    time.sleep(rnd.choice([0, 0.01, 0.05, 0.2]))
# dirs recorded with mode None: compare only existence.
json.dump({"model": model, "ops": ops, "n": n}, open("/tmp/tt-model.json", "w"))
open("/tmp/tt.done", "w").write(str(n))
