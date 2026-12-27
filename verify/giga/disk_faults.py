"""A volume goes from one VM to the next while something goes wrong: what its database acknowledged must still be there.

PROGRAM keeps a SQLite table on the volume and syncs every commit. A Recorder outside its VM sends it numbered commits
all the time and writes down which were acknowledged. Afterwards judge() holds the table, and who saved the volume,
against that. So nothing here trusts what the platform says about itself.

The cases say what has to happen. They run on a Place, which has whatever a case uses of:
  say(method, path)              the program that answers now -> (status, text), 0 for no answer
  deploy(image=, cmd=, env=)     a release in which PROGRAM does something else, by its image, its start command or a
                                 variable -> "live" or "failed"
  mounts()                       who saved each version of the volume, oldest first
  state()                        what the app says of itself
  stop(), start()                its owner's
  outsiders()                    everybody else tries to get at the volume -> what was not refused
  host_off(), again_off()        the machine it runs on goes dark; and the one that recovers it, in the middle of that
  evict()                        the cache drops whatever it need not keep
  person()                       somebody says that the dark machine is off
checks_disk_faults.py has the real ones, test_disk_faults.py one of processes and folders that can be told to do it wrong.
"""
import itertools
import json
import threading
import time
from collections import Counter

from core import Fail

# What it does, by the first that says anything but `serves`: the file `does` beside it (its image), its argument (its
# start command), the variable DOES.
#   serves      commits what it is sent
#   exits       ends before it opens the database
#   migrates    moves the rows to the table of the next version, and ends. What serves would start an empty one beside it
#   locks_out   leaves the database to the next version alone, and ends. What serves cannot start on it any more
#   next        the next version, which serves on either
PROGRAM = '''\
import json, os, sqlite3, sys, threading, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

image = os.path.join(os.path.dirname(os.path.abspath(__file__)), "does")
said = [open(image).read().strip() if os.path.exists(image) else None, *sys.argv[1:2], os.environ.get("DOES")]
DOES = next((d for d in said if d and d != "serves"), "serves")
if DOES == "exits":
    sys.exit("ends before it opens the database")
ME, lock = uuid.uuid4().hex[:8], threading.Lock()
db = sqlite3.connect(os.environ.get("DB", "/data/app.db"), check_same_thread=False, isolation_level=None)
db.execute("PRAGMA journal_mode = WAL")
db.execute("PRAGMA synchronous = FULL")
tables = lambda: [t for t, in db.execute("SELECT name FROM sqlite_master WHERE name IN ('commits', 'commits_next')")]
if DOES == "migrates":
    db.execute("ALTER TABLE commits RENAME TO commits_next")
    sys.exit("ends right after its migration")
if DOES == "locks_out":
    db.execute("PRAGMA user_version = 2")
    sys.exit("ends right after its migration")
if DOES == "serves" and db.execute("PRAGMA user_version").fetchone()[0] > 1:
    sys.exit("this database is the next version's")
TABLE = "commits_next" if DOES == "next" and "commits_next" in tables() else "commits"
db.execute(f"CREATE TABLE IF NOT EXISTS {TABLE} (seq INTEGER PRIMARY KEY AUTOINCREMENT, n INTEGER NOT NULL, writer TEXT NOT NULL)")


def commit(n):
    with lock:
        db.execute(f"INSERT INTO {TABLE} (n, writer) VALUES (?, ?)", (n, ME))


commit(0)  # its start


class Answer(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):
        said = {"writer": ME}
        if self.path == "/table":
            with lock:
                said["rows"] = [r for t in tables() for r in db.execute(f"SELECT n, writer FROM {t} ORDER BY seq")]
                said["integrity"] = db.execute("PRAGMA integrity_check").fetchone()[0]
        self.say(said)

    def do_POST(self):
        commit(int(self.path.split("n=")[1]))
        self.say({"writer": ME})

    def say(self, what):
        body = json.dumps(what).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


server = ThreadingHTTPServer(("0.0.0.0", int(os.environ.get("PORT", "8080"))), Answer)
print(server.server_port, flush=True)
server.serve_forever()
'''


class Recorder:
    """Numbered commits, all the time, to whatever answers; and which were acknowledged."""

    def __init__(self, say, threads=4, pause=0.05):
        self.say, self.pause = say, pause
        self.sent, self.heard, self.refused = {}, {}, None  # n -> when, twice; the last answer that was no acknowledgement
        self._numbers, self._over = itertools.count(1), threading.Event()
        self._threads = [threading.Thread(target=self._send, daemon=True) for _ in range(threads)]

    def _send(self):
        while not self._over.is_set():
            n = next(self._numbers)
            self.sent[n] = time.monotonic()
            status, text = self.say("POST", f"/commit?n={n}")
            heard = status == 200 and '"writer"' in text  # the program, and not a page on the way to it
            if heard:
                self.heard[n] = time.monotonic()
            else:  # it may be there, or not
                self.refused = f"{status} {text[-120:]}"
            self._over.wait(self.pause if heard else 0.1)

    def __enter__(self):
        for t in self._threads:
            t.start()
        return self

    def __exit__(self, *exc):
        self._over.set()
        for t in self._threads:
            t.join(60)

    def _since(self, then):
        """How many commits sent after `then` were acknowledged."""
        return sum(self.sent[n] > then for n in list(self.heard))

    def commits(self, after, within, more=40):
        """The program is at work."""
        now = time.monotonic()
        while self._since(now) < more:
            if time.monotonic() > now + within:
                raise Fail(f"after {after} nothing commits any more, {within} s later; the last answer was {self.refused}")
            time.sleep(0.05)

    def silent(self, why, watch):
        """Nobody serves for `watch` seconds."""
        now = time.monotonic()
        while time.monotonic() < now + watch:
            if self._since(now):
                raise Fail(f"{why}, and yet a program serves again {time.monotonic() - now:.1f} s later")
            time.sleep(0.05)

    def longest_gap(self):
        """The longest time without an acknowledgement, in seconds."""
        at = sorted(self.heard.values())
        return round(max((b - a for a, b in zip(at, at[1:])), default=0.0), 2)


def came_back(order):
    """Who had a second turn after somebody else's."""
    turns = [who for who, _ in itertools.groupby(o for o in order if o)]
    return next((who for who in turns if turns.count(who) > 1), None)


def judge(sent, heard, table, mounts=()):
    """What is wrong, in words. `table`: PROGRAM's /table. `mounts`: who saved each version, oldest first."""
    bad, there = [], Counter(n for n, _ in table["rows"] if n)  # 0 is a start of the program
    if table["integrity"] != "ok":
        bad.append(f"the database is damaged: {str(table['integrity'])[:200]}")
    lost = sorted(n for n in heard if n not in there)
    if lost:
        bad.append(f"{len(lost)} of {len(heard)} acknowledged commits are gone: #{lost[0]} to #{lost[-1]}")
    twice = sorted(n for n, times in there.items() if times > 1)
    if twice:
        bad.append(f"{len(twice)} commits are there twice, the first is #{twice[0]}")
    strange = sorted(set(there) - set(sent))
    if strange:
        bad.append(f"{len(strange)} commits are there that nobody sent, the first is #{strange[0]}")
    for what, order in (("program", [w for _, w in table["rows"]]), ("mount", mounts)):
        if who := came_back(order):
            bad.append(f"{what} {who} wrote again after another one had: two had the volume at once")
    return bad


def settled(place, rec):
    """The end of every case: what is on the volume, held against what was acknowledged. Returns how many commits were,
    and the longest time without one."""
    status, text = place.say("GET", "/table")
    if status != 200:
        raise Fail(f"the program did not say what is on its volume: {status} {text[:200]}")
    bad = judge(rec.sent, rec.heard, json.loads(text), place.mounts())
    if bad:
        raise Fail("; ".join(bad))
    return len(rec.heard), rec.longest_gap()


def released(place, want, what, **does):
    got = place.deploy(**does)
    if got != want:
        raise Fail(f"{what} ended {got}, not {want}")


def deploys(place, rounds=3, back=120):
    """One release after the other, while the program commits."""
    with Recorder(place.say) as rec:
        rec.commits("its first start", back)
        for i in range(rounds):
            released(place, "live", f"deploy {i + 1}")
            rec.commits(f"deploy {i + 1}", back)
    return settled(place, rec)


def failed_releases(place, watch=90, back=300):
    """A release that fails gives the volume back to the one before it by itself, but not once other code has written to
    it. That is remembered: also when a fix fails that has the image and the command of the release before."""
    with Recorder(place.say) as rec:
        rec.commits("its first start", back)
        released(place, "failed", "a release that ends before it writes", env="exits")
        rec.commits("a release that failed before it wrote", back)
        released(place, "failed", "a release of other code that ends after its migration", image="migrates")
        rec.silent("a release of other code wrote and failed", watch)
        released(place, "failed", "a fix that ends before it writes", env="exits")
        rec.silent("other code had written, and then a fix failed", watch)
        released(place, "live", "a fix", image="next")
        rec.commits("the fix", back)
    return settled(place, rec)


def other_command(place, watch=90, back=300):
    """The same image with another start command is other code."""
    with Recorder(place.say) as rec:
        rec.commits("its first start", back)
        released(place, "failed", "a release whose start command migrates and ends", cmd="migrates")
        rec.silent("a release with another start command wrote and failed", watch)
        released(place, "live", "a fix", cmd="next")
        rec.commits("the fix", back)
    return settled(place, rec)


def by_variable(place, back=600):
    """A variable switches a migration on, with the same image and command: the release before comes back by itself. It
    cannot read the data any more, so the app is down and says so. Nothing is lost."""
    with Recorder(place.say) as rec:
        rec.commits("its first start", back)
        released(place, "failed", "a release whose variable migrates", env="locks_out")
        end = time.monotonic() + back
        while (state := place.state()) != "degraded":
            if time.monotonic() > end:
                raise Fail(f"the release before cannot read the data any more, and {back} s later the app is {state}")
            time.sleep(0.5)
        released(place, "live", "a fix", image="next")
        rec.commits("the fix", back)
    return settled(place, rec)


def nobody_else(place, back=300):
    """Only the app gets at its volume: while it runs, while it is stopped, and between its two VMs during a deploy."""
    def refused(when):
        got = place.outsiders()
        if got:
            raise Fail(f"{when}, somebody else got at its volume: {'; '.join(got)}")

    with Recorder(place.say) as rec:
        rec.commits("its first start", back)
        refused("while the app ran")
        place.stop()
        refused("while the app was stopped")
        place.start()
        rec.commits("its start", back)
        over, seen = threading.Event(), []

        def keep_trying():
            while not over.is_set() and not seen:
                try:
                    refused("during a deploy")
                except Fail as e:
                    seen.append(e)

        others = threading.Thread(target=keep_trying, daemon=True)
        others.start()
        try:
            released(place, "live", "a deploy while others ask for the volume")
        finally:
            over.set()
            others.join(120)
        if seen:
            raise seen[0]
        rec.commits("the deploy", back)
    return settled(place, rec)


def host_lost(place, evict=False, twice=False, watch=90, back=900):
    """The machine goes dark with commits on it that no version has. Nothing serves until a person says that it is off,
    however long that takes and whatever the cache drops by then (`evict`). Then everything acknowledged is there, also
    when the machine that recovers it goes dark in the middle of that (`twice`)."""
    with Recorder(place.say) as rec:
        rec.commits("its first start", back)
        place.host_off()
        rec.silent("its machine went dark and nobody said that it is off", watch)
        if evict:
            place.evict()
        place.person()
        if twice:
            place.again_off()
            place.person()
        rec.commits("its machine was said to be off", back)
    return settled(place, rec)
