package main

import (
	"bufio"
	"fmt"
	"math/rand"
	"os"
	"os/exec"
	"slices"
	"strings"
	"testing"
	"time"
)

// The program. "go <dir> <us> <n>" waits that long and commits row n to the
// database, or puts a finished one there when it finds none; "read <dir> <n>"
// says what is there: whole or not, whose rows, and how many times row n.
const sqliteProgram = `
import os,random,sqlite3,sys,time
d=sys.argv[1]
def make(name,rows,wal):
    c=sqlite3.connect(d+'/w.db',isolation_level=None); c.execute('pragma journal_mode='+('wal' if wal else 'delete'))
    c.execute('pragma wal_autocheckpoint=0'); c.execute('create table t(k text, v text)'); c.execute('create index i on t(v)')
    def add(a,b): c.execute('begin'); c.executemany('insert into t values(?,?)',((name,name+str(i)+'x'*40) for i in range(a,b))); c.execute('commit')
    add(0,rows-60)
    if wal: c.execute('pragma wal_checkpoint(truncate)')
    add(rows-60,rows)
    for s in ('','-wal','-shm'):
        if os.path.exists(d+'/w.db'+s): open(d+'/'+name+'.db'+s,'wb').write(open(d+'/w.db'+s,'rb').read())
    if wal: # what is committed of it, as one file
        o=sqlite3.connect(d+'/'+name+'-one.db'); c.backup(o); o.execute('pragma journal_mode=delete'); o.close()
    c.close(); os.unlink(d+'/w.db')
make('base',300,False); make('left',300,True); make('head',900,False); make('mine',100,False)
print('made',flush=True)
for l in sys.stdin:
    what,p,*a=l.split(); db=p+'/x.db'
    if what=='go':
        time.sleep(int(a[0])/1e6); n=0
        if not os.path.exists(db) and random.random()<0.5:
            open(p+'/mine','wb').write(open(d+'/mine.db','rb').read())
            if not os.path.exists(db): os.rename(p+'/mine',db)
        try:
            c=sqlite3.connect(db,timeout=2,isolation_level=None)
            if random.random()<0.3: c.execute('begin immediate'); time.sleep(random.random()*0.004)
            c.execute('create table if not exists t(k text, v text)'); c.execute('insert into t values(?,?)',('row',a[1]))
            if c.in_transaction: c.execute('commit')
            n=1
        except sqlite3.OperationalError as e:
            if 'locked' not in str(e): n=repr(e).replace(' ','_')
        c.close(); print(n,flush=True)
    elif not os.path.exists(db): print('none',flush=True)
    else:
        try:
            c=sqlite3.connect(db); ok=c.execute('pragma integrity_check').fetchone()[0]; r=dict(c.execute('select k,count(*) from t group by k'))
            print('ok' if ok=='ok' else 'corrupt',*('%s=%d'%(k[:4],r[k]) for k in sorted(r) if k!='row'),'row=%d'%c.execute('select count(*) from t where v=?',(a[0],)).fetchone()[0],flush=True); c.close()
        except Exception as e: print(repr(e).replace(' ','_'),flush=True)
`

// Real SQLite commits, or puts a database there, at any moment of the step.
// What it was told is committed is there after it, in one whole database: the
// guest's or head's, or the one the program put there.
func TestSwapSQLiteWhileAProgramCommits(t *testing.T) {
	if err := exec.Command("python3", "-c", "import sqlite3").Run(); err != nil {
		t.Skip("needs python3 with sqlite3")
	}
	made := t.TempDir()
	cmd := exec.Command("python3", "-c", sqliteProgram, made)
	cmd.Stderr = os.Stderr
	in, _ := cmd.StdinPipe()
	outPipe, _ := cmd.StdoutPipe()
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { in.Close(); _ = cmd.Wait() })
	out := bufio.NewReader(outPipe)
	says := func() string {
		s, err := out.ReadString('\n')
		if err != nil {
			t.Fatalf("the program: %v", err)
		}
		return strings.TrimSpace(s)
	}
	says()
	long := time.Now().Add(-time.Hour)
	file := func(name string) []byte {
		b, err := os.ReadFile(made + "/" + name)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	for _, tc := range []struct {
		name, base string
		sidecars   []string
		acts       []string // suffix, staged: "" removes
	}{
		{"a database to head's", "base", nil, []string{"", "head.db"}},
		{"a database with a WAL to head's", "left", []string{"-wal", "-shm"}, []string{"", "left-one.db", "-shm", "", "-wal", "", "", "head.db"}},
		{"a database that head removed", "base", nil, []string{"", ""}},
		{"a database with a WAL that head removed", "left", []string{"-wal", "-shm"}, []string{"", "left-one.db", "-shm", "", "-wal", "", "", ""}},
	} {
		removes := tc.acts[len(tc.acts)-1] == ""
		n, seen := 0, map[string]int{}
		for end := time.Now().Add(6 * time.Second); time.Now().Before(end); n++ {
			g := &dbGuest{gapGuest: newGapGuest(t)}
			g.db = g.dir + "/x.db"
			for _, s := range []string{"", "-wal", "-journal", "-shm"} {
				f := sqliteFile{Path: g.db + s}
				if s == "" || slices.Contains(tc.sidecars, s) {
					g.put(f.Path, string(file(tc.base+".db"+s)))
					// Last written long before the volume's commit saw it: a
					// change within one tick of the clock does not show.
					if err := os.Chtimes(f.Path, long, long); err != nil {
						t.Fatal(err)
					}
					f.Was = stampOf(t, f.Path)
				}
				g.set.Files = append(g.set.Files, f)
			}
			for i := 0; i < len(tc.acts); i += 2 {
				a := sqliteAct{Path: g.db + tc.acts[i]}
				if tc.acts[i+1] != "" {
					a.Tmp = fmt.Sprintf("%s/.pt-repl.sync%d.tmp", g.dir, i)
					g.put(a.Tmp, string(file(tc.acts[i+1])))
					a.Staged = stagedStamp(t, a.Tmp)
				}
				g.set.Acts = append(g.set.Acts, a)
			}
			sent, points, from := false, 0, rand.Intn(3+6*len(g.set.Acts))
			start := func() {
				sent = true
				fmt.Fprintf(in, "go %s %d r%d\n", g.dir, rand.Intn(2000), n)
			}
			if from == 0 {
				start()
				time.Sleep(time.Duration(rand.Intn(3000)) * time.Microsecond)
			}
			between = func(string, string) {
				if points++; points == from {
					start()
				}
			}
			said := g.call()
			if !sent {
				start()
			}
			committed := says()
			fmt.Fprintf(in, "read %s r%d\n", g.dir, n)
			is := says()
			want := []string{"ok base=300", "ok left=300"} // the program was first
			if done := g.done(said); done && !removes {
				want = []string{"ok head=900"}
			} else if done {
				want = []string{"none", "ok", "ok mine=100"}
			} else if removes {
				want = append(want, "ok", "ok mine=100")
			}
			whose, row, _ := strings.Cut(is, " row=")
			if !slices.Contains(want, whose) || is != "none" && row != committed || is == "none" && committed != "0" {
				t.Errorf("%s: %v, the program committed %s: %s", tc.name, said, committed, is)
			}
			seen[said[len(said)-1]+", committed "+committed]++
			g.nothingLeft()
			_ = os.RemoveAll(g.dir)
		}
		between = func(string, string) {}
		t.Logf("%s: %d times, %v", tc.name, n, seen)
	}
}
