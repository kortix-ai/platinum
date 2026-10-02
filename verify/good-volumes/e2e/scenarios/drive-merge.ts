// Drive mode merge semantics: a SQLite database shared by a writer and a
// reader on other hosts, last-write-wins by write time, and a file several
// mounts keep rewriting.
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError } from '../lib/api';
import { Skip, type Ctx, type Sandbox, type Scenario } from '../lib/harness';
import { guestWrite, snapshot } from '../lib/util';

const D = '/d';
const SYNC_MS = 60_000;

// The writer: the given journal mode, synchronous=FULL, a row every 20 ms.
const WRITER = `import sqlite3,time,sys,os
db,dur,mode=sys.argv[1],float(sys.argv[2]),sys.argv[3]
c=sqlite3.connect(db,timeout=30); c.execute(f"PRAGMA journal_mode={mode}"); c.execute("PRAGMA synchronous=FULL")
c.execute("CREATE TABLE IF NOT EXISTS m(id INTEGER PRIMARY KEY, step INT, blob BLOB)"); c.commit()
end=time.time()+dur; n=0
while time.time()<end:
    c.execute("INSERT INTO m(step,blob) VALUES(?,?)",(n,os.urandom(2000))); c.commit(); n+=1
    open("/tmp/w.n","w").write(str(n)); time.sleep(0.02)
c.close(); open("/tmp/w.done","w").write(str(n))
`;
// The reader: opens the database once a second, counts, checks, closes.
const READER = `import sqlite3,time,sys,json
db,dur=sys.argv[1],float(sys.argv[2]); end=time.time()+dur
log=open("/tmp/r.log","w")
while time.time()<end:
    try:
        c=sqlite3.connect(db,timeout=5)
        n=c.execute("select count(*) from m").fetchone()[0]; ic=c.execute("PRAGMA quick_check").fetchone()[0]; c.close()
        log.write(json.dumps({"n":n,"ic":ic})+"\\n")
    except Exception as e:
        log.write(json.dumps({"err":repr(e)[:200]})+"\\n")
    log.flush(); time.sleep(1)
open("/tmp/r.done","w").write("done")
`;

async function needPythonSqlite(s: Sandbox) {
  const r = await s.sh(`python3 -c "import sqlite3; print(sqlite3.sqlite_version)"`, { allowFail: true });
  if (r.exit_code !== 0) throw new Skip('python3 with sqlite3 is not in the guest template');
}

/** Head's copy of a database, read at one commit, checked with a real SQLite. */
async function headDb(ctx: Ctx, vol: string, name: string): Promise<{ commit: string; rows: number; ok: string } | null> {
  const commit = (await ctx.api.getVolume(vol)).head_commit_id;
  const dir = mkdtempSync(join(tmpdir(), 'st-merge-sql-'));
  try {
    let any = false;
    for (const suffix of ['', '-wal', '-journal']) {
      try {
        const r = await ctx.api.read(vol, `/${name}${suffix}`, { at: commit });
        writeFileSync(join(dir, name + suffix), r.body);
        any = true;
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 404)) throw e;
      }
    }
    if (!any) return null;
    const db = new Database(join(dir, name));
    try {
      const ok = String((db.query('PRAGMA integrity_check').get() as any)?.integrity_check ?? '');
      const rows = ok === 'ok' ? Number((db.query('select count(*) as n from m').get() as any).n) : -1;
      return { commit, rows, ok };
    } catch (e) {
      return { commit, rows: -1, ok: String(e) };
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const sqliteReader = (id: string, mode: 'WAL' | 'DELETE'): Scenario => ({
  id,
  title: `drive mode: a SQLite writer (${mode} journal) on one host and a reader on another never corrupt the database, and head only grows`,
  tags: ['multi-host', 'guest'], minHosts: 2,
  async run(ctx) {
    const v = await ctx.volume('st-merge', 'drive');
    const [w, r] = await Promise.all([
      ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } } }),
      ctx.sandbox({ host: 1, volumes: { [D]: { volume: v.name } } }),
    ]);
    await Promise.all([needPythonSqlite(w), needPythonSqlite(r)]);
    await guestWrite(w, '/tmp/w.py', WRITER);
    await guestWrite(r, '/tmp/r.py', READER);
    await ctx.api.startProcess(w.id, `python3 /tmp/w.py ${D}/exp.db 40 ${mode}`);
    await ctx.until('the database reaches the reader', async () => (await r.out(`test -s ${D}/exp.db && echo y || true`)) === 'y', SYNC_MS, 500);
    await ctx.api.startProcess(r.id, `python3 /tmp/r.py ${D}/exp.db 45`);

    // Head, sampled while both run: always a whole database, never fewer rows.
    let last = 0;
    const samples: string[] = [];
    const end = Date.now() + 45_000;
    while (Date.now() < end) {
      // A control-plane blip skips a sample; a bad database never does.
      const h = await headDb(ctx, v.id, 'exp.db').catch((e) => (e instanceof ApiError ? Promise.reject(e) : null));
      if (h) {
        samples.push(`${h.commit.slice(-6)}:${h.rows}`);
        ctx.eq(h.ok, 'ok', `head ${h.commit} is a whole database (samples ${samples.join(' ')})`);
        ctx.check(h.rows >= last, `head ${h.commit} lost rows: ${h.rows} after ${last} (samples ${samples.join(' ')})`);
        last = h.rows;
      }
      await Bun.sleep(3000);
    }
    await ctx.until('the writer finishes', async () => (await w.out('cat /tmp/w.done 2>/dev/null || true')) !== '', 60_000, 1000);
    await ctx.until('the reader finishes', async () => (await r.out('cat /tmp/r.done 2>/dev/null || true')) === 'done', 60_000, 1000);
    const n = Number(await w.out('cat /tmp/w.done'));
    ctx.log(`   writer wrote ${n} rows; head samples ${samples.join(' ')}`);

    const check = `python3 -c "import sqlite3; c=sqlite3.connect('${D}/exp.db'); print(c.execute('pragma integrity_check').fetchone()[0], c.execute('select count(*) from m').fetchone()[0])"`;
    ctx.eq(await w.out(check), `ok ${n}`, 'the writer\'s own database is whole and holds every row');
    let seen = '';
    await ctx.until(`head holds every row`, async () => {
      const h = await headDb(ctx, v.id, 'exp.db').catch((e) => (e instanceof ApiError ? Promise.reject(e) : null));
      if (h) {
        ctx.check(h.ok === 'ok' && h.rows >= last, `head ${h.commit} is whole and kept its rows (${h.ok}, ${h.rows} after ${last})`);
        seen = `${h.commit}:${h.rows}`;
      }
      return h && h.rows === n ? h : null;
    }, SYNC_MS, 2000).catch((e) => { throw new Error(`${e.message} (last head ${seen}, want ${n})`); });
    await ctx.until('the reader\'s copy holds every row', async () => (await r.out(check)) === `ok ${n}`, SYNC_MS, 2000);

    const log = (await r.out('cat /tmp/r.log')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const bad = log.filter((x) => x.err || x.ic !== 'ok');
    ctx.metric('reader_opens', log.length);
    ctx.eq(bad.length, 0, `the reader never saw a broken database (${JSON.stringify(bad.slice(0, 3))})`);
    const counts = log.filter((x) => x.n !== undefined).map((x) => x.n);
    ctx.check(counts.every((c, i) => i === 0 || c >= counts[i - 1]), `the reader's row count only grows (${counts.join(',')})`);
    const snap = await ctx.api.lsAll(v.id, '/');
    const copies = snap.filter((e) => e.path.includes('(conflict'));
    ctx.eq(copies.map((e) => e.path), [], 'a reader makes no conflict copies');
  },
});

const lww: Scenario = {
  id: 'dm02-drive-lww',
  title: 'drive mode: the newest write keeps the path, even when it merges after an older one',
  tags: ['multi-host', 'guest'], minHosts: 2,
  async run(ctx) {
    const v = await ctx.volume('st-merge', 'drive');
    const [a, b] = await Promise.all([
      ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } } }),
      ctx.sandbox({ host: 1, volumes: { [D]: { volume: v.name } } }),
    ]);
    const gaps = [0.5, 1, 2];
    for (const gap of gaps) {
      const f = `lww-${gap}.txt`;
      await a.sh(`echo first-A > ${D}/${f}; sync`);
      await Bun.sleep(gap * 1000);
      await b.sh(`echo second-B > ${D}/${f}; sync`);
    }
    for (const gap of gaps) {
      const f = `lww-${gap}.txt`;
      await ctx.until(`${f} settles on B's newer write`, async () => (await ctx.api.readText(v.id, `/${f}`).catch(() => '')) === 'second-B\n', SYNC_MS, 1000);
    }
    // Quiet: both sandboxes converge, and each older write is kept at most once.
    const tree = (s: Sandbox) => s.out(`cd ${D} && for f in lww*; do printf '%s=%s\\n' "$f" "$(cat "$f")"; done`);
    await ctx.until('both sandboxes converge', async () => (await tree(a)) === (await tree(b)), SYNC_MS, 2000);
    await Bun.sleep(10_000);
    const snap = await snapshot(ctx.api, v.id);
    for (const gap of gaps) {
      ctx.eq(snap[`/lww-${gap}.txt`], 'second-B\n', `gap ${gap}s: the newer write keeps the path`);
      const copies = Object.entries(snap).filter(([p]) => p.startsWith(`/lww-${gap} (conflict`));
      ctx.check(copies.length <= 1 && copies.every(([, c]) => c === 'first-A\n'), `gap ${gap}s: at most one conflict copy, of the older write (${JSON.stringify(copies)})`);
    }
  },
};

const rewriters: Scenario = {
  id: 'dm03-drive-conflict-bound',
  title: 'drive mode: a file three mounts keep rewriting collects a bounded number of conflict copies, never nested',
  tags: ['multi-host', 'guest'], minHosts: 2,
  async run(ctx) {
    const v = await ctx.volume('st-merge', 'drive');
    // Three mounts: two in one sandbox (each its own drive mount) and one on the other host.
    const [a, b] = await Promise.all([
      ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name }, '/d2': { volume: v.name } } }),
      ctx.sandbox({ host: 1, volumes: { [D]: { volume: v.name } } }),
    ]);
    const loop = (who: string, dir: string) => `end=$(( $(date +%s) + 40 )); i=0; while [ $(date +%s) -lt $end ]; do i=$((i+1)); echo "${who}-$i" >> ${dir}/events.log; echo "{\\"who\\":\\"${who}\\",\\"i\\":$i}" > ${dir}/.state.tmp.${who} && mv ${dir}/.state.tmp.${who} ${dir}/state.json; sleep 0.2; done; echo done > /tmp/done-${who}`;
    const writers: Array<[Sandbox, string, string]> = [[a, 'w0', D], [a, 'w1', '/d2'], [b, 'w2', D]];
    await Promise.all(writers.map(([s, who, dir]) => ctx.api.startProcess(s.id, loop(who, dir))));
    await ctx.until('the writers finish', async () => (await Promise.all(writers.map(([s, who]) => s.out(`cat /tmp/done-${who} 2>/dev/null || true`)))).every((x) => x === 'done'), 90_000, 2000);
    await Bun.sleep(20_000);
    const names = (await ctx.api.lsAll(v.id, '/')).map((e) => e.path);
    const copiesOf = (stem: string) => names.filter((p) => p.startsWith(`/${stem} (conflict`));
    ctx.log(`   ${names.length} entries; events copies ${copiesOf('events').length}, state copies ${copiesOf('state').length}`);
    ctx.check(names.every((p) => (p.match(/\(conflict/g) ?? []).length <= 1), `no nested conflict names (${names.filter((p) => (p.match(/\(conflict/g) ?? []).length > 1).slice(0, 3)})`);
    ctx.check(copiesOf('events').length <= 3, `events.log keeps at most 3 conflict copies (${copiesOf('events')})`);
    ctx.check(copiesOf('state').length <= 3, `state.json keeps at most 3 conflict copies (${copiesOf('state')})`);
    ctx.check(names.includes('/events.log') && names.includes('/state.json'), 'the shared files keep their paths');
  },
};

// A read-only connection leaves an empty -wal (and a -shm) behind: the
// reader's mount then holds a change of its own to the database, which its
// next commit merges into head as nothing. The sync that met it must not
// call the mount caught up, or the reader keeps the old rows for good.
const roReader: Scenario = {
  id: 'dm05-drive-sqlite-ro-reader',
  title: 'drive mode: a read-only SQLite reader polling a WAL database on another read/write mount reaches the writer\'s final rows',
  tags: ['guest'],
  async run(ctx) {
    const v = await ctx.volume('st-ro-reader', 'drive');
    const [w, r] = await Promise.all([
      ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } } }),
      ctx.sandbox({ host: 0, volumes: { [D]: { volume: v.name } } }),
    ]);
    await Promise.all([needPythonSqlite(w), needPythonSqlite(r)]);
    const db = `${D}/ro.db`;
    const count = `python3 -c "import sqlite3; print(sqlite3.connect('file:${db}?mode=ro', uri=True).execute('select count(*) from m').fetchone()[0])"`;
    await guestWrite(r, '/tmp/r.py', `import sqlite3,time,os
for k in range(40):
    if os.path.exists('${db}'):
        try:
            c=sqlite3.connect('file:${db}?mode=ro',uri=True); c.execute('select count(*) from m').fetchone(); c.close()
        except Exception: pass
    time.sleep(1)
`);
    await guestWrite(w, '/tmp/w.py', `import sqlite3,time
c=sqlite3.connect('${db}'); c.execute('PRAGMA journal_mode=wal'); c.execute('CREATE TABLE m(id INTEGER PRIMARY KEY, step INT, blob BLOB)'); c.commit()
for i in range(30):
    c.execute('INSERT INTO m(step,blob) VALUES(?,?)',(i,b'')); c.commit(); time.sleep(0.5)
c.close()
`);
    await ctx.api.startProcess(r.id, 'python3 /tmp/r.py');
    await w.sh('python3 /tmp/w.py', { timeoutMs: 60_000 });
    await w.guestCommit(D);
    await ctx.until('head holds the 30 rows', async () => (await headDb(ctx, v.id, 'ro.db'))?.rows === 30, SYNC_MS, 1000);
    let seen = '';
    await ctx.until('the reader\'s mount holds the 30 rows', async () => (seen = (await r.sh(count, { allowFail: true })).stdout.trim()) === '30', SYNC_MS, 2000)
      .catch((e) => { throw new Error(`${e.message} (reader counts ${seen})`); });
    await ctx.until('the reader\'s mount is reported at head', async () => {
      const head = (await ctx.api.getVolume(v.id)).head_commit_id;
      const m = (await ctx.api.sandboxMounts(r.id)).mounts.find((x) => x.mount_path === D);
      return m?.mounted_commit_id === head;
    }, SYNC_MS, 2000);
  },
};

export const driveMergeScenarios: Scenario[] = [sqliteReader('dm01-drive-sqlite-reader', 'WAL'), lww, rewriters,
  sqliteReader('dm04-drive-sqlite-reader-rollback', 'DELETE'), roReader];
