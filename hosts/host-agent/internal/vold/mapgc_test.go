package vold

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type gcObjects struct{ ObjectStore }

type gcRig struct {
	t   *testing.T
	d   *Daemon
	dir string
	now time.Time
}

func newGCRig(t *testing.T) *gcRig {
	dir := t.TempDir()
	for _, s := range []string{"maps", "images", "mounts"} {
		if err := os.MkdirAll(filepath.Join(dir, s), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	d := &Daemon{cfg: Config{DataDir: dir, Objects: gcObjects{}}, ctx: ctx, mounts: map[string]*Mount{}}
	return &gcRig{t: t, d: d, dir: dir, now: time.Now()}
}

func gcSha(c byte) string {
	return strings.Repeat(string([]byte{"0123456789abcdef"[c%16]}), 63) + string([]byte{"0123456789abcdef"[c/16]})
}

// age sets a file's mtime to now-by.
func (r *gcRig) age(p string, by time.Duration) {
	m := r.now.Add(-by)
	if err := os.Chtimes(p, m, m); err != nil {
		r.t.Fatal(err)
	}
}

func (r *gcRig) writeMap(sha string, by time.Duration) string {
	p := filepath.Join(r.dir, "maps", sha)
	if err := os.WriteFile(p, []byte("m"), 0o600); err != nil {
		r.t.Fatal(err)
	}
	r.age(p, by)
	return p
}

// writeImage stores an image naming the segments and returns its sha.
func (r *gcRig) writeImage(by time.Duration, segs ...string) string {
	n := (len(segs)*SegmentBlocks + 0)
	d := &ImageDesc{V: 1, BlockSize: BlockSize, SizeBytes: int64(n) * BlockSize, SegmentBlocks: SegmentBlocks}
	for i := range segs {
		d.Segments = append(d.Segments, &segs[i])
	}
	raw := d.Canonical()
	sha := sum(raw).String()
	p := filepath.Join(r.dir, "images", sha)
	if err := os.WriteFile(p, raw, 0o600); err != nil {
		r.t.Fatal(err)
	}
	r.age(p, by)
	return sha
}

func (r *gcRig) openMount(id string, st mountState) {
	st.MountID = id
	r.d.mounts[id] = &Mount{d: r.d, st: st}
}

func (r *gcRig) exists(p string) bool { _, err := os.Stat(p); return err == nil }

func TestGCMapsLiveness(t *testing.T) {
	r := newGCRig(t)
	old := 5 * time.Hour
	live, shared, inflight, orphan, young := gcSha(1), gcSha(2), gcSha(3), gcSha(4), gcSha(5)
	closedSeg := gcSha(6)

	// A live mount's base and its mounted commit are kept.
	base := r.writeImage(old, live)
	r.openMount("m1", mountState{BaseRef: CommitRef{ImageSha: base}})
	pLive := r.writeMap(live, old)

	// A closed mount known only from its state.json on disk is kept.
	closedImg := r.writeImage(old, closedSeg)
	mdir := filepath.Join(r.dir, "mounts", "m2", "g1")
	if err := os.MkdirAll(mdir, 0o700); err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(mountState{MountedCommit: CommitRef{ImageSha: closedImg}})
	if err := os.WriteFile(filepath.Join(mdir, "state.json"), b, 0o600); err != nil {
		t.Fatal(err)
	}
	pClosed := r.writeMap(closedSeg, old)

	// An in-flight commit: its image is young and reuses an old segment of its
	// base, which no mount names yet.
	r.writeImage(time.Minute, shared, inflight)
	pShared := r.writeMap(shared, old)
	pInflight := r.writeMap(inflight, old)

	pOrphan := r.writeMap(orphan, old)
	pYoung := r.writeMap(young, time.Minute)
	pTmp := filepath.Join(r.dir, "maps", orphan+".123.tmp")
	if err := os.WriteFile(pTmp, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	r.age(pTmp, old)

	if n := r.d.gcMaps(r.now, time.Hour, 100); n != 2 {
		t.Fatalf("removed %d, want 2 (the orphan and its stale temp file)", n)
	}
	for name, p := range map[string]string{"live mount": pLive, "closed mount": pClosed, "in-flight commit": pInflight, "its reused segment": pShared, "young orphan": pYoung} {
		if !r.exists(p) {
			t.Errorf("%s: map was removed", name)
		}
	}
	if r.exists(pOrphan) || r.exists(pTmp) {
		t.Error("old unreferenced map or stale temp file kept")
	}
}

func TestGCMapsKeepsEverythingWhenUnsure(t *testing.T) {
	for name, setup := range map[string]func(r *gcRig){
		"no object store": func(r *gcRig) { r.d.cfg.Objects = nil },
		"torn state file": func(r *gcRig) {
			dir := filepath.Join(r.dir, "mounts", "m9", "g1")
			_ = os.MkdirAll(dir, 0o700)
			_ = os.WriteFile(filepath.Join(dir, "state.json"), []byte("{"), 0o600)
		},
		"live image unparseable": func(r *gcRig) {
			sha := gcSha(9)
			_ = os.WriteFile(filepath.Join(r.dir, "images", sha), []byte("junk"), 0o600)
			r.openMount("m1", mountState{BaseRef: CommitRef{ImageSha: sha}})
		},
	} {
		t.Run(name, func(t *testing.T) {
			r := newGCRig(t)
			p := r.writeMap(gcSha(4), 5*time.Hour)
			setup(r)
			if n := r.d.gcMaps(r.now, time.Hour, 100); n != 0 || !r.exists(p) {
				t.Fatalf("removed %d, orphan kept=%v: want nothing removed", n, r.exists(p))
			}
		})
	}
}

func TestGCMapsBoundedPerPass(t *testing.T) {
	r := newGCRig(t)
	for i := 0; i < 10; i++ {
		r.writeMap(gcSha(byte(i+10)), 5*time.Hour)
	}
	if n := r.d.gcMaps(r.now, time.Hour, 4); n != 4 {
		t.Fatalf("removed %d, want the limit 4", n)
	}
}
