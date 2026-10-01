# SQLite on a drive volume.
#   python3 sql.py write <db> <seconds> <WAL|DELETE>  one writer: a row every 20 ms, synchronous=FULL,
#                                                     sometimes a 50-row transaction held open 300 ms
#   python3 sql.py read <db> <seconds> [hold]          a reader: count + quick_check every 500 ms;
#                                                     hold keeps one connection open the whole time
import json, os, sqlite3, sys, time

mode, db, dur = sys.argv[1], sys.argv[2], float(sys.argv[3])
end = time.time() + dur
tag = os.path.basename(db)
if mode == "write":
    jm = sys.argv[4]
    os.makedirs(os.path.dirname(db), exist_ok=True)
    c = sqlite3.connect(db, timeout=30)
    c.execute("PRAGMA journal_mode=%s" % jm)
    c.execute("PRAGMA synchronous=FULL")
    c.execute("CREATE TABLE IF NOT EXISTS m(id INTEGER PRIMARY KEY, step INT, v TEXT)")
    c.commit()
    n = 0
    while time.time() < end and not os.path.exists("/tmp/tt.stop"):
        if n % 97 == 0:
            for i in range(50):
                c.execute("INSERT INTO m(step,v) VALUES(?,?)", (n, "batch-%d" % i))
            time.sleep(0.3)  # a transaction held open: a hot journal / uncommitted WAL frames
            c.commit()
            n += 50
        else:
            c.execute("INSERT INTO m(step,v) VALUES(?,?)", (n, "x" * 200))
            c.commit()
            n += 1
        open("/tmp/tt-sql-%s.n" % tag, "w").write(str(n))
        time.sleep(0.02)
    c.close()
    open("/tmp/tt-sql-%s.done" % tag, "w").write(str(n))
else:
    hold = len(sys.argv) > 4
    log = open("/tmp/tt-sqlr-%s.jsonl" % tag, "a")
    held = None
    while time.time() < end and not os.path.exists("/tmp/tt.stop"):
        try:
            if hold:
                held = held or sqlite3.connect(db, timeout=5)
                c = held
            else:
                c = sqlite3.connect(db, timeout=5)
            n = c.execute("select count(*) from m").fetchone()[0]
            ic = c.execute("PRAGMA quick_check").fetchone()[0]
            if not hold:
                c.close()
            log.write(json.dumps({"n": n, "ic": ic}) + "\n")
        except Exception as e:
            log.write(json.dumps({"err": repr(e)[:200]}) + "\n")
            if hold and held is not None:
                try:
                    held.close()
                except Exception:
                    pass
                held = None
        log.flush()
        time.sleep(0.5)
    open("/tmp/tt-sqlr-%s.done" % tag, "w").write("done")
