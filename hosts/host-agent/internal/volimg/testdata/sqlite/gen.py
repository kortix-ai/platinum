# Regenerates the SQLite fixtures sqlitefam_test.go reads (python3, stdlib only):
#   wal.db + wal.db-wal   a WAL database with committed frames, captured while open
#   wal-ckpt.db           what a reader leaves after opening wal.db and closing:
#                         the WAL checkpointed into the database and deleted
#   wal-more.db           a writer that opened wal.db, inserted a row, and closed
#   rb.db + rb.db-journal a rollback-mode database captured mid-transaction
#                         (pages already spilled into rb.db, the journal hot)
#   rb-rolled.db          what a reader leaves after opening rb.db: rolled back
import os, shutil, sqlite3, tempfile

out = os.path.dirname(os.path.abspath(__file__))
tmp = tempfile.mkdtemp()

def cp(src, dst):
    shutil.copyfile(src, os.path.join(out, dst))

# WAL
p = os.path.join(tmp, "w.db")
c = sqlite3.connect(p, isolation_level=None)
c.execute("PRAGMA page_size=1024")
c.execute("PRAGMA journal_mode=WAL")
c.execute("PRAGMA wal_autocheckpoint=0")
c.execute("CREATE TABLE t(id INTEGER PRIMARY KEY, v BLOB)")
for i in range(12):
    c.execute("INSERT INTO t(v) VALUES(?)", (bytes([i]) * 150,))
cp(p, "wal.db"); cp(p + "-wal", "wal.db-wal")
c.close()
for name, extra in (("wal-ckpt.db", None), ("wal-more.db", "INSERT INTO t(v) VALUES(x'00')")):
    d = tempfile.mkdtemp()
    q = os.path.join(d, "w.db")
    shutil.copyfile(os.path.join(out, "wal.db"), q)
    shutil.copyfile(os.path.join(out, "wal.db-wal"), q + "-wal")
    r = sqlite3.connect(q, isolation_level=None)
    r.execute("SELECT count(*) FROM t").fetchone()
    if extra:
        r.execute(extra)
    r.close()
    assert not os.path.exists(q + "-wal")
    cp(q, name)

# Rollback journal, captured mid-transaction.
p = os.path.join(tmp, "r.db")
c = sqlite3.connect(p, isolation_level=None)
c.execute("PRAGMA page_size=1024")
c.execute("PRAGMA journal_mode=DELETE")
c.execute("CREATE TABLE t(id INTEGER PRIMARY KEY, v BLOB)")
for i in range(20):
    c.execute("INSERT INTO t(v) VALUES(?)", (bytes([i]) * 150,))
c.execute("PRAGMA cache_size=2")
c.execute("BEGIN")
for i in range(12):
    c.execute("UPDATE t SET v=? WHERE id=?", (bytes([200]) * 150, i % 20 + 1))
    c.execute("INSERT INTO t(v) VALUES(?)", (bytes([100 + i]) * 150,))
assert os.path.getsize(p + "-journal") > 0
cp(p, "rb.db"); cp(p + "-journal", "rb.db-journal")
c.execute("ROLLBACK")
c.close()
d = tempfile.mkdtemp()
q = os.path.join(d, "r.db")
shutil.copyfile(os.path.join(out, "rb.db"), q)
shutil.copyfile(os.path.join(out, "rb.db-journal"), q + "-journal")
r = sqlite3.connect(q, isolation_level=None)
assert r.execute("SELECT count(*) FROM t").fetchone()[0] == 20
assert r.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
r.close()
assert not os.path.exists(q + "-journal")
cp(q, "rb-rolled.db")
