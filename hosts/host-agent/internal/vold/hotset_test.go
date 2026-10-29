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
		if !distinct[e.Blk] || e.Sha != img.Blocks[e.Blk] {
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
	in := []hotEntry{{Blk: 7, Sha: sum([]byte("a"))}, {Blk: 1 << 20, Sha: sum([]byte("b"))}, {Blk: 0}}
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
	novel, dropped := hotDiff([]hotEntry{{Blk: 3}, {Blk: 1}}, []hotEntry{{Blk: 1}, {Blk: 9}, {Blk: 4}})
	if novel != 1 || dropped != 2 {
		t.Fatalf("diff: novel %d dropped %d", novel, dropped)
	}
}

// A list is what one guest read: a fork that replayed a list and read only
// part of it writes its own reads in its place, never the union; reads a
// commit makes of the same base are not the guest's; the list follows the
// commit a mount closes on; and a shutdown saves what was recorded so far.
func TestHotSetRecordsOnlyTheGuest(t *testing.T) {
	img, st, imageSha := hotImage(t, 64, 0)
	objs := &memObjects{m: map[string][]byte{}}
	var stale []hotEntry
	for blk := int64(0); blk < 64; blk++ {
		stale = append(stale, hotEntry{Blk: blk, Sha: img.Blocks[blk]})
	}
	_ = objs.PutHotList(context.Background(), "org", imageSha, encodeHotList(stale, time.Now()))

	m := hotFork(t, img, st, objs, imageSha)
	<-m.hot.replayDone
	buf := make([]byte, 4096)
	for blk := int64(10); blk < 20; blk++ {
		if err := m.readAt(context.Background(), buf, blk*BlockSize); err != nil {
			t.Fatal(err)
		}
	}
	// A commit's view reads the base through the mount too.
	if err := m.ls.Load().readAt(context.Background(), m, buf, 40*BlockSize, false); err != nil {
		t.Fatal(err)
	}
	m.finishHot()
	m.d.hotWG.Wait()
	b, _ := objs.get("hot/org/" + imageSha)
	list, _, err := decodeHotList(b)
	if err != nil || len(list) != 10 || list[0].Blk != 10 || list[9].Blk != 19 {
		t.Fatalf("saved %v (%v): want blocks 10..19 alone", list, err)
	}

	// Closed on a later commit with nothing left to commit: the list is
	// written under that commit's image at the close.
	m2 := hotFork(t, img, st, objs, imageSha)
	<-m2.hot.replayDone
	for blk := int64(30); blk < 40; blk++ {
		_ = m2.readAt(context.Background(), buf, blk*BlockSize)
	}
	next := sum([]byte("the job's final commit")).String()
	m2.st.BaseRef.ImageSha = next
	m2.startLoop()
	if err := m2.Close(context.Background(), CloseOpts{}); err != nil {
		t.Fatal(err)
	}
	m2.d.hotWG.Wait()
	if b, err := objs.get("hot/org/" + next); err != nil {
		t.Fatalf("no list under the image closed on: %v", err)
	} else if l, _, _ := decodeHotList(b); len(l) != 10 || l[0].Blk != 30 {
		t.Fatalf("forwarded %v", l)
	}

	// A shutdown mid-window saves the recording, after the context ends.
	m3 := hotFork(t, img, st, objs, sum([]byte("a third image")).String())
	<-m3.hot.replayDone
	for blk := int64(50); blk < 60; blk++ {
		_ = m3.readAt(context.Background(), buf, blk*BlockSize)
	}
	m3.d.mounts["m3"] = m3
	m3.d.Shutdown()
	if _, err := objs.get("hot/org/" + sum([]byte("a third image")).String()); err != nil {
		t.Fatalf("a shutdown lost the recording: %v", err)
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
