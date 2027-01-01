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

// 2026-12-03: object storage lost map segments it had acknowledged, and this
// pass then deleted the last host copies, among them segments a cached head
// image on node-7 still named. A cached image's segments stay as long as the
// image does, mounted or not.
func TestGCMapsKeepsSegmentsOfCachedImages(t *testing.T) {
	r := newGCRig(t)
	seg := gcSha(20)
	r.writeImage(5*time.Hour, seg) // a closed mount's head, cached, no state file left
	p := r.writeMap(seg, 5*time.Hour)
	if n := r.d.gcMaps(r.now, time.Hour, 100); n != 0 || !r.exists(p) {
		t.Fatalf("removed %d, segment kept=%v: a cached image's segment must stay", n, r.exists(p))
	}
}

// An image is kept imageKeepAge after it was last written or opened, and
// every segment it names with it: on a host that committed it, that is a
// second copy of the segments for as long as the control plane holds its own
// (vol/meta.ts META_HOLD_MS). Past that, an image nothing names goes, and its
// segments after it.
func TestGCMapsImagesOutliveTheHoldThenGo(t *testing.T) {
	r := newGCRig(t)
	within, stale, liveSeg := gcSha(21), gcSha(22), gcSha(23)
	keptImg := r.writeImage(imageKeepAge-time.Hour, within) // written by this host's commit 47 h ago
	staleImg := r.writeImage(imageKeepAge+time.Hour, stale)
	liveImg := r.writeImage(imageKeepAge+time.Hour, liveSeg)
	r.openMount("m1", mountState{BaseRef: CommitRef{ImageSha: liveImg}})
	pWithin := r.writeMap(within, imageKeepAge-time.Hour)
	pStale := r.writeMap(stale, imageKeepAge+time.Hour)
	pLive := r.writeMap(liveSeg, imageKeepAge+time.Hour)

	if n := r.d.gcMaps(r.now, time.Hour, 100); n != 2 {
		t.Fatalf("removed %d, want 2 (the stale image and its segment)", n)
	}
	img := func(sha string) string { return filepath.Join(r.dir, "images", sha) }
	if r.exists(img(staleImg)) || r.exists(pStale) {
		t.Error("an image past the hold that nothing names, or its segment, was kept")
	}
	for name, p := range map[string]string{"image within the hold": img(keptImg), "its segment": pWithin, "live image past the hold": img(liveImg), "its segment ": pLive} {
		if !r.exists(p) {
			t.Errorf("%s was removed", name)
		}
	}
}

// A queued job names the image it will walk: an index build, a chunk write
// behind the ack, a metadata flush not done yet (which names its segments
// itself). Old or not, those stay.
func TestGCMapsKeepsWhatPendingJobsName(t *testing.T) {
	r := newGCRig(t)
	old := imageKeepAge + time.Hour
	idxSeg, behindSeg, flushSeg := gcSha(24), gcSha(25), gcSha(26)
	idxImg := r.writeImage(old, idxSeg)
	behindImg := r.writeImage(old, behindSeg)
	pIdx, pBehind, pFlush := r.writeMap(idxSeg, old), r.writeMap(behindSeg, old), r.writeMap(flushSeg, old)
	write := func(dir, name string, v any) {
		if err := os.MkdirAll(filepath.Join(r.dir, dir), 0o700); err != nil {
			t.Fatal(err)
		}
		b, _ := json.Marshal(v)
		if err := os.WriteFile(filepath.Join(r.dir, dir, name), b, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("index-jobs", "vc_1.json", indexJob{Ref: CommitRef{CommitID: "vc_1", ImageSha: idxImg}})
	write("behind", "vc_2.json", behindJob{Ref: CommitRef{CommitID: "vc_2", ImageSha: behindImg}})
	write("behind", "vc_2.files", []string{"not a job"})
	write("metapending", "vc_3.json", metaPending{CommitID: "vc_3", Meta: []MetaObject{{Kind: MetaMaps, Sha: flushSeg}}})

	if n := r.d.gcMaps(r.now, time.Hour, 100); n != 0 {
		t.Fatalf("removed %d, want 0", n)
	}
	for name, p := range map[string]string{"index job's segment": pIdx, "behind job's segment": pBehind, "pending flush's segment": pFlush,
		"index job's image": filepath.Join(r.dir, "images", idxImg), "behind job's image": filepath.Join(r.dir, "images", behindImg)} {
		if !r.exists(p) {
			t.Errorf("%s was removed", name)
		}
	}

	// A job file that does not parse: nothing is removed at all.
	write("index-jobs", "vc_4.json", "{")
	stale := r.writeImage(old, gcSha(27))
	if n := r.d.gcMaps(r.now, time.Hour, 100); n != 0 || !r.exists(filepath.Join(r.dir, "images", stale)) {
		t.Fatalf("removed %d with a torn job file: want nothing", n)
	}
}

// Opening an image from the cache counts as a use: a volume opened every
// day keeps its cached image and segments however old the commit is.
func TestTouchCachedImageRefreshesOldFilesOnly(t *testing.T) {
	r := newGCRig(t)
	old := r.writeImage(imageKeepAge+time.Hour, gcSha(28))
	young := r.writeImage(10*time.Minute, gcSha(29))
	p, q := filepath.Join(r.dir, "images", old), filepath.Join(r.dir, "images", young)
	qBefore, _ := os.Stat(q)
	touchCached(p, r.now)
	touchCached(q, r.now)
	if st, _ := os.Stat(p); r.now.Sub(st.ModTime()) > time.Minute {
		t.Errorf("an old cached image was not refreshed: %s", st.ModTime())
	}
	if st, _ := os.Stat(q); !st.ModTime().Equal(qBefore.ModTime()) {
		t.Error("a young image was written again on every open")
	}
}
