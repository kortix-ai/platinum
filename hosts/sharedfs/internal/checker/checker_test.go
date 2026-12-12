package checker

import (
	"fmt"
	"net"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// testStore: the in-memory store; Postgres with SFS_PG=dsn; or real
// FoundationDB with -tags fdb and SFS_FDB=1 (cluster file SFS_FDB_CLUSTER,
// keys under a fresh prefix, wiped afterwards).
func testStore(t *testing.T, prefix string) (metad.KV, string) {
	if os.Getenv("SFS_FDB") != "" {
		kv, err := metad.OpenKV("fdb", os.Getenv("SFS_FDB_CLUSTER"))
		if err != nil {
			t.Fatal(err)
		}
		p := fmt.Sprintf("%s-%d", prefix, time.Now().UnixNano())
		t.Cleanup(func() { metad.Wipe(kv, p, "v") })
		return kv, p
	}
	dsn := os.Getenv("SFS_PG")
	if dsn == "" {
		return metad.NewMemKV(), prefix
	}
	kv, err := metad.OpenKV("pg", dsn)
	if err != nil {
		t.Fatal(err)
	}
	if c, ok := kv.(interface{ Close() }); ok {
		t.Cleanup(c.Close)
	}
	return kv, fmt.Sprintf("%s-%d", prefix, time.Now().UnixNano())
}

func startMetad(t *testing.T) (string, string) {
	cfg := metad.DefaultConfig()
	kv, prefix := testStore(t, "chk")
	cfg.Prefix, cfg.Chunks, cfg.Fsync = prefix, t.TempDir(), false
	s, err := metad.New(cfg, kv)
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	t.Cleanup(s.Close)
	return ol.Addr().String(), hl.Addr().String()
}

func runShort(t *testing.T) ([]*Op, []Sub, map[string]string) {
	addr, http := startMetad(t)
	ops, subs, final, notes, counts, err := Run(Config{Addr: addr, HTTP: http, Vol: "v", Clients: 6, Holders: 2, Lockers: 3,
		Brancher: true, Names: 6, Duration: 8 * time.Second, Seed: 42, CrashOdds: 400, Stale: 2})
	if err != nil {
		t.Fatal(err)
	}
	for _, n := range notes {
		t.Log(n)
		if strings.HasPrefix(n, "ANOMALY") {
			t.Error(n)
		}
	}
	t.Logf("counts %v", counts)
	// stale pair 1 has a lease-holder writer; the reader's lookups in the
	// leased dir must never recall it
	if counts["stale_holder_publishes"] == 0 || counts["stale_holder_recalls"] != 0 || counts["stale_cached_checks"] == 0 {
		t.Errorf("stale pairs with a holder: publishes %d recalls %d cached checks %d", counts["stale_holder_publishes"], counts["stale_holder_recalls"], counts["stale_cached_checks"])
	}
	return ops, subs, final
}

func TestCleanRunHasNoAnomalies(t *testing.T) {
	ops, subs, final := runShort(t)
	rep := Check(ops, subs, final)
	t.Logf("ops=%d committed=%d windowed=%d reads=%d failed=%d batches=%d/%d locks=%d errnos=%v",
		rep.Ops, rep.Committed, rep.Windowed, rep.ReadsChecked, rep.FailedChecked, rep.Batches, rep.BatchOps, rep.LockIntervals, rep.Errnos)
	if rep.Committed < 200 || rep.ReadsChecked < 5 || rep.Batches == 0 || rep.LockIntervals == 0 {
		t.Fatalf("workload too thin: %+v", rep)
	}
	for _, a := range rep.Anomalies {
		t.Error(a)
	}
	// the checker must catch injected faults
	var victim *Op
	for _, o := range ops {
		if o.Resp != nil && o.Resp.Stamp != "" && o.Req.Op == wire2.OCreate {
			victim = o
			break
		}
	}
	saved := *victim.Resp
	victim.Resp.Errno = wire2.EEXIST // a committed op that "failed"
	victim.Resp.Stamp = ""
	if r := Check(ops, subs, final); len(r.Anomalies) == 0 {
		t.Error("checker missed a lost acknowledged create")
	}
	*victim.Resp = saved
	victim.Resp.Inode.Nlink = 7
	if r := Check(ops, subs, final); len(r.Anomalies) == 0 {
		t.Error("checker missed a wrong response")
	}
	*victim.Resp = saved
	for p := range final {
		final[p] = "x"
		break
	}
	if r := Check(ops, subs, final); len(r.Anomalies) == 0 {
		t.Error("checker missed a final-state difference")
	}
	// swap two committed stamps → real-time / model violation
	var a, b *Op
	for _, o := range ops {
		if o.Resp != nil && o.Resp.Stamp != "" && o.Req.Op != wire2.OBatch {
			if a == nil {
				a = o
			} else if o.Inv > a.Cmp {
				b = o
				break
			}
		}
	}
	a.Resp.Stamp, b.Resp.Stamp = b.Resp.Stamp, a.Resp.Stamp
	if r := Check(ops, subs, nil); len(r.Anomalies) == 0 {
		t.Error("checker missed a real-time order violation")
	}
}

// The same workload with every shared mutation held for company, so most
// of them commit in group transactions of several ops (sgroup.go).
func TestCleanRunSharedGroups(t *testing.T) {
	if os.Getenv("SFS_PG") != "" {
		t.Skip("no shared groups on Postgres: it groups every update itself")
	}
	metad.SetTestSharedWindow(3 * time.Millisecond)
	defer metad.SetTestSharedWindow(0)
	g0, o0 := metad.SharedGroupStats()
	ops, subs, final := runShort(t)
	rep := Check(ops, subs, final)
	g, o := metad.SharedGroupStats()
	t.Logf("ops=%d committed=%d failed=%d errnos=%v; shared groups %d carrying %d ops", rep.Ops, rep.Committed, rep.FailedChecked, rep.Errnos, g-g0, o-o0)
	if g-g0 == 0 || o-o0 < (g-g0)*5/4 {
		t.Fatalf("shared ops did not group: %d groups, %d ops", g-g0, o-o0)
	}
	for _, a := range rep.Anomalies {
		t.Error(a)
	}
}

// History GC (collapse, log and op trim) as a recurring fault while a
// time-travel reader walks checkpoints of a fork child: every session shows
// exactly its checkpoint or is refused; the live checks stay clean.
func TestTimeTravelUnderGC(t *testing.T) {
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "chk", t.TempDir(), false
	kv := metad.NewMemKV()
	s, err := metad.New(cfg, kv)
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	t.Cleanup(s.Close)
	gc := func() string {
		out := ""
		for _, vol := range []string{"v", "v-tt", "v-ttk"} {
			cut, err := metad.StampAtAge(kv, 300*time.Microsecond) // memKV: 300 commits back
			if err != nil {
				return err.Error()
			}
			st, err := metad.GC(kv, "chk", vol, cut, false)
			n, _ := metad.TrimLog(kv, "chk", vol, cut)
			out += fmt.Sprintf("%s: %+v log=%d err=%v; ", vol, st, n, err)
		}
		return out
	}
	var faults []Fault
	for i := 1; i <= 9; i++ {
		faults = append(faults, Fault{At: float64(i) / 10, Name: "gc", Fn: gc})
	}
	ops, subs, final, notes, counts, err := Run(Config{Addr: ol.Addr().String(), HTTP: hl.Addr().String(), Vol: "v", Clients: 4, Holders: 2,
		TimeTravel: true, Names: 6, Duration: 10 * time.Second, Seed: 7, Faults: faults})
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("counts %v", counts)
	for _, n := range notes {
		if strings.HasPrefix(n, "ANOMALY") {
			t.Error(n)
		} else if strings.HasPrefix(n, "fault") {
			t.Log(n)
		}
	}
	if counts["tt-reads"] < 5 || counts["tt-refused"]+counts["tt-hello-refused"] == 0 { // (a loaded -race box manages ~20 reads)
		t.Fatalf("time travel too thin: %v", counts)
	}
	for _, a := range Check(ops, subs, final).Anomalies {
		t.Error(a)
	}
}
