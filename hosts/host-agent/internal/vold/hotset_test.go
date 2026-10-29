//go:build linux

package vold

import (
	"context"
	"encoding/binary"
	"math/rand"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func (o *memObjects) PutHotList(_ context.Context, org, imageSha string, body []byte) error {
	o.put("hot/"+org+"/"+imageSha, body)
	return nil
}

func (o *memObjects) GetHotList(_ context.Context, org, imageSha string) ([]byte, error) {
	return o.get("hot/" + org + "/" + imageSha)
}

// hotImage is an image of n data blocks served by a store that answers
// every GET after latency.
func hotImage(t testing.TB, n int64, latency time.Duration) (*ImageMap, *synthStore, string) {
	t.Helper()
	img := EmptyImage(n * BlockSize)
	st := &synthStore{gen: map[string]func() []byte{}, latency: latency, sem: make(chan struct{}, 256), lanes: map[string]int{}}
	for blk := int64(0); blk < n; blk++ {
		blk := blk
		f := func() []byte {
			b := make([]byte, BlockSize)
			binary.LittleEndian.PutUint64(b, uint64(blk)+1)
			copy(b[8:], "hot set test block")
			return b
		}
		s := sum(f())
		img.Blocks[blk] = s
		st.gen[s.String()] = f
	}
	return img, st, sum([]byte("the image of the forked commit")).String()
}

// hotFork opens a fork of the image on a fresh host (its own L1 and data
// directory) sharing the store and the object store.
func hotFork(t testing.TB, img *ImageMap, st *synthStore, objs *memObjects, imageSha string, setup ...func(*Mount)) *Mount {
	t.Helper()
	m := newTestMount(t, img.SizeBytes)
	d := m.d
	d.cfg.Store, d.cfg.Objects = st, objs
	d.cfg.Lane = func(ctx context.Context, lane string) context.Context {
		return context.WithValue(ctx, testLaneKey{}, lane)
	}
	t.Cleanup(func() { d.cancel(); d.hotWG.Wait() })
	ls := m.ls.Load()
	m.ls.Store(&layerSet{active: ls.active, base: img})
	m.st.VolumeID = "vol_fork"
	m.st.BaseRef = CommitRef{CommitID: "cm_fork", ImageSha: imageSha, SizeBytes: img.SizeBytes}
	for _, f := range setup {
		f(m)
	}
	m.startHot()
	return m
}

// hotJob reads offs with readers in parallel and returns how long it took.
func hotJob(t testing.TB, m *Mount, offs []int64, readers int) time.Duration {
	t.Helper()
	start := time.Now()
	var next atomic.Int64
	var wg sync.WaitGroup
	errs := make(chan error, readers)
	for r := 0; r < readers; r++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			buf := make([]byte, 4096)
			for {
				i := next.Add(1) - 1
				if i >= int64(len(offs)) {
					return
				}
				if err := m.readAt(context.Background(), buf, offs[i]); err != nil {
					errs <- err
					return
				}
				if binary.LittleEndian.Uint64(buf) != uint64(offs[i]/BlockSize)+1 && offs[i]%BlockSize == 0 {
					errs <- os.ErrInvalid
					return
				}
			}
		}()
	}
	wg.Wait()
	close(errs)
	if err := <-errs; err != nil {
		t.Fatal(err)
	}
	return time.Since(start)
}

// A fork's setup reads hundreds of scattered blocks; the first job records
// them, the next fork of the same commit (on a host whose cache never held
// them) fetches them ahead while its guest boots, and its reads find them
// local.
func TestHotSetReplayCutsForkReadTime(t *testing.T) {
	const latency = 50 * time.Millisecond
	img, st, imageSha := hotImage(t, 1024, latency)
	objs := &memObjects{m: map[string][]byte{}}
	rng := rand.New(rand.NewSource(1))
	offs := make([]int64, 500)
	for i := range offs {
		offs[i] = rng.Int63n(img.SizeBytes/4096) * 4096
	}
	distinct := map[int64]bool{}
	for _, o := range offs {
		distinct[o/BlockSize] = true
	}

	// Job 1: nothing to replay; every block is a store round trip.
	m1 := hotFork(t, img, st, objs, imageSha)
	<-m1.hot.replayDone
	first := hotJob(t, m1, offs, 8)
	cold1 := m1.coldReads.Load()
	m1.finishHot()
	m1.d.hotWG.Wait()
	body, err := objs.get("hot/org/" + imageSha)
	if err != nil {
		t.Fatalf("no hot list was saved: %v", err)
	}
	list, _, err := decodeHotList(body)
	if err != nil || len(list) != len(distinct) {
		t.Fatalf("saved list: %d entries (%v), want %d", len(list), err, len(distinct))
	}
	// In first-read order: the 8 readers start on the first 8 offsets.
	starts := map[int64]bool{}
	for _, o := range offs[:8] {
		starts[o/BlockSize] = true
	}
	for _, e := range list {
		if !distinct[e.Blk] || e.Sha != img.Blocks[e.Blk] || e.Warm || e.Idle != 0 {
			t.Fatalf("listed %v, never read", e)
		}
	}
	if !starts[list[0].Blk] {
		t.Fatalf("list starts at block %d, not one of the first reads", list[0].Blk)
	}

	// Job 2: a fresh fork of the same commit on a cold host, where another
	// mount's commit uploads the whole time: the replay keeps its width.
	demand0 := st.lane("r/")
	m2 := hotFork(t, img, st, objs, imageSha, func(m *Mount) { m.d.commitUploads.Add(1) })
	second := hotJob(t, m2, offs, 8)
	cold2 := m2.coldReads.Load()
	<-m2.hot.replayDone
	demand := st.lane("r/") - demand0
	t.Logf("job 1: %v, %d cold reads; job 2 (replayed): %v, %d cold reads, %d demand GETs (%d beside the replay), replay fetched %d",
		first.Round(time.Millisecond), cold1, second.Round(time.Millisecond), cold2, demand, m2.d.l1.Beside.Load(), m2.hot.fetched.Load())
	if second > first/2 {
		t.Fatalf("the replayed job read in %v, the first in %v: want under half", second, first)
	}
	if m2.hot.fetched.Load() < int64(len(distinct))/2 {
		t.Fatalf("the replay fetched %d of %d blocks", m2.hot.fetched.Load(), len(distinct))
	}
	if st.lane("ra/hot/") == 0 {
		t.Fatal("the replay never used its own lane")
	}

	// Job 2 read what job 1 did: its list adds nothing, so it is not
	// written again, but it is carried forward to its commit's image.
	puts := objs.puts
	m2.finishHot()
	m2.d.hotWG.Wait()
	if objs.puts != puts {
		t.Fatalf("a recording that adds nothing was saved again (%d puts)", objs.puts-puts)
	}
	m2.closed.Store(true)
	next := sum([]byte("the image of the job's last commit")).String()
	m2.hotCommitted(next)
	m2.d.hotWG.Wait()
	if b, err := objs.get("hot/org/" + next); err != nil {
		t.Fatalf("the list did not follow the commit: %v", err)
	} else if l, _, _ := decodeHotList(b); len(l) != len(list) {
		t.Fatalf("forwarded list: %d entries, want %d", len(l), len(list))
	}
}

// The replay skips what L1 holds and what the overlay has written over, and
// a bad list never reaches a read.
func TestHotSetReplaySkips(t *testing.T) {
	img, st, imageSha := hotImage(t, 16, 0)
	objs := &memObjects{m: map[string][]byte{}}
	var list []hotEntry
	for blk := int64(0); blk < 16; blk++ {
		list = append(list, hotEntry{Blk: blk, Sha: img.Blocks[blk]})
	}
	list = append(list, hotEntry{Blk: 1 << 30}, hotEntry{Blk: 3}) // out of the image; a duplicate
	_ = objs.PutHotList(context.Background(), "org", imageSha, encodeHotList(list, time.Now()))

	m := newTestMount(t, img.SizeBytes)
	m.d.cfg.Store, m.d.cfg.Objects = st, objs
	t.Cleanup(func() { m.d.cancel(); m.d.hotWG.Wait() })
	ls := m.ls.Load()
	m.ls.Store(&layerSet{active: ls.active, base: img})
	m.st.BaseRef = CommitRef{ImageSha: imageSha, SizeBytes: img.SizeBytes}
	// Block 2 is written over entirely; block 5 is already local.
	if err := m.writeAt(context.Background(), make([]byte, BlockSize), 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.d.readBlock(context.Background(), "org", img.Blocks[5], make([]byte, 1), 0, false); err != nil {
		t.Fatal(err)
	}
	m.startHot()
	<-m.hot.replayDone
	if f, l, s := m.hot.fetched.Load(), m.hot.local.Load(), m.hot.skipped.Load(); f != 14 || l != 1 || s != 2 {
		t.Fatalf("fetched %d, local %d, skipped %d: want 14, 1, 2", f, l, s)
	}
	if m.d.l1.Has("org", img.Blocks[2].String()) {
		t.Fatal("a block the overlay holds entirely was fetched")
	}
	// The overlaid block is still read from the overlay.
	buf := make([]byte, 8)
	if err := m.readAt(context.Background(), buf, 2*BlockSize); err != nil || binary.LittleEndian.Uint64(buf) != 0 {
		t.Fatalf("overlay read: %v %x", err, buf)
	}
}

func TestHotListCodec(t *testing.T) {
	in := []hotEntry{{Blk: 7, Sha: sum([]byte("a"))}, {Blk: 1 << 20, Sha: sum([]byte("b")), Warm: true, Idle: 2}, {Blk: 0}}
	at := time.Unix(1_800_000_000, 0)
	out, gotAt, err := decodeHotList(encodeHotList(in, at))
	if err != nil || len(out) != len(in) || !gotAt.Equal(at) {
		t.Fatalf("round trip: %v %v %v", out, gotAt, err)
	}
	for i := range in {
		if out[i] != in[i] {
			t.Fatalf("entry %d: %v, want %v", i, out[i], in[i])
		}
	}
	b := encodeHotList(in, at)
	for _, bad := range [][]byte{nil, []byte("PTHOT0\n"), b[:len(b)-1], append([]byte(hotMagic), 1, 0xff, 0xff, 0xff, 0xff, 0x0f)} {
		if _, _, err := decodeHotList(bad); err == nil {
			t.Fatalf("decoded %q", bad)
		}
	}
	// A first-version list (no flags) still reads: its entries were misses.
	v1 := append([]byte(hotMagicV1), 1, 1, 7)
	v1 = append(v1, in[0].Sha[:]...)
	if out, _, err := decodeHotList(v1); err != nil || len(out) != 1 || out[0] != in[0] {
		t.Fatalf("v1: %v %v", out, err)
	}
}

// A recording's misses go first; the list it replayed follows, aged by
// what this recording did not read; warm reads only fill what room is left.
func TestHotMerge(t *testing.T) {
	e := func(blk int64, warm bool, idle uint8) hotEntry { return hotEntry{Blk: blk, Warm: warm, Idle: idle} }
	touched := func(blks ...int64) map[int64]struct{} {
		m := map[int64]struct{}{}
		for _, b := range blks {
			m[b] = struct{}{}
		}
		return m
	}
	prev := []hotEntry{e(1, false, 0), e(2, false, 1), e(3, false, 2), e(4, true, 0), e(5, false, 0)}
	cold := []hotEntry{e(9, false, 0), e(4, false, 0)}
	warm := []hotEntry{e(8, true, 0), e(1, true, 0)}
	got := mergeHot(cold, warm, touched(9, 4, 8, 1, 3), true, prev, 100)
	want := []hotEntry{e(9, false, 0), e(4, false, 0), e(1, false, 0), e(2, false, 2), e(3, false, 0), e(5, false, 1), e(8, true, 0)}
	if len(got) != len(want) {
		t.Fatalf("merged %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("merged %v, want %v", got, want)
		}
	}
	// An incomplete recording ages nothing; the limit keeps the misses.
	got = mergeHot(cold, warm, touched(), false, prev, 3)
	if len(got) != 3 || got[0].Blk != 9 || got[1].Blk != 4 || got[2] != e(1, false, 0) {
		t.Fatalf("limited %v", got)
	}
	if !sameHot([]hotEntry{e(1, false, 0), e(2, false, 0)}, []hotEntry{e(2, false, 0), e(1, false, 0)}) ||
		sameHot([]hotEntry{e(1, false, 0)}, []hotEntry{e(1, false, 1)}) {
		t.Fatal("sameHot")
	}
}

// The list is what recent guests missed: a fork that replayed a list keeps
// the entries its guest read and ages the rest out over hotKeepRecordings
// recordings; reads a commit makes of the same base are not the guest's; the
// list follows the commit a mount closes on; and a shutdown saves what was
// recorded so far.
func TestHotSetRecordsOnlyTheGuest(t *testing.T) {
	img, st, imageSha := hotImage(t, 64, 0)
	objs := &memObjects{m: map[string][]byte{}}
	var stale []hotEntry
	for blk := int64(0); blk < 64; blk++ {
		stale = append(stale, hotEntry{Blk: blk, Sha: img.Blocks[blk]})
	}
	_ = objs.PutHotList(context.Background(), "org", imageSha, encodeHotList(stale, time.Now()))
	saved := func(image string) map[int64]hotEntry {
		t.Helper()
		b, err := objs.get("hot/org/" + image)
		if err != nil {
			t.Fatalf("no list under %.12s: %v", image, err)
		}
		l, _, err := decodeHotList(b)
		if err != nil {
			t.Fatal(err)
		}
		out := map[int64]hotEntry{}
		for _, e := range l {
			out[e.Blk] = e
		}
		return out
	}
	buf := make([]byte, 4096)
	read := func(m *Mount, b0, b1 int64) {
		for blk := b0; blk < b1; blk++ {
			if err := m.readAt(context.Background(), buf, blk*BlockSize); err != nil {
				t.Fatal(err)
			}
		}
	}

	m := hotFork(t, img, st, objs, imageSha)
	<-m.hot.replayDone
	read(m, 10, 20)
	// A commit's view reads the base through the mount too.
	if err := m.ls.Load().readAt(context.Background(), m, buf, 40*BlockSize, false); err != nil {
		t.Fatal(err)
	}
	m.finishHot()
	m.d.hotWG.Wait()
	l := saved(imageSha)
	if len(l) != 64 || l[10].Idle != 0 || l[40].Idle != 1 || l[0].Idle != 1 {
		t.Fatalf("saved %v: want the 64 blocks, all but 10..19 a recording idle", l)
	}

	// Closed on a later commit with nothing left to commit: the list is
	// written under the base and under that commit's image at the close.
	m2 := hotFork(t, img, st, objs, imageSha)
	<-m2.hot.replayDone
	read(m2, 30, 40)
	next := sum([]byte("the job's final commit")).String()
	m2.st.BaseRef.ImageSha = next
	m2.startLoop()
	if err := m2.Close(context.Background(), CloseOpts{}); err != nil {
		t.Fatal(err)
	}
	m2.d.hotWG.Wait()
	if l := saved(next); len(l) != 64 || l[30].Idle != 0 || l[10].Idle != 1 || l[0].Idle != 2 {
		t.Fatalf("forwarded %v", l)
	}

	// A third recording reading 10..19 again: what no guest read in three
	// recordings leaves the list.
	m3 := hotFork(t, img, st, objs, imageSha)
	<-m3.hot.replayDone
	read(m3, 10, 20)
	m3.finishHot()
	m3.d.hotWG.Wait()
	if l := saved(imageSha); len(l) != 20 || l[10].Idle != 0 || l[30].Idle != 1 {
		t.Fatalf("aged list %v: want 10..19 and 30..39", l)
	}

	// A shutdown mid-window saves the recording, after the context ends.
	third := sum([]byte("a third image")).String()
	m4 := hotFork(t, img, st, objs, third)
	<-m4.hot.replayDone
	read(m4, 50, 60)
	m4.d.mounts["m4"] = m4
	m4.d.Shutdown()
	if l := saved(third); len(l) != 10 || l[50].Warm {
		t.Fatalf("a shutdown lost the recording: %v", l)
	}
}

// A job cycle on a host whose L1 holds most of the setup: the guest first
// reads many blocks L1 already has, then the few it must fetch. The list
// keeps the fetched ones whatever the warm reads before them, so the next
// job has none left to fetch; a job that misses new blocks puts them in the
// list ahead of the old, and old blocks no job reads age out.
func TestHotSetWarmNoiseKeepsColdMisses(t *testing.T) {
	defer func(n int) { hotMaxBlocks = n }(hotMaxBlocks)
	hotMaxBlocks = 256
	img, st, imageSha := hotImage(t, 1024, 20*time.Millisecond)
	objs := &memObjects{m: map[string][]byte{}}
	rng := rand.New(rand.NewSource(7))
	perm := rng.Perm(1024 - 400)
	var warm, cold, cold2 []int64
	for _, b := range rng.Perm(400) { // more than the list holds; scattered
		warm = append(warm, int64(b))
	}
	for _, p := range perm[:200] {
		cold = append(cold, 400+int64(p))
	}
	for _, p := range perm[200:250] {
		cold2 = append(cold2, 400+int64(p))
	}
	// Each job runs on a host whose L1 holds the warm blocks.
	warmHost := func(m *Mount) {
		for _, b := range warm {
			sha := img.Blocks[b].String()
			if err := m.d.l1.Insert("org", sha, st.gen[sha]()); err != nil {
				t.Fatal(err)
			}
		}
	}
	offsOf := func(sets ...[]int64) []int64 {
		var o []int64
		for _, s := range sets {
			for _, b := range s {
				o = append(o, b*BlockSize)
			}
		}
		return o
	}
	listed := func() []hotEntry {
		t.Helper()
		b, err := objs.get("hot/org/" + imageSha)
		if err != nil {
			t.Fatal(err)
		}
		l, _, err := decodeHotList(b)
		if err != nil || len(l) > hotMaxBlocks {
			t.Fatalf("list of %d: %v", len(l), err)
		}
		return l
	}
	job := func(offs []int64) *Mount {
		m := hotFork(t, img, st, objs, imageSha, warmHost)
		<-m.hot.replayDone
		hotJob(t, m, offs, 4)
		m.finishHot()
		m.d.hotWG.Wait()
		return m
	}
	in := func(set []int64, l []hotEntry, from, to int) bool {
		got := map[int64]bool{}
		for _, e := range l[from:to] {
			got[e.Blk] = true
		}
		for _, b := range set {
			if !got[b] {
				return false
			}
		}
		return true
	}

	// Job 1: nothing to replay; the warm reads come first.
	m1 := job(offsOf(warm, cold))
	if n := m1.coldReads.Load(); n != int64(len(cold)) {
		t.Fatalf("job 1: %d cold reads, want %d", n, len(cold))
	}
	l := listed()
	if !in(cold, l, 0, len(cold)) {
		t.Fatalf("job 1's misses are not the head of the list: %v", l[:len(cold)])
	}

	// Job 2: the replay fetches what job 1 missed; the guest misses nothing.
	demand0 := st.lane("r/")
	m2 := job(offsOf(warm, cold))
	t.Logf("job 2: replay fetched %d, %d already local; guest cold reads %d, demand GETs %d",
		m2.hot.fetched.Load(), m2.hot.local.Load(), m2.coldReads.Load(), st.lane("r/")-demand0)
	if n := m2.coldReads.Load(); n != 0 || st.lane("r/") != demand0 {
		t.Fatalf("job 2: %d cold reads, %d demand GETs after the replay", n, st.lane("r/")-demand0)
	}
	if m2.hot.fetched.Load() != int64(len(cold)) {
		t.Fatalf("job 2's replay fetched %d, want %d", m2.hot.fetched.Load(), len(cold))
	}

	// Job 3 reads half of the old misses and misses new blocks: the list
	// now leads with the new ones and keeps the old.
	m3 := job(offsOf(warm, cold[:100], cold2))
	if n := m3.coldReads.Load(); n != int64(len(cold2)) {
		t.Fatalf("job 3: %d cold reads, want only its %d new blocks", n, len(cold2))
	}
	l = listed()
	if !in(cold2, l, 0, len(cold2)) || !in(cold, l, 0, len(l)) {
		t.Fatalf("job 3's list does not lead with its misses or lost the old")
	}
	// Two more jobs like it: the old misses no job read leave the list.
	job(offsOf(warm, cold[:100], cold2))
	m5 := job(offsOf(warm, cold[:100], cold2))
	if n := m5.coldReads.Load(); n != 0 {
		t.Fatalf("job 5: %d cold reads", n)
	}
	l = listed()
	for _, e := range l {
		for _, b := range cold[100:] {
			if e.Blk == b {
				t.Fatalf("block %d, unread for three jobs, is still listed", b)
			}
		}
	}
	if !in(cold2, l, 0, len(l)) || !in(cold[:100], l, 0, len(l)) {
		t.Fatal("a block every job read left the list")
	}
}

// The replays running on a host share one budget of L1 blocks.
func TestHotSetHostBudget(t *testing.T) {
	img, st, imageSha := hotImage(t, 32, 0)
	objs := &memObjects{m: map[string][]byte{}}
	var list []hotEntry
	for blk := int64(0); blk < 32; blk++ {
		list = append(list, hotEntry{Blk: blk, Sha: img.Blocks[blk]})
	}
	_ = objs.PutHotList(context.Background(), "org", imageSha, encodeHotList(list, time.Now()))
	m := hotFork(t, img, st, objs, imageSha, func(m *Mount) {
		l1, err := NewL1(t.TempDir(), 64*BlockSize) // budget: 8 blocks
		if err != nil {
			t.Fatal(err)
		}
		m.d.l1 = l1
		m.d.hotBlocks.Store(5) // other replays hold 5
	})
	<-m.hot.replayDone
	if f := m.hot.fetched.Load(); f != 3 {
		t.Fatalf("fetched %d with 3 left in the host budget", f)
	}
	if n := m.d.hotBlocks.Load(); n != 5 {
		t.Fatalf("the replay left %d blocks charged, want the others' 5", n)
	}
}

// A demand read that joins a replay's fetch of its block does not wait on
// it past hintJoinGrace: it fetches the block itself.
func TestL1DemandJoinsHintBriefly(t *testing.T) {
	l1, err := NewL1(t.TempDir(), 0)
	if err != nil {
		t.Fatal(err)
	}
	raw := make([]byte, BlockSize)
	sha := sum(raw).String()
	release := make(chan struct{})
	started := make(chan struct{})
	go func() {
		_, _ = l1.Ensure(withHint(context.Background()), "org", sha, func(context.Context) ([]byte, error) {
			close(started)
			<-release // queued behind commits, outside the demand reserve
			return raw, nil
		})
	}()
	<-started
	t0 := time.Now()
	buf := make([]byte, 8)
	if _, err := l1.ReadAt(context.Background(), "org", sha, buf, 0, func(context.Context) ([]byte, error) { return raw, nil }); err != nil {
		t.Fatal(err)
	}
	if d := time.Since(t0); d > hintJoinGrace+time.Second || l1.Beside.Load() != 1 {
		t.Fatalf("demand read took %v, fetched beside %d", d, l1.Beside.Load())
	}
	close(release)
}
