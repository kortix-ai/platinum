package metad

import (
	"bytes"
	"context"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
	"github.com/kortix-ai/platinum/hosts/volfmt"
)

// s3Env: a metad on memKV with the S3 tier on a fake bucket (bucket bkt,
// object prefix t/).
func s3Env(t *testing.T) (*tenv, *fakeS3) {
	f, url := newFakeS3(t)
	e := newEnv(t, func(c *Config) {
		c.S3Endpoint, c.S3Region, c.S3Bucket, c.S3Prefix = url, "fr-par", "bkt", "t/"
		c.S3Access, c.S3Secret = "AK", "SK"
	})
	e.fake = f
	useKV(url, e.kv, e.prefix)
	return e, f
}

// stored uploads chunk b through metad's HTTP and waits for its recipe.
func (e *tenv) stored(b []byte) string {
	putChunk(e.t, e.http, b)
	waitFor(e.t, "upload", func() bool { return e.s.chunks.pending.Load() == 0 })
	return shaHex(b)
}

func (e *tenv) sweep(at time.Time, mod func(*SweepConfig)) SweepStats {
	e.t.Helper()
	cfg := SweepConfig{clock: at, Confirm: time.Minute}
	if f := e.fake; f != nil { // trash copies the run makes are as old as its clock
		f.setNow(at)
		defer f.setNow(time.Time{})
	}
	if mod != nil {
		mod(&cfg)
	}
	st, err := Sweep(e.kv, e.prefix, e.s.chunks.s3, cfg)
	if err != nil {
		e.t.Fatalf("sweep: %v (%+v)", err, st)
	}
	return st
}

func (e *tenv) recipeIn(f *fakeS3, sha string) bool {
	m, _ := e.s.chunks.recipesGet([]volfmt.SHA{mustSHA(sha)})
	return m[mustSHA(sha)] != nil
}

// A chunk a file names survives every run; one nothing names is marked by
// one run and deleted by a later one, then its pack; trash comes back when
// a reach source names the chunk again, and old trash is purged.
func TestSweepMarkAndSweep(t *testing.T) {
	e, f := s3Env(t)
	c := e.dial("v", "A", false, "")
	live := randChunk(600 << 10)
	ls := e.stored(live)
	fi := c.ok(create(root, "f")).Inode.Ino
	c.ok(wire2.Req{Op: wire2.OPublish, Ino: fi, Size: int64(len(live)), Chunks: []string{ls}})
	dead := e.stored(randChunk(500 << 10)) // uploaded, never published (a writer that died)
	if f.countKind("packs") != 2 {
		t.Fatalf("%d packs", f.countKind("packs"))
	}
	now := time.Now().Add(72 * time.Hour) // past every trash window and claim
	st := e.sweep(now, nil)
	if st.Marked != 1 || st.Deleted != 0 || !e.recipeIn(f, dead) {
		t.Fatalf("first run must only mark the dead chunk: %+v", st)
	}
	st = e.sweep(now.Add(2*time.Minute), nil)
	if st.Deleted != 1 || e.recipeIn(f, dead) || !e.recipeIn(f, ls) || f.countKind("trash/recipes") != 1 {
		t.Fatalf("second run moves the dead recipe to trash: %+v", st)
	}
	if st.Marked != 0 || f.countKind("packs") != 2 {
		t.Fatalf("a pack a trash recipe names is kept: %+v", st)
	}
	// the live file still reads cold
	e.s.chunks.DropCache(true)
	if got, err := e.s.chunks.GetRaw(ls); err != nil || !bytes.Equal(got, live) {
		t.Fatalf("live chunk after sweeps: %v", err)
	}
	// a snapshot (reach source) names the dead chunk: it comes back
	RegisterReach("test-history", func(_ context.Context, emit func(string)) error { emit(dead); return nil })
	defer RegisterReach("test-history", nil)
	st = e.sweep(now.Add(4*time.Minute), nil)
	if st.FromSources != 1 || st.Restored != 1 || !e.recipeIn(f, dead) || f.countKind("trash/recipes") != 0 {
		t.Fatalf("restore: %+v", st)
	}
	e.s.chunks.DropCache(true)
	if _, err := e.s.chunks.GetRaw(dead); err != nil {
		t.Fatalf("restored chunk: %v", err)
	}
	// unnamed again: marked, moved to trash, purged a trash window later;
	// then its pack, which nothing names any more, is marked and deleted
	RegisterReach("test-history", nil)
	later := now.Add(60 * time.Hour)
	e.sweep(later, nil)
	e.sweep(later.Add(2*time.Minute), nil)
	if e.recipeIn(f, dead) || f.countKind("trash/recipes") != 1 {
		t.Fatalf("second deletion: trash %d", f.countKind("trash/recipes"))
	}
	end := later.Add(100 * time.Hour)
	if st = e.sweep(end, nil); st.Purged != 1 || f.countKind("trash/recipes") != 0 || !e.recipeIn(f, ls) {
		t.Fatalf("purge: %+v", st)
	}
	if st = e.sweep(end.Add(2*time.Minute), nil); st.Marked != 1 {
		t.Fatalf("unnamed pack not marked: %+v", st)
	}
	st = e.sweep(end.Add(4*time.Minute), nil)
	if st.DeletedPacks != 1 || f.countKind("packs") != 1 || f.countKind("trash/packs") != 1 {
		t.Fatalf("dead chunk's pack: %+v packs=%d", st, f.countKind("packs"))
	}
	e.s.chunks.DropCache(true)
	if got, err := e.s.chunks.GetRaw(ls); err != nil || !bytes.Equal(got, live) {
		t.Fatalf("live chunk after the pack sweep: %v", err)
	}
}

// TestSweepReclaimRace: a chunk the sweep has decided to delete is
// re-referenced (a client is told metad has it, so it publishes without
// uploading) between the decision and the delete. The state row's fence
// keeps it; without the fence the chunk is gone from S3 while a file names
// it, and once the local copy is evicted the file cannot be read.
func TestSweepReclaimRace(t *testing.T) {
	for _, fenced := range []bool{true, false} {
		e, f := s3Env(t)
		x := randChunk(400 << 10)
		xs := e.stored(x)
		now := time.Now().Add(72 * time.Hour)
		e.sweep(now, nil) // marks x: nothing names it
		// days pass: this process's memory of claiming x at upload is gone
		e.s.chunks.claims = claimCache{}
		c := e.dial("v", "A", false, "")
		fi := c.ok(create(root, "f")).Inode.Ino
		e.sweep(now.Add(2*time.Minute), func(cfg *SweepConfig) {
			cfg.noFence = !fenced
			cfg.beforeTomb = func() {
				// the client's dedupe check finds x, then it publishes
				miss, err := e.s.chunks.Missing([]string{xs})
				if err != nil || len(miss) != 0 {
					t.Fatalf("missing: %v %v", miss, err)
				}
				c.ok(wire2.Req{Op: wire2.OPublish, Ino: fi, Size: int64(len(x)), Chunks: []string{xs}})
			}
		})
		// a file names x now: x must be in the store, not only in trash
		// (where only a later read or run would put it back from)
		in := e.recipeIn(f, xs)
		if fenced && !in {
			t.Fatal("fenced: a re-referenced chunk was deleted")
		}
		if !fenced && in {
			t.Fatal("unfenced: expected the race to delete the chunk (the test would not catch a missing fence)")
		}
		if fenced {
			e.s.chunks.DropCache(true)
			if got, err := e.s.chunks.GetRaw(xs); err != nil || !bytes.Equal(got, x) {
				t.Fatalf("re-referenced chunk reads back: %v", err)
			}
		}
		// and later runs keep it (the file names it now)
		if fenced {
			e.sweep(now.Add(4*time.Minute), nil)
			e.sweep(now.Add(6*time.Minute), nil)
			if !e.recipeIn(f, xs) {
				t.Fatal("named chunk deleted by a later run")
			}
		}
	}
}

// A chunk the sweep is deleting is not uploaded over (its upload waits for
// the tombstone to clear), and a dedupe hit on a deleted object stores it
// again.
func TestSweepTombstoneHoldsUpload(t *testing.T) {
	e, f := s3Env(t)
	b := randChunk(300 << 10)
	h := mustSHA(shaHex(b))
	cs := e.s.chunks
	e.kv.Update(func(tx Tx) (any, error) {
		tx.Set(cs.f2gKey(gkChunk, h), encG(gstate{gsTomb, time.Now().UnixMilli()}))
		return nil, nil
	})
	putChunk(t, e.http, b)
	time.Sleep(500 * time.Millisecond)
	if e.recipeIn(f, shaHex(b)) || cs.pending.Load() != 1 {
		t.Fatal("uploaded over a tombstone")
	}
	e.kv.Update(func(tx Tx) (any, error) {
		tx.Set(cs.f2gKey(gkChunk, h), encG(gstate{gsDeleted, time.Now().UnixMilli()}))
		return nil, nil
	})
	waitFor(t, "upload after the delete", func() bool { return cs.pending.Load() == 0 && e.recipeIn(f, shaHex(b)) })
}

// A tombstone left by a sweep that stopped does not hold writers for good:
// past staleTomb a claim takes the row and reports the object as gone, so
// the writer stores it again.
func TestClaimOverStaleTombstone(t *testing.T) {
	e, _ := s3Env(t)
	cs := e.s.chunks
	h := mustSHA(shaHex([]byte("stale")))
	set := func(at time.Time) {
		e.kv.Update(func(tx Tx) (any, error) {
			tx.Set(cs.f2gKey(gkChunk, h), encG(gstate{gsTomb, at.UnixMilli()}))
			return nil, nil
		})
	}
	set(time.Now())
	if prev, err := cs.claim(gkChunk, []volfmt.SHA{h}); err != nil || prev[0] != gsTomb {
		t.Fatalf("fresh tombstone: %v %v", prev, err)
	}
	set(time.Now().Add(-staleTomb - time.Minute))
	if prev, err := cs.claim(gkChunk, []volfmt.SHA{h}); err != nil || prev[0] != gsDeleted {
		t.Fatalf("stale tombstone: %v %v", prev, err)
	}
}

// Migration: a file whose chunk is a loose object of the old layout keeps
// reading; a sweep moves the chunk into format 2, and a run a trash window
// later deletes the loose copy, which the recipe now stands for.
func TestSweepRehomesLooseChunks(t *testing.T) {
	e, f := s3Env(t)
	b := randChunk(900 << 10)
	sha := shaHex(b)
	cs := e.s.chunks
	if _, err := cs.s3.putObject(cs.s3.objKey(kLoose, sha), b, "", true); err != nil {
		t.Fatal(err)
	}
	c := e.dial("v", "A", false, "")
	fi := c.ok(create(root, "f")).Inode.Ino
	// the chunk is not local: publish names a chunk only S3 holds
	c.ok(wire2.Req{Op: wire2.OPublish, Ino: fi, Size: int64(len(b)), Chunks: []string{sha}})
	now := time.Now().Add(72 * time.Hour)
	st := e.sweep(now, nil)
	if st.Rehomed != 1 || !e.recipeIn(f, sha) || !f.has("t/chunks/"+sha[:2]+"/"+sha) {
		t.Fatalf("rehome: %+v", st)
	}
	st = e.sweep(now.Add(time.Hour), nil) // the recipe is young: the loose copy stays
	if st.LooseRedund != 0 {
		t.Fatalf("loose copy deleted beside a young recipe: %+v", st)
	}
	st = e.sweep(now.Add(60*time.Hour), nil)
	if st.LooseRedund != 1 || f.has("t/chunks/"+sha[:2]+"/"+sha) || !e.recipeIn(f, sha) {
		t.Fatalf("redundant loose copy: %+v", st)
	}
	cs.DropCache(true)
	cs.legacy = shaSet{}
	if got, err := cs.GetRaw(sha); err != nil || !bytes.Equal(got, b) {
		t.Fatalf("read after rehome: %v", err)
	}
}

// A chunk whose sha begins with 0xff: its recipe row is the last of the
// recipe keyspace. The sweep sees it and keeps the pack it names.
func TestSweepSeesShaFF(t *testing.T) {
	e, f := s3Env(t)
	var b []byte
	for b == nil || shaHex(b)[:2] != "ff" {
		b = randChunk(20 << 10)
	}
	sha := e.stored(b)
	c := e.dial("v", "A", false, "")
	fi := c.ok(create(root, "f")).Inode.Ino
	c.ok(wire2.Req{Op: wire2.OPublish, Ino: fi, Size: int64(len(b)), Chunks: []string{sha}})
	now := time.Now().Add(72 * time.Hour)
	if st := e.sweep(now, nil); st.Recipes != 1 || st.Marked != 0 {
		t.Fatalf("the sweep does not see the recipe: %+v", st)
	}
	if st := e.sweep(now.Add(2*time.Minute), nil); st.DeletedPacks != 0 || f.countKind("packs") != 1 {
		t.Fatalf("the live chunk's pack was deleted: %+v", st)
	}
	e.s.chunks.DropCache(true)
	if got, err := e.s.chunks.GetRaw(sha); err != nil || !bytes.Equal(got, b) {
		t.Fatalf("read after the sweeps: %v", err)
	}
}

// The sweep keeps what a retained snapshot reads after the head moved on,
// and what another volume shares with a dropped one; a chunk only the
// dropped volume named is marked and deleted.
func TestSweepKeepsHistoryFreesDropped(t *testing.T) {
	fastDrop(t)
	e, f := s3Env(t)
	pub := func(c *tc, name string, b []byte, sha string) {
		in := c.look(root, name)
		if in == nil {
			in = c.ok(create(root, name)).Inode
		}
		c.ok(wire2.Req{Op: wire2.OPublish, Ino: in.Ino, Size: int64(len(b)), Chunks: []string{sha}})
	}
	h := e.dial("h", "H", false, "")
	old, cur, shared, onlyX := randChunk(300<<10), randChunk(310<<10), randChunk(320<<10), randChunk(330<<10)
	so, sc, ss, sx := e.stored(old), e.stored(cur), e.stored(shared), e.stored(onlyX)
	pub(h, "f", old, so)
	if r := h.snap("s", wire2.SnapAPI, "", false); r.Errno != 0 {
		t.Fatal(r.Detail)
	}
	pub(h, "f", cur, sc) // the head moves on: only the snapshot reads old
	pub(h, "g", shared, ss)
	x := e.dial("x", "X", false, "")
	pub(x, "g", shared, ss)
	pub(x, "y", onlyX, sx)
	x.nc.Close()
	if res, err := e.s.Drop("x", 0); err != nil || res.State != DropDropped {
		t.Fatalf("drop x: %+v %v", res, err)
	}
	now := time.Now().Add(72 * time.Hour)
	st := e.sweep(now, nil)
	if st.FromHistory == 0 || st.Marked != 1 {
		t.Fatalf("first run marks only the dropped volume's own chunk: %+v", st)
	}
	st = e.sweep(now.Add(2*time.Minute), nil)
	if st.Deleted != 1 || e.recipeIn(f, sx) {
		t.Fatalf("the dropped volume's own chunk is not deleted: %+v", st)
	}
	for _, s := range []string{so, sc, ss} {
		if !e.recipeIn(f, s) {
			t.Fatalf("chunk %.12s a volume still reads was deleted: %+v", s, st)
		}
	}
	e.s.chunks.DropCache(true)
	if got, err := e.s.chunks.GetRaw(so); err != nil || !bytes.Equal(got, old) {
		t.Fatalf("snapshot's chunk after the sweeps: %v", err)
	}
}
