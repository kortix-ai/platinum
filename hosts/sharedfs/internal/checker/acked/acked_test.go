package acked

import (
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/client2"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
	"net"
)

func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == "check-acked-child" {
		if err := AckedChildMain(os.Args[2:]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func TestAckedUnderLongPartitions(t *testing.T) {
	if testing.Short() {
		t.Skip("long")
	}
	// A run must exercise the loss path: a conflicting write landing while
	// a holder has acknowledged-but-unflushed ops, i.e. a reported loss of
	// an op the harness saw acknowledged (a loss of an op whose holder died
	// before logging its result does not count: the self-checks below need
	// an acknowledged one). Whether a round has one depends on timing, so up
	// to 8 rounds (fresh metad, new seed). Every round must be clean.
	var rep *AckedReport
	for round := 0; round < 8; round++ {
		rep = runAckedOnce(t, int64(7+round))
		for _, a := range rep.Anomalies {
			t.Error(a)
		}
		if t.Failed() {
			return
		}
		if rep.Acked >= 200 && hasLostAcked(rep) && rep.DurableAcked > 0 {
			break
		}
		t.Logf("round %d had no reported loss (acked=%d durable=%d): another round", round, rep.Acked, rep.DurableAcked)
	}
	if rep.Acked < 200 || !hasLostAcked(rep) || rep.DurableAcked == 0 {
		t.Fatalf("no round exercised the loss path: acked=%d durable=%d lost=%d", rep.Acked, rep.DurableAcked, rep.ReportedLost)
	}
	// the checker must catch an unreported loss, a lost durable op and a
	// loss without a conflicting change
	recheck := func(mut func(in *AckedInput) bool) int {
		r := &AckedReport{}
		for _, in := range rep.Inputs {
			cp := in
			cp.Lines = append([]aline(nil), in.Lines...)
			cp.Conflicts = append([]Conflict(nil), in.Conflicts...)
			mut(&cp)
			CheckAcked(cp.ID, cp.Lines, cp.Final, cp.Conflicts, r)
		}
		return len(r.Anomalies)
	}
	if n := recheck(func(in *AckedInput) bool {
		for i := range in.Lines {
			if in.Lines[i].Ph == "lost" {
				in.Lines[i].Ph = "x" // the client "forgot" to report
			}
		}
		return true
	}); n == 0 {
		t.Error("checker missed an unreported loss")
	}
	if n := recheck(func(in *AckedInput) bool { in.Conflicts = nil; return true }); n == 0 {
		t.Error("checker missed a loss without a conflicting change")
	}
	if n := recheck(func(in *AckedInput) bool {
		a, ok := lostAckedOp(in.Lines)
		if !ok {
			return false
		}
		// an fsync of its dir called right after it returned (before the loss)
		fake := uint64(1) << 60
		in.Lines = append(in.Lines, aline{Ph: "intent", Kind: "fsync", Dir: a.Dir, T: a.T + 1, Seq: fake},
			aline{Ph: "result", Kind: "fsync", Dir: a.Dir, Upto: a.Seq, T: a.T + 2, Seq: fake})
		return true
	}); n == 0 {
		t.Error("checker missed a lost durable op")
	}
	_ = strings.TrimSpace
}

// ackedDir: SFS_ACKED_DIR keeps the logs of failed runs (one subdir per run).
func ackedDir(t *testing.T) string {
	if d := os.Getenv("SFS_ACKED_DIR"); d != "" {
		// a unique dir per run: concurrent runs that share SFS_ACKED_DIR
		// must not share caches, journals or histories (a time-based name
		// collides: macOS clocks have microsecond resolution)
		os.MkdirAll(d, 0o755)
		sub, err := os.MkdirTemp(d, fmt.Sprintf("run-%d-", time.Now().UnixNano()))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if !t.Failed() {
				os.RemoveAll(sub)
			}
		})
		return sub
	}
	return t.TempDir()
}

func runAckedOnce(t *testing.T, seed int64) *AckedReport {
	cfg := metad.DefaultConfig()
	kv, prefix := testStore(t, "acked")
	cfg.Prefix, cfg.Chunks, cfg.Fsync = prefix, t.TempDir(), false
	cfg.LeaseTTL, cfg.Cool = 2*time.Second, time.Second
	s, err := metad.New(cfg, kv)
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	defer s.Close()
	exe, _ := os.Executable()
	rep, err := RunAcked(AckedConfig{Addr: ol.Addr().String(), HTTP: hl.Addr().String(), Vol: "acked", Holders: 3,
		Duration: 60 * time.Second, TTL: 2 * time.Second, ReqTimeout: 1500 * time.Millisecond, Faults: 12,
		KillShare: 0.2, ShortShare: 0.1, ConflictOdds: 1, Dir: ackedDir(t), Exe: exe, Seed: seed, Logf: t.Logf})
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("seed=%d ops=%d acked=%d durable=%d reported_lost=%d unreported=%d conflicts=%d per=%v",
		seed, rep.Ops, rep.Acked, rep.DurableAcked, rep.ReportedLost, rep.UnreportedLost, rep.Conflicts, rep.PerHolder)
	return rep
}

// lostAckedOp finds an acknowledged op the holder reported lost, by the same
// rules CheckAcked matches losses: create/unlink/rename by name, a write by
// its publish (inode + ack time inside the op), or a write folded into a
// lost create of its inode, or a create whose first content (its publish)
// was lost. Runs whose only losses are publishes need these rules: the
// self-check must always have something to inject.
func lostAckedOp(lines []aline) (aline, bool) {
	var lost []client2.LostOp
	intentT := map[uint64]int64{}
	for _, a := range lines {
		switch a.Ph {
		case "lost":
			lost = append(lost, a.Lost...)
		case "intent":
			intentT[a.Seq] = a.T
		}
	}
	for _, a := range lines {
		if a.Ph != "result" || a.Errno != 0 {
			continue
		}
		for _, l := range lost {
			switch a.Kind {
			case "create", "unlink", "rename":
				if l.Op == a.Kind && l.Parent == a.Dir && l.Name == a.Name && l.Name2 == a.Name2 {
					return a, true
				}
				// create + write + close whose data publish alone was lost
				if a.Kind == "create" && l.Op == wire2.OPublish && l.Ino == a.Ino && l.AckNs >= intentT[a.Seq] && l.AckNs <= a.T {
					return a, true
				}
			case "write":
				if l.Op == wire2.OPublish && l.Ino == a.Ino && l.AckNs >= intentT[a.Seq] && l.AckNs <= a.T {
					return a, true
				}
				if l.Op == wire2.OCreate && l.NewIno == a.Ino && l.AckNs <= a.T {
					return a, true
				}
			}
		}
	}
	return aline{}, false
}

func hasLostAcked(rep *AckedReport) bool {
	for _, in := range rep.Inputs {
		if _, ok := lostAckedOp(in.Lines); ok {
			return true
		}
	}
	return false
}

// The client-level read check (runPair) on its own: one holder with its
// shared-mode writer/reader pair, opens paused 2 ms so the writer's rename
// events land inside them. Every read must return a whole version of its
// inode. On a client that keeps a dropped data cache through an open, the
// reads come back empty and this fails.
func TestPairReadsWholeVersions(t *testing.T) {
	if testing.Short() {
		t.Skip("long")
	}
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "acked", t.TempDir(), false
	s, err := metad.New(cfg, metad.NewMemKV())
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	t.Cleanup(s.Close)
	exe, _ := os.Executable()
	rep, err := RunAcked(AckedConfig{Addr: ol.Addr().String(), HTTP: hl.Addr().String(), Vol: "pair", Holders: 1,
		Duration: 15 * time.Second, TTL: 2 * time.Second, ReqTimeout: 1500 * time.Millisecond, Faults: 0,
		Dir: ackedDir(t), Exe: exe, Seed: 3, Logf: t.Logf, OpenPause: 2 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	reads := 0
	for _, m := range rep.PerHolder {
		reads += m["reads"]
	}
	t.Logf("reads checked %d, anomalies %d", reads, len(rep.Anomalies))
	for _, a := range rep.Anomalies {
		t.Error(a)
	}
	if reads < 100 {
		t.Fatalf("only %d reads checked", reads)
	}
}

// The client-level "never contradict the server" check (runProof) on its
// own: one holder, two racing shared-mode clients. A client that answers the
// lookup after mkdir -> EEXIST (or unlink -> ENOENT, rmdir -> ENOTEMPTY,
// rename-noreplace -> EEXIST) from a cache its stream has not brought up to
// date fails it.
func TestProofLookupsAgree(t *testing.T) {
	if testing.Short() {
		t.Skip("long")
	}
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "acked", t.TempDir(), false
	s, err := metad.New(cfg, metad.NewMemKV())
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	t.Cleanup(s.Close)
	exe, _ := os.Executable()
	rep, err := RunAcked(AckedConfig{Addr: ol.Addr().String(), HTTP: hl.Addr().String(), Vol: "proof", Holders: 1,
		Duration: 12 * time.Second, TTL: 2 * time.Second, ReqTimeout: 1500 * time.Millisecond, Faults: 0,
		Dir: ackedDir(t), Exe: exe, Seed: 5, Logf: t.Logf})
	if err != nil {
		t.Fatal(err)
	}
	proofs := 0
	for _, m := range rep.PerHolder {
		proofs += m["proofs"]
	}
	t.Logf("proofs checked %d, anomalies %d", proofs, len(rep.Anomalies))
	for i, a := range rep.Anomalies {
		if i < 10 {
			t.Error(a)
		}
	}
	if proofs < 30 { // a loaded box manages ~100 in 12 s
		t.Fatalf("only %d proofs checked", proofs)
	}
}

// testStore: the in-memory store, or Postgres with SFS_PG=dsn (keys under
// a fresh prefix).
func testStore(t *testing.T, prefix string) (metad.KV, string) {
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
