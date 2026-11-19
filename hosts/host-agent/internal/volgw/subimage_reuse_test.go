package volgw

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// subRig is a mergeRig with a gateway whose log lines a test can read.
type subRig struct {
	*mergeRig
	g    *Gateway
	mu   sync.Mutex
	logs []string
}

func newSubRig(t *testing.T, lat time.Duration) *subRig {
	r := &subRig{mergeRig: newMergeRig(t, lat)}
	r.g = r.gateway(r.helper)
	_, err := r.g.MkEmpty(r.ctx, 1)
	r.must(err)
	return r
}

func (r *subRig) gateway(helper string) *Gateway {
	g, err := New(Config{Store: r.st, Helper: helper, ScratchDir: r.t.TempDir(), Logf: func(f string, a ...any) {
		r.mu.Lock()
		r.logs = append(r.logs, fmt.Sprintf(f, a...))
		r.mu.Unlock()
	}})
	r.must(err)
	return g
}

// logged reports whether a log line since mark holds s.
func (r *subRig) logged(mark int, s string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, l := range r.logs[mark:] {
		if strings.Contains(l, s) {
			return true
		}
	}
	return false
}

func (r *subRig) mark() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.logs)
}

func mkdirT(r *mergeRig, fs *volimg.Volfs, p string) {
	_, err := fs.Mkdir(p, volimg.Attrs{Mode: 0o755, MtimeNs: 1_700_000_000_000_000_000})
	r.must(err)
}

// subGenesis is a 1 GiB volume with folders a (small files, a nested dir
// and a file over several blocks) and b.
func subGenesis(r *mergeRig, withA bool) volimg.CommitRef {
	return r.genesis(1<<30, func(fs *volimg.Volfs, img *volimg.Layered) {
		if withA {
			mkdirT(r, fs, "a")
			mkdirT(r, fs, "a/d")
			for i := 0; i < 40; i++ {
				writeBench(r, fs, img, fmt.Sprintf("a/f%03d", i), benchBytes(i, 1000+i*397))
			}
			writeBench(r, fs, img, "a/d/big", benchBytes(99, 3<<20+12345))
		}
		mkdirT(r, fs, "b")
		writeBench(r, fs, img, "b/x", benchBytes(7, 5000))
	})
}

func subReq(r *mergeRig, c volimg.CommitRef, from *SubImageFrom) SubImageReq {
	return SubImageReq{VolumeID: r.vol, OrgID: r.org, Commit: c, SubPath: "a", MaxBytes: 1 << 30, From: from}
}

// describeSub lists every entry of a derived image (path, attributes, vid
// and the bytes of each file, read through the image).
func describeSub(r *mergeRig, c volimg.CommitRef, res *SubImageResult) string {
	ref := volimg.CommitRef{CommitID: c.CommitID, ImageSha: res.ImageSha, IndexSha: res.IndexSha, SizeBytes: res.SizeBytes, SubPath: "a"}
	idx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	img := volimg.NewLayered(r.ctx, r.st, r.org, m, 1<<30)
	var sb strings.Builder
	r.must(idx.Walk(r.ctx, "", func(e *volimg.Entry) bool {
		fmt.Fprintf(&sb, "%q t=%d m=%o uid=%d gid=%d size=%d mtime=%d vid=%x x=%x l=%q", e.Path, e.Type, e.Mode, e.UID, e.GID, e.Size, e.MtimeNs, e.Vid, e.Xattrs, e.Target)
		if e.Type == volimg.TypeFile {
			f := &volimg.ImageFile{Img: img, Entry: e}
			buf := make([]byte, e.Size)
			_, err := f.ReadAt(buf, 0)
			r.must(err)
			fmt.Fprintf(&sb, " sum=%x", volimg.Sum(buf))
		}
		sb.WriteByte('\n')
		return true
	}))
	return sb.String()
}

// forget drops a derived image's root objects, so the next request builds it.
func (r *subRig) forget(c volimg.CommitRef) {
	dir := volimg.SubDir(r.org, r.vol, c.CommitID, "a")
	r.st.Delete("file:" + dir + "/image.json")
	r.st.Delete("file:" + dir + "/index.bin")
}

func (r *subRig) derive(g *Gateway, c volimg.CommitRef, from *SubImageFrom) *SubImageResult {
	r.t.Helper()
	res, err := g.SubImage(r.ctx, subReq(r.mergeRig, c, from))
	if err != nil {
		r.t.Fatalf("derive a@%s: %v", c.CommitID, err)
	}
	return res
}

func fromOf(c volimg.CommitRef, res *SubImageResult) *SubImageFrom {
	return &SubImageFrom{Commit: c, Sub: *res}
}

func changeB(r *mergeRig, seed int) func(fs *volimg.Volfs, img *volimg.Layered) {
	return func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "b/x", benchBytes(seed, 6000))
	}
}

// A head that moved because of a change outside the folder gets the
// folder's earlier image, byte for byte, without a build; and that image is
// what a build of the new head makes.
func TestSubImageReuseUnrelatedChange(t *testing.T) {
	r := newSubRig(t, 0)
	p := subGenesis(r.mergeRig, true)
	pSub := r.derive(r.g, p, nil)
	if pSub.ContentBytes <= 0 {
		t.Fatalf("content bytes %d", pSub.ContentBytes)
	}
	h := r.side(p, changeB(r.mergeRig, 1))

	// No pt-volfs here: a build would fail to start it.
	noHelper := r.gateway("/nonexistent/pt-volfs")
	mark := r.mark()
	hSub := r.derive(noHelper, h, fromOf(p, pSub))
	if !r.logged(mark, " reuse from="+p.CommitID) {
		t.Fatalf("not reused: %v", r.logs[mark:])
	}
	if hSub.ImageSha != pSub.ImageSha || hSub.IndexSha != pSub.IndexSha || hSub.SizeBytes != pSub.SizeBytes || hSub.ContentBytes != pSub.ContentBytes {
		t.Fatalf("reused %+v, earlier %+v", hSub, pSub)
	}
	pDir, hDir := volimg.SubDir(r.org, r.vol, p.CommitID, "a"), volimg.SubDir(r.org, r.vol, h.CommitID, "a")
	for _, f := range []string{"/image.json", "/index.bin"} {
		a, err := r.st.GetFile(r.ctx, pDir+f)
		r.must(err)
		b, err := r.st.GetFile(r.ctx, hDir+f)
		r.must(err)
		if !bytes.Equal(a, b) {
			t.Fatalf("%s differs", f)
		}
	}
	// A second request finds it cached.
	if again := r.derive(noHelper, h, nil); again.ImageSha != pSub.ImageSha {
		t.Fatal("the reused image is not what the cache serves")
	}

	reused := describeSub(r.mergeRig, h, hSub)
	r.forget(h)
	built := r.derive(r.g, h, nil)
	if got := describeSub(r.mergeRig, h, built); got != reused {
		t.Fatalf("a build of the new head differs from the reused image:\n%s\n---\n%s", got, reused)
	}
}

// Whenever the earlier image may not be the new one, the folder is built
// as without From.
func TestSubImageReuseRejected(t *testing.T) {
	r := newSubRig(t, 0)
	p := subGenesis(r.mergeRig, true)
	pSub := r.derive(r.g, p, nil)
	cases := []struct {
		name   string
		head   func() volimg.CommitRef
		from   func(h volimg.CommitRef) *SubImageFrom
		max    int64
		before func()
		want   string // an error the build returns, "" for none
	}{
		{name: "changed inside the folder", head: func() volimg.CommitRef {
			return r.side(p, func(fs *volimg.Volfs, img *volimg.Layered) {
				writeBench(r.mergeRig, fs, img, "a/f003", benchBytes(1234, 1500))
			})
		}},
		{name: "a nested file chmod", head: func() volimg.CommitRef {
			return r.side(p, func(fs *volimg.Volfs, img *volimg.Layered) {
				e, err := fs.Stat("a/d/big")
				r.must(err)
				a := volimg.AttrsOf(e)
				a.Mode = 0o600
				_, err = fs.SetAttr("a/d/big", a, false, nil)
				r.must(err)
			})
		}},
		{name: "folder removed", head: func() volimg.CommitRef {
			return r.side(p, func(fs *volimg.Volfs, img *volimg.Layered) { r.must(fs.Remove("a", true)) })
		}},
		{name: "folder turned into a file", head: func() volimg.CommitRef {
			return r.side(p, func(fs *volimg.Volfs, img *volimg.Layered) {
				r.must(fs.Remove("a", true))
				writeBench(r.mergeRig, fs, img, "a", benchBytes(1, 10))
			})
		}, want: "not_a_directory"},
		{name: "size class changed", from: func(volimg.CommitRef) *SubImageFrom {
			c := p
			c.SizeBytes = 2 << 30
			return &SubImageFrom{Commit: c, Sub: *pSub}
		}},
		{name: "over today's cap", max: pSub.ContentBytes - 1, want: "sub_path_too_large"},
		{name: "content bytes unknown", from: func(volimg.CommitRef) *SubImageFrom {
			s := *pSub
			s.ContentBytes = 0
			return &SubImageFrom{Commit: p, Sub: s}
		}},
		{name: "earlier image.json gone", before: func() {
			r.st.Delete("file:" + volimg.SubDir(r.org, r.vol, p.CommitID, "a") + "/image.json")
		}},
		{name: "index sha mismatch", from: func(volimg.CommitRef) *SubImageFrom {
			s := *pSub
			s.IndexSha = strings.Repeat("0", 64)
			return &SubImageFrom{Commit: p, Sub: s}
		}},
		{name: "image sha mismatch", from: func(volimg.CommitRef) *SubImageFrom {
			s := *pSub
			s.ImageSha = strings.Repeat("0", 64)
			return &SubImageFrom{Commit: p, Sub: s}
		}},
		{name: "same commit", from: func(h volimg.CommitRef) *SubImageFrom { return &SubImageFrom{Commit: h, Sub: *pSub} }},
	}
	for i, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			// Each case runs against a fresh copy of the earlier image.
			r.forget(p)
			pAgain := r.derive(r.g, p, nil)
			if pAgain.ImageSha == "" {
				t.Fatal("no earlier image")
			}
			pSub = pAgain
			var h volimg.CommitRef
			if c.head != nil {
				h = c.head()
			} else {
				h = r.side(p, changeB(r.mergeRig, 100+i))
			}
			from := fromOf(p, pSub)
			if c.from != nil {
				from = c.from(h)
			}
			if c.before != nil {
				c.before()
			}
			req := subReq(r.mergeRig, h, from)
			if c.max != 0 {
				req.MaxBytes = c.max
			}
			mark := r.mark()
			got, err := r.g.SubImage(r.ctx, req)
			if r.logged(mark, " reuse from=") {
				t.Fatal("reused")
			}
			if c.want != "" {
				var ae *Error
				if !errors.As(err, &ae) || ae.Code != c.want {
					t.Fatalf("err = %v, want %s", err, c.want)
				}
				return
			}
			r.must(err)
			if got.ImageSha == pSub.ImageSha {
				t.Fatal("the earlier image came back")
			}
			// What the same build without From makes.
			want := describeSub(r.mergeRig, h, got)
			r.forget(h)
			plain := r.derive(r.g, h, nil)
			if c.name == "folder removed" {
				return // an empty root stamped with the time of each build
			}
			if d := describeSub(r.mergeRig, h, plain); d != want {
				t.Fatalf("differs from a build without From:\n%s\n---\n%s", d, want)
			}
		})
	}
}

// The folder missing at the earlier commit: its derived root is an empty
// dir stamped with that commit, never the new one's.
func TestSubImageReuseFolderMissingEarlier(t *testing.T) {
	r := newSubRig(t, 0)
	p := subGenesis(r.mergeRig, false)
	pSub := r.derive(r.g, p, nil)
	h := r.side(p, changeB(r.mergeRig, 3))
	mark := r.mark()
	from := fromOf(p, pSub)
	from.Sub.ContentBytes = 1 // as if known: the folder check must refuse it
	hSub := r.derive(r.g, h, from)
	if r.logged(mark, " reuse from=") || hSub.ImageSha == pSub.ImageSha {
		t.Fatal("reused an image of a missing folder")
	}
}

// tornStore fails the PutFile of keys that hold fail.
type tornStore struct {
	*slowStore
	fail string
}

func (s *tornStore) PutFile(ctx context.Context, key string, body []byte) error {
	if s.fail != "" && strings.Contains(key, s.fail) {
		return errors.New("injected PutFile failure")
	}
	return s.slowStore.PutFile(ctx, key, body)
}

// A reuse that wrote index.bin but not image.json leaves a miss, and the
// next request writes the same image.
func TestSubImageReuseTornWrite(t *testing.T) {
	r := newSubRig(t, 0)
	p := subGenesis(r.mergeRig, true)
	pSub := r.derive(r.g, p, nil)
	h := r.side(p, changeB(r.mergeRig, 5))
	hDir := volimg.SubDir(r.org, r.vol, h.CommitID, "a")
	ts := &tornStore{slowStore: r.st, fail: hDir + "/image.json"}
	g, err := New(Config{Store: ts, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
	r.must(err)
	if _, err := g.SubImage(r.ctx, subReq(r.mergeRig, h, fromOf(p, pSub))); err == nil {
		t.Fatal("no error with image.json failing")
	}
	if _, err := r.st.GetFile(r.ctx, hDir+"/index.bin"); err != nil {
		t.Fatalf("index.bin was not written first: %v", err)
	}
	if res, err := r.g.cachedSub(r.ctx, hDir, r.org); err == nil {
		t.Fatalf("half an image is served: %+v", res)
	}
	hSub := r.derive(r.g, h, fromOf(p, pSub))
	if hSub.ImageSha != pSub.ImageSha || hSub.IndexSha != pSub.IndexSha {
		t.Fatalf("retry gave %+v, want %+v", hSub, pSub)
	}
}

// A payload with From decodes into a SubImageReq without it (an older
// host), and one without From into today's.
func TestSubImageReqFromDecodes(t *testing.T) {
	raw := []byte(`{"volumeId":"v","orgId":"o","commit":{"commitId":"vc_1","imageSha":"i","indexSha":"x","sizeBytes":1073741824},"subPath":"a","maxBytes":5,
		"from":{"commit":{"commitId":"vc_0","imageSha":"i0","indexSha":"x0","sizeBytes":1073741824},"sub":{"imageSha":"si","indexSha":"sx","sizeBytes":1073741824,"contentBytes":42}}}`)
	var old struct {
		VolumeID string           `json:"volumeId"`
		OrgID    string           `json:"orgId"`
		Commit   volimg.CommitRef `json:"commit"`
		SubPath  string           `json:"subPath"`
		MaxBytes int64            `json:"maxBytes"`
	}
	if err := json.Unmarshal(raw, &old); err != nil || old.SubPath != "a" {
		t.Fatalf("old shape: %v %+v", err, old)
	}
	var req SubImageReq
	if err := json.Unmarshal(raw, &req); err != nil || req.From == nil || req.From.Commit.CommitID != "vc_0" || req.From.Sub.ContentBytes != 42 || req.From.Sub.IndexSha != "sx" {
		t.Fatalf("new shape: %v %+v", err, req.From)
	}
	req = SubImageReq{}
	if err := json.Unmarshal([]byte(`{"volumeId":"v","subPath":"a"}`), &req); err != nil || req.From != nil {
		t.Fatalf("no from: %v %+v", err, req.From)
	}
}

// edgeReads lists each stored block a file write reads once, in order: the
// unaligned edges of every extent, never a whole aligned block or a hole.
func TestEntryReads(t *testing.T) {
	const B = volimg.BlockSize
	m := volimg.NewEmptyMap(64*B, volimg.FSInfo{Type: "ext4", BlockSize: 4096})
	changes := map[int64]string{}
	for i := int64(0); i < 64; i++ {
		if i != 9 { // block 9 is a hole
			changes[i] = volimg.Sum([]byte{byte(i)}).String()
		}
	}
	m, _ = m.With(changes)
	es := []volimg.Entry{
		{Type: volimg.TypeFile, Extents: []volimg.Extent{{ImageOff: 2*B + 100, Len: 50}}},                    // inside block 2
		{Type: volimg.TypeFile, Extents: []volimg.Extent{{ImageOff: 2*B + 4096, Len: 10}}},                   // block 2 again
		{Type: volimg.TypeFile, Extents: []volimg.Extent{{ImageOff: 4 * B, Len: 2 * B}}},                     // whole blocks 4,5
		{Type: volimg.TypeFile, Extents: []volimg.Extent{{ImageOff: 6*B + 4096, Len: 2 * B}}},                // 6 and 8 edges
		{Type: volimg.TypeFile, Extents: []volimg.Extent{{ImageOff: 10 * B, Len: B + 4096}}},                 // end edge 11
		{Type: volimg.TypeFile, Extents: []volimg.Extent{{ImageOff: 9*B + 4096, Len: 4096}}},                 // a hole
		{Type: volimg.TypeFile, Extents: []volimg.Extent{{ImageOff: 20 * B, Len: 0}, {ImageOff: 1, Len: 1}}}, // empty, then block 0
		{Type: volimg.TypeDir, Extents: []volimg.Extent{{ImageOff: 30*B + 1, Len: 1}}},                       // not a file
	}
	got := fmt.Sprint(entryReads(es, m))
	if want := "[2 6 8 11 0]"; got != want {
		t.Fatalf("entryReads = %s, want %s", got, want)
	}
}

// A folder of files whose tails sit in source blocks of their own is read ahead
// in parallel instead of one store round trip per file, and the image comes
// out the same either way. A failed build leaves no read-ahead running.
func TestSubImageReadAhead(t *testing.T) {
	r := newSubRig(t, 0)
	const files = 120
	p := r.genesis(1<<30, func(fs *volimg.Volfs, img *volimg.Layered) {
		mkdirT(r.mergeRig, fs, "a")
		for i := 0; i < files; i++ {
			// A whole block, then a tail in a block of its own.
			writeBench(r.mergeRig, fs, img, fmt.Sprintf("a/f%04d", i), benchBytes(i, 1<<20+3000+i))
		}
	})
	srcMap, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, p)
	r.must(err)
	srcIdx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, p)
	r.must(err)
	var entries []volimg.Entry
	r.must(srcIdx.Walk(r.ctx, "a", func(e *volimg.Entry) bool { entries = append(entries, *e); return true }))
	if n := len(entryReads(entries, srcMap)); n < files/2 {
		t.Fatalf("only %d source blocks to read for %d files", n, files)
	}

	run := func(readAhead bool) (time.Duration, int64, string) {
		r.forget(p)
		r.g.subNoReadAhead = !readAhead
		r.st.forget()
		r.st.lat.Store(int64(20 * time.Millisecond))
		t0 := time.Now()
		res := r.derive(r.g, p, nil)
		d := time.Since(t0)
		r.st.lat.Store(int64(0))
		peak := r.st.peak.Load()
		return d, peak, describeSub(r.mergeRig, p, res)
	}
	serial, serialPeak, want := run(false)
	ahead, aheadPeak, got := run(true)
	t.Logf("serial %v (peak in flight %d), read-ahead %v (peak %d)", serial, serialPeak, ahead, aheadPeak)
	if got != want {
		t.Fatalf("read-ahead changed the image:\n%s\n---\n%s", got, want)
	}
	if aheadPeak <= 1 {
		t.Fatalf("read-ahead never had more than %d read in flight", aheadPeak)
	}
	if ahead > serial/2 {
		t.Fatalf("read-ahead took %v, serial %v", ahead, serial)
	}

	// A build that fails mid-way stops its read-ahead.
	before := runtime.NumGoroutine()
	r.forget(p)
	ctx, cancel := context.WithCancel(r.ctx)
	r.st.forget()
	r.st.lat.Store(int64(20 * time.Millisecond))
	go func() {
		for r.st.cold.Load() < 40 {
			time.Sleep(time.Millisecond)
		}
		cancel()
	}()
	if _, err := r.g.SubImage(ctx, subReq(r.mergeRig, p, nil)); err == nil {
		t.Fatal("a cancelled build succeeded")
	}
	r.st.lat.Store(int64(0))
	deadline := time.Now().Add(5 * time.Second)
	for runtime.NumGoroutine() > before+2 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if n := runtime.NumGoroutine(); n > before+2 {
		t.Fatalf("%d goroutines left after a failed build (%d before)", n, before)
	}
}

// Both folder images must describe the same requested committed head. An
// unchanged folder can reuse its old image while its sibling rebuilds, and a
// metadata-only change must reverse those decisions on the next head. This
// exercises gateway derivation, not the control plane's live mount barrier.
func TestSubImageTwoFoldersRequestedHead(t *testing.T) {
	r := newSubRig(t, 0)
	derive := func(c volimg.CommitRef, folder string, from *SubImageFrom) *SubImageResult {
		t.Helper()
		req := subReq(r.mergeRig, c, from)
		req.SubPath = folder
		res, err := r.g.SubImage(r.ctx, req)
		r.must(err)
		return res
	}
	forget := func(c volimg.CommitRef, folder string) {
		dir := volimg.SubDir(r.org, r.vol, c.CommitID, folder)
		r.st.Delete("file:" + dir + "/image.json")
		r.st.Delete("file:" + dir + "/index.bin")
	}
	describe := func(c volimg.CommitRef, folder string, res *SubImageResult) string {
		ref := volimg.CommitRef{CommitID: c.CommitID, ImageSha: res.ImageSha, IndexSha: res.IndexSha, SizeBytes: res.SizeBytes, SubPath: folder}
		idx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, ref)
		r.must(err)
		m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, ref)
		r.must(err)
		img := volimg.NewLayered(r.ctx, r.st, r.org, m, 1<<30)
		var sb strings.Builder
		r.must(idx.Walk(r.ctx, "", func(e *volimg.Entry) bool {
			fmt.Fprintf(&sb, "%q t=%d m=%o uid=%d gid=%d size=%d mtime=%d ctime=%d nlink=%d vid=%x x=%x l=%q", e.Path, e.Type, e.Mode, e.UID, e.GID, e.Size, e.MtimeNs, e.CtimeNs, e.Nlink, e.Vid, e.Xattrs, e.Target)
			if e.Type == volimg.TypeFile {
				buf := make([]byte, e.Size)
				_, err := (&volimg.ImageFile{Img: img, Entry: e}).ReadAt(buf, 0)
				r.must(err)
				fmt.Fprintf(&sb, " sum=%x", volimg.Sum(buf))
			}
			sb.WriteByte('\n')
			return true
		}))
		return sb.String()
	}
	check := func(c volimg.CommitRef, folder string, prior volimg.CommitRef, earlier *SubImageResult, wantReuse bool) *SubImageResult {
		t.Helper()
		mark := r.mark()
		got := derive(c, folder, fromOf(prior, earlier))
		if reused := r.logged(mark, " reuse from="+prior.CommitID); reused != wantReuse {
			t.Fatalf("%s@%s reused=%v want=%v", folder, c.CommitID, reused, wantReuse)
		}
		observed := describe(c, folder, got)
		forget(c, folder)
		fresh := derive(c, folder, nil)
		if rebuilt := describe(c, folder, fresh); observed != rebuilt {
			t.Fatalf("%s at requested head %s differs from a fresh build\n--- got ---\n%s\n--- rebuilt ---\n%s", folder, c.CommitID, observed, rebuilt)
		}
		return fresh
	}
	base := subGenesis(r.mergeRig, true)
	baseA, baseB := derive(base, "a", nil), derive(base, "b", nil)
	next := r.side(base, changeB(r.mergeRig, 111))
	nextA := check(next, "a", base, baseA, true)
	nextB := check(next, "b", base, baseB, false)
	metadata := r.side(next, func(fs *volimg.Volfs, _ *volimg.Layered) {
		e, err := fs.Stat("a/f003")
		r.must(err)
		a := volimg.AttrsOf(e)
		a.Mode = 0o600
		_, err = fs.SetAttr("a/f003", a, false, nil)
		r.must(err)
	})
	check(metadata, "a", next, nextA, false)
	check(metadata, "b", next, nextB, true)
}
