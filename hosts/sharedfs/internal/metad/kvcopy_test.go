package metad

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// The source is a real PostgreSQL store (SFS_KVCOPY_PG: a scratch database
// whose sharedfs schema the test empties; it copies the whole store), built
// by a metad serving it; the target is the in-memory store.

func kvcopyDSN(t *testing.T) string {
	dsn := os.Getenv("SFS_KVCOPY_PG")
	if dsn == "" {
		t.Skip("needs SFS_KVCOPY_PG (a scratch database: the test empties its sharedfs schema)")
	}
	t.Setenv("SFS_PG_CREATE", "1")
	t.Setenv("SFS_PG_CONNS", "3")
	t.Setenv("SFS_PG_HICONNS", "2")
	return dsn
}

func pgExec(t *testing.T, dsn string, sql string, args ...any) {
	t.Helper()
	c, err := pgToolConn(context.Background(), dsn, "sfs-kvcopy-test")
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(context.Background())
	if _, err := c.Exec(context.Background(), sql, args...); err != nil {
		t.Fatal(err)
	}
}

func pgCount(t *testing.T, dsn string, sql string, args ...any) int64 {
	t.Helper()
	c, err := pgToolConn(context.Background(), dsn, "sfs-kvcopy-test")
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(context.Background())
	var n int64
	if err := c.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func openPg(t *testing.T, dsn string) *pgKV {
	t.Helper()
	kv, err := OpenKV("pg", dsn)
	if err != nil {
		t.Fatal(err)
	}
	return kv.(*pgKV)
}

// waitNoMetad: the store's metad sessions (closed pools) have left.
func waitNoMetad(t *testing.T, dsn string) {
	t.Helper()
	c, err := pgToolConn(context.Background(), dsn, "sfs-kvcopy-test")
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(context.Background())
	for end := time.Now().Add(10 * time.Second); ; time.Sleep(50 * time.Millisecond) {
		if pgNoMetad(context.Background(), c) == nil {
			return
		}
		if time.Now().After(end) {
			t.Fatal(pgNoMetad(context.Background(), c))
		}
	}
}

type kvcopyFixture struct {
	dsn       string
	prefix    string
	filesKey  []byte // ("stat", "files") of volume v
	headKey   []byte
	dir       uint64 // /d
	blobFile  uint64 // a small file stored as a blob row
	xattrFile uint64
	lockFile  uint64
	files     int64 // the files counter as Postgres reads it
}

// buildPgStore empties the scratch store and fills it through a metad:
// creates (inline and small-blob contents), renames, an unlink, a
// directory lease, a lock, xattrs, a snapshot with writes after it, and a
// fork with writes of its own. Every counter stays below the compaction
// threshold, so its deltas are still kvd rows.
func buildPgStore(t *testing.T) *kvcopyFixture {
	dsn := kvcopyDSN(t)
	f := &kvcopyFixture{dsn: dsn, prefix: "sfs"}
	// the schema (SFS_PG_CREATE) on first use, then an empty store
	openPg(t, dsn).Close()
	pgExec(t, dsn, `TRUNCATE kv, kvd; UPDATE sfs_heads SET s = 0`)

	kv := openPg(t, dsn)
	cfg := DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = f.prefix, t.TempDir(), false
	s, err := New(cfg, kv)
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	c := dialNC(t, mustDial(t, ol.Addr().String()), "v", "A", false, "")

	small := bytes.Repeat([]byte("small file body. "), 8) // > InlineKeep: a blob row
	d := c.ok(mkdir(wire2.RootIno, "d")).Inode.Ino
	var inos []uint64
	for i := 0; i < 8; i++ {
		cr := create(d, fmt.Sprintf("f%d", i))
		if i%2 == 0 {
			cr.Data, cr.Size = small, int64(len(small))
		} else {
			cr.Data, cr.Size = []byte("tiny"), 4
		}
		inos = append(inos, c.ok(cr).Inode.Ino)
	}
	f.dir = d
	f.blobFile, f.xattrFile, f.lockFile = inos[0], inos[1], inos[2]
	c.ok(wire2.Req{Op: wire2.ORename, Parent: d, Name: "f3", Parent2: wire2.RootIno, Name2: "moved"})
	c.ok(wire2.Req{Op: wire2.OSetxattr, Ino: f.xattrFile, Name: "user.tag", Data: []byte("blue")})
	if r := c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OSnapshot, Name: "s1"}}); r.Errno != 0 {
		t.Fatalf("snapshot: %+v", r.Resp)
	}
	// after the snapshot: the live tree and the snapshot differ
	c.ok(wire2.Req{Op: wire2.OUnlink, Parent: d, Name: "f7"})
	c.ok(wire2.Req{Op: wire2.OSetxattr, Ino: f.xattrFile, Name: "user.tag", Data: []byte("green")})
	c.ok(wire2.Req{Op: wire2.OPublish, Ino: inos[4], Size: int64(len(small)) + 1, Data: append([]byte("x"), small...)})
	if r := c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLock, Ino: f.lockFile}, LockKind: wire2.LockPosix, LockType: wire2.LockWrite, LockStart: 0, LockLen: 10, LockOwner: 7}); r.Errno != 0 {
		t.Fatalf("lock: %+v", r.Resp)
	}
	if r := c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLease, Ino: d}}); r.Errno != 0 {
		t.Fatalf("lease: %+v", r.Resp)
	}
	c.fork("kid", "")
	k := e2kid(t, ol.Addr().String())
	k.ok(create(wire2.RootIno, "kid-only"))
	st := c.ok(wire2.Req{Op: wire2.OStatfs}).Statfs
	f.files = st.Files
	vk, err := volKeys(kv, f.prefix, "v", false)
	if err != nil {
		t.Fatal(err)
	}
	f.filesKey, f.headKey = vk.stat("files"), vk.head()
	s.Close()
	kv.Close()
	waitNoMetad(t, dsn)

	if n := pgCount(t, dsn, `SELECT count(*) FROM kvd WHERE k = $1`, f.filesKey); n == 0 {
		t.Fatal("the files counter has no delta rows: the fixture does not exercise them")
	}
	if n := pgCount(t, dsn, `SELECT count(*) FROM kv WHERE k = $1`, f.headKey); n != 0 {
		t.Fatal("a stored head row: the fixture does not exercise synthesized heads")
	}
	return f
}

func e2kid(t *testing.T, addr string) *tc {
	return dialNC(t, mustDial(t, addr), "kid", "K", false, "")
}

func later() time.Time { return time.Now().Add(time.Hour) } // past every lease, lock and clock mark

func setVersion(kv *memKV, v uint64) {
	kv.mu.Lock()
	kv.version = v
	kv.mu.Unlock()
}

func pointRead(t *testing.T, kv KV, k []byte) []byte {
	t.Helper()
	r, err := kv.Read(func(tx Tx) (any, error) { return must(tx.Get(k)), nil })
	if err != nil {
		t.Fatal(err)
	}
	b, _ := r.([]byte)
	return b
}

// oldCopyStore is the copy this replaced, kept to show what it lost: it
// copied what a range read returns (kv rows: deltas unfolded, kvd-only keys
// and heads missing) and compared range reads, which agree with it.
func oldCopyStore(t *testing.T, src, dst KV) {
	for begin := copyBegin; ; {
		page, err := readPage(src, begin)
		if err != nil {
			t.Fatal(err)
		}
		dst.Update(func(tx Tx) (any, error) {
			for _, p := range page {
				tx.Set(p.Key, p.Value)
			}
			return nil, nil
		})
		if len(page) < copyPage {
			break
		}
		begin = append(append([]byte(nil), page[len(page)-1].Key...), 0)
	}
}

func oldCompareStores(t *testing.T, a, b KV) bool {
	da, na, err := storeDigest(a)
	if err != nil {
		t.Fatal(err)
	}
	db, nb, err := storeDigest(b)
	if err != nil {
		t.Fatal(err)
	}
	return da == db && na == nb
}

// TestCopyFromPgFoldsDeltasAndHeads: the counter a Postgres point read
// folds from kvd, and the head it answers from sfs_heads, arrive on the
// target; the old range copy lost both while its own comparison passed,
// and the verifier catches that copy.
func TestCopyFromPgFoldsDeltasAndHeads(t *testing.T) {
	f := buildPgStore(t)
	src := openPg(t, f.dsn)
	if got := leInt(pointRead(t, src, f.filesKey)); got != f.files || got == 0 {
		t.Fatalf("source files counter %d, statfs %d", got, f.files)
	}
	srcHead := pointRead(t, src, f.headKey)
	if srcHead == nil {
		t.Fatal("source head")
	}

	// the old copy
	old := NewMemKV()
	oldCopyStore(t, src, old)
	if !oldCompareStores(t, src, old) {
		t.Fatal("the old comparison should agree with the old copy")
	}
	if got := leInt(pointRead(t, old, f.filesKey)); got == f.files {
		t.Fatalf("old copy kept the files counter (%d): the fixture does not reproduce the loss", got)
	}
	if pointRead(t, old, f.headKey) != nil {
		t.Fatal("old copy has a head: the fixture does not reproduce the loss")
	}
	rep, err := VerifyStores(src, old, VerifyOptions{})
	if !errors.Is(err, errStoresDiffer) || !sampled(rep, "counters stat") || !sampled(rep, "head and record") {
		t.Fatalf("verifier on the old copy: %v %v", err, rep.Samples)
	}

	// the new copy (no metad session connected: the source is closed)
	src.Close()
	waitNoMetad(t, f.dsn)
	ctx := context.Background()
	dst := NewMemKV()
	st, err := CopyFromPg(ctx, f.dsn, dst, CopyOptions{Now: later})
	if err == nil || !strings.Contains(err.Error(), "advanceversion") {
		t.Fatalf("target behind the source: %v, want a refusal naming advanceversion", err)
	}
	if st.SrcStamp < 1_000_000_000 || st.DeltaKeys == 0 || st.Heads < 2 || st.Volumes != 2 {
		t.Fatalf("dry-run stats: %+v", st)
	}
	setVersion(dst, st.SrcStamp+copyMaxAhead+1)
	if _, err := CopyFromPg(ctx, f.dsn, dst, CopyOptions{Now: later}); err == nil || !strings.Contains(err.Error(), "new cluster") {
		t.Fatalf("target far ahead: %v, want a refusal", err)
	}
	setVersion(dst, st.AdvanceTo())
	if _, err := CopyFromPg(ctx, f.dsn, dst, CopyOptions{}); err == nil || !strings.Contains(err.Error(), "not quiet") {
		t.Fatalf("a lease, lock and clock mark just now: %v, want a refusal", err)
	}
	dry, err := CopyFromPg(ctx, f.dsn, dst, CopyOptions{Now: later})
	if err != nil {
		t.Fatal(err)
	}
	if n, _ := readPage(dst, copyBegin); len(n) != 0 {
		t.Fatal("the dry run wrote")
	}
	busy := openPg(t, f.dsn) // a metad connected
	if _, err := CopyFromPg(ctx, f.dsn, dst, CopyOptions{Apply: true, Now: later}); err == nil || !strings.Contains(err.Error(), "session") {
		t.Fatalf("a metad connected: %v, want a refusal", err)
	}
	busy.Close()
	waitNoMetad(t, f.dsn)
	st, err = CopyFromPg(ctx, f.dsn, dst, CopyOptions{Apply: true, Now: later})
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("copy: %+v", st)
	if st.Keys != dry.Keys || st.Digest != dry.Digest {
		t.Fatalf("copy %+v, dry run %+v", st, dry)
	}
	if got := leInt(pointRead(t, dst, f.filesKey)); got != f.files {
		t.Fatalf("target files counter %d, want %d", got, f.files)
	}
	if !bytes.Equal(pointRead(t, dst, f.headKey), srcHead) {
		t.Fatal("target head")
	}
	if pointRead(t, dst, pgModeKey) != nil {
		t.Fatal("the source backend's own key was copied")
	}
	if _, err := CopyFromPg(ctx, f.dsn, dst, CopyOptions{Apply: true, Now: later}); err == nil || !strings.Contains(err.Error(), "not empty") {
		t.Fatalf("second copy: %v, want refusal (target not empty)", err)
	}

	src = openPg(t, f.dsn)
	defer src.Close()
	rep, err = VerifyStores(src, dst, VerifyOptions{})
	t.Logf("verify: %+v", rep)
	if err != nil {
		t.Fatalf("verify: %v %v", err, rep.Samples)
	}
	if rep.Volumes != 2 || rep.Forks < 2 || rep.Snapshots < 1 || rep.Inodes < 8 || rep.Counters == 0 {
		t.Fatalf("verify checked too little: %+v", rep)
	}

	// every kind of loss is caught
	k, err := volKeys(dst, f.prefix, "v", false)
	if err != nil {
		t.Fatal(err)
	}
	blobIn := inodeOf(t, dst, k, f.blobFile)
	cases := []struct {
		name, want string
		mut        func(tx Tx)
	}{
		{"files counter", "counters stat", func(tx Tx) { tx.Add(f.filesKey, -1) }},
		{"head", "head and record", func(tx Tx) { tx.Clear(f.headKey) }},
		{"small-file contents", "getattr ino", func(tx Tx) { tx.Set(dstBlobKey(f.prefix, blobIn.C1), []byte("garbage")) }},
		{"xattr", "getxattrs ino", func(tx Tx) {
			tx.Set(k.vcur(kX, f.xattrFile), []byte(`[{"n":"user.tag","v":"cmVk"}]`))
		}},
		{"lock", "rows lk", func(tx Tx) { tx.Clear(k.lk(f.lockFile)) }},
		{"history (snapshot and fork reads)", "at snapshot s1", func(tx Tx) {
			// d/f7, unlinked after the snapshot: only its history holds it
			b, e := prefixRange(k.vhist(kD, f.dir, "f7"))
			tx.ClearRange(b, e)
		}},
	}
	for _, tc := range cases {
		bad := cloneMem(dst)
		bad.Update(func(tx Tx) (any, error) { tc.mut(tx); return nil, nil })
		rep, err := VerifyStores(src, bad, VerifyOptions{})
		if !errors.Is(err, errStoresDiffer) || !sampled(rep, tc.want) {
			t.Fatalf("%s: %v, samples %v (want one naming %q)", tc.name, err, rep.Samples, tc.want)
		}
		t.Logf("%s caught: %d differences, first: %s", tc.name, rep.Differences, rep.Samples[0])
	}
}

func sampled(rep VerifyReport, s string) bool {
	for _, x := range rep.Samples {
		if strings.Contains(x, s) {
			return true
		}
	}
	return false
}

func dstBlobKey(prefix, sha string) []byte {
	s := &Server{cfg: Config{Prefix: prefix}}
	raw, _ := hex.DecodeString(sha)
	return s.blobKey(raw)
}

func inodeOf(t *testing.T, kv KV, k *keys, ino uint64) *wire2.Inode {
	t.Helper()
	in, err := decInode(pointRead(t, kv, k.inode(ino)))
	if err != nil || in == nil || in.C1 == "" {
		t.Fatalf("inode %d: %+v %v (want a small-file blob)", ino, in, err)
	}
	return in
}

func cloneMem(kv *memKV) *memKV {
	c := NewMemKV()
	kv.mu.Lock()
	for k, v := range kv.data {
		c.data[k] = append([]byte(nil), v...)
	}
	c.version = kv.version
	kv.mu.Unlock()
	c.dirty = true
	return c
}

// Rows that no read returns are compared too: of a copy without one of them a
// metad serves everything, and does not know what the row was there to say.
func TestVerifyComparesTheRowsNoReadReturns(t *testing.T) {
	e := newEnvOn(t, NewMemKV(), "sfs", nil)
	a := e.dial("v", "A", false, "")
	a.ok(create(root, "f"))
	v, _, err := e.s.volume("v", false)
	if err != nil {
		t.Fatal(err)
	}
	src := cloneMem(e.kv.(*memKV))
	for name, key := range map[string][]byte{"opfloor": v.k.opFloor(), "lke": v.k.lke("A", "e1", 1)} {
		dst := cloneMem(src)
		dst.Update(func(tx Tx) (any, error) { tx.Set(key, []byte("x")); return nil, nil })
		rep, err := VerifyStores(src, dst, VerifyOptions{NoFork: true})
		if !errors.Is(err, errStoresDiffer) || !sampled(rep, hex.EncodeToString([]byte(name))) {
			t.Errorf("a row %q in one of them: %v, samples %v", name, err, rep.Samples)
		}
	}
}

// TestCopyFromPgRefusesKvdOnlyLoss: a counter that only ever had deltas
// (no kv row) is copied with its folded value.
func TestCopyFromPgRefusesKvdOnlyLoss(t *testing.T) {
	dsn := kvcopyDSN(t)
	openPg(t, dsn).Close()
	pgExec(t, dsn, `TRUNCATE kv, kvd; UPDATE sfs_heads SET s = 0`)
	kv := openPg(t, dsn)
	// a counter that exists only as delta rows (never Set)
	key := cat(pack("sfs", "v"), pack("stat", "files"))
	vk := cat(pack("sfs", "v"), pack("vol"))
	kv.Update(func(tx Tx) (any, error) { tx.Set(vk, []byte(`{"root":1}`)); return nil, nil })
	for i := 0; i < 7; i++ {
		kv.Update(func(tx Tx) (any, error) { tx.Add(key, 1); return nil, nil })
	}
	kv.Close()
	waitNoMetad(t, dsn)
	if n := pgCount(t, dsn, `SELECT count(*) FROM kv WHERE k = $1`, key); n != 0 {
		t.Fatal("the counter has a kv row")
	}
	dst := NewMemKV()
	dry, _ := CopyFromPg(context.Background(), dsn, dst, CopyOptions{Now: later})
	setVersion(dst, dry.AdvanceTo())
	st, err := CopyFromPg(context.Background(), dsn, dst, CopyOptions{Apply: true, Now: later})
	if err != nil {
		t.Fatal(err)
	}
	if st.DeltaOnly != 1 || leInt(pointRead(t, dst, key)) != 7 {
		t.Fatalf("kvd-only counter: %+v, target %d", st, leInt(pointRead(t, dst, key)))
	}
	if pointRead(t, dst, cat(pack("sfs", "v"), pack("head"))) == nil {
		t.Fatal("no head for the volume")
	}
}

// The verifier only reads: after VerifyStores the source store is byte for
// byte what it was (every key, every value, the commit version), so the
// source stays the exact rollback point of a copy. A server it opens over a
// store must write nothing there, not even a marker of its own.
func TestVerifyLeavesSourceUntouched(t *testing.T) {
	src := NewMemKV()
	cfg := DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfs", t.TempDir(), false
	s, err := New(cfg, src)
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	e := &tenv{t: t, s: s, kv: src, prefix: "sfs", ops: ol.Addr().String(), http: hl.Addr().String()}
	a := e.dial("v", "A", false, "")
	d := a.ok(mkdir(root, "d")).Inode.Ino
	for i := range 5 {
		body := []byte(fmt.Sprintf("content %d", i))
		r := create(d, fmt.Sprintf("f%d", i))
		r.Data, r.Size = body, int64(len(body))
		a.ok(r)
	}
	s.Close()
	// a store from before store markers (what a copy's source can be): the
	// verifier's server must not mark it
	src.mu.Lock()
	delete(src.data, string(storeKey("sfs")))
	src.dirty = true
	src.mu.Unlock()

	dst := cloneMem(src)
	before := cloneMem(src)
	rep, err := VerifyStores(src, dst, VerifyOptions{NoFork: true})
	if err != nil {
		t.Fatal(err)
	}
	if rep.Differences != 0 || rep.Inodes == 0 {
		t.Fatalf("verify of a store against its clone: %+v", rep)
	}
	src.mu.Lock()
	defer src.mu.Unlock()
	if src.version != before.version {
		t.Fatalf("source commit version %d -> %d: the verifier wrote to it", before.version, src.version)
	}
	if len(src.data) != len(before.data) {
		t.Fatalf("source has %d keys, had %d: the verifier wrote to it", len(src.data), len(before.data))
	}
	for k, v := range before.data {
		if w, ok := src.data[k]; !ok || !bytes.Equal(v, w) {
			t.Fatalf("source key %x changed by the verifier", k)
		}
	}
}
