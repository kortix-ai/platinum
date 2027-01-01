package volgw

import (
	"fmt"
	"math/rand"
	"os"
	"runtime"
	"sort"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// TestSubImageMeasureHeadStream measures a sub_path folder of many files
// under a stream of small head moves, the derivation a head move costs and
// how far behind a mount of the folder runs, under two policies:
//
//   - full: every head move derives the folder whole, and a sync only takes
//     the current head's image (it is answered "still being derived"
//     otherwise, and retries);
//   - delta: one derivation of the folder at a time, each from the image
//     before it, and a sync takes the newest image there is.
//
// Opt-in (PT_SUBDERIVE_MEASURE=1): it builds a folder of PT_SUBDERIVE_FILES
// (50k) files. PT_SUBDERIVE_EVERY (3s) spaces the head moves,
// PT_SUBDERIVE_MOVES (20) counts them, PT_SUBDERIVE_LAT (0) is the store
// latency per object.
func TestSubImageMeasureHeadStream(t *testing.T) {
	if os.Getenv("PT_SUBDERIVE_MEASURE") != "1" {
		t.Skip("PT_SUBDERIVE_MEASURE is not set")
	}
	env := func(k string, d int) int {
		if v, err := strconv.Atoi(os.Getenv(k)); err == nil {
			return v
		}
		return d
	}
	files, moves := env("PT_SUBDERIVE_FILES", 50_000), env("PT_SUBDERIVE_MOVES", 20)
	// The rig's store holds every block in memory: stop well before the
	// shared host runs short.
	budget := uint64(env("PT_SUBDERIVE_MAX_HEAP_MB", 3000)) << 20
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		for {
			select {
			case <-stop:
				return
			case <-time.After(200 * time.Millisecond):
			}
			var ms runtime.MemStats
			runtime.ReadMemStats(&ms)
			if ms.HeapAlloc > budget {
				panic(fmt.Sprintf("measure: heap %d MiB over its budget", ms.HeapAlloc>>20))
			}
		}
	}()
	policies := []string{"full", "delta"}
	if p := os.Getenv("PT_SUBDERIVE_POLICY"); p != "" {
		policies = []string{p}
	}
	every := time.Duration(env("PT_SUBDERIVE_EVERY_MS", 3000)) * time.Millisecond
	lat := time.Duration(env("PT_SUBDERIVE_LAT_US", 0)) * time.Microsecond
	r := &subRig{mergeRig: newMergeRig(t, lat)}
	r.g = r.gateway(r.helper)
	const size = 2 << 30
	_, err := r.g.MkEmpty(r.ctx, 2)
	r.must(err)
	t0 := time.Now()
	dirs := files / 100
	genesis := r.genesis(size, func(fs *volimg.Volfs, img *volimg.Layered) {
		mkdirT(r.mergeRig, fs, "a")
		for d := 0; d < dirs; d++ {
			mkdirT(r.mergeRig, fs, fmt.Sprintf("a/d%04d", d))
		}
		for i := 0; i < files; i++ {
			writeBench(r.mergeRig, fs, img, fmt.Sprintf("a/d%04d/f%05d", i%dirs, i), benchBytes(i, 500+i%3000))
		}
		mkdirT(r.mergeRig, fs, "b")
		writeBench(r.mergeRig, fs, img, "b/x", benchBytes(7, 5000))
	})
	t.Logf("genesis: %d files in %d folders, %v", files, dirs, time.Since(t0).Round(time.Millisecond))

	// A head move: a few small files of the folder written, one removed,
	// one added, and a file beside it.
	rng := rand.New(rand.NewSource(1))
	var mu sync.Mutex
	move := func(base volimg.CommitRef, k int) volimg.CommitRef {
		mu.Lock()
		defer mu.Unlock()
		return r.side(base, func(fs *volimg.Volfs, img *volimg.Layered) {
			for j := 0; j < 4; j++ {
				i := rng.Intn(files)
				writeBench(r.mergeRig, fs, img, fmt.Sprintf("a/d%04d/f%05d", i%dirs, i), benchBytes(k*100+j, 500+rng.Intn(3000)))
			}
			if i := rng.Intn(files); true {
				if _, err := fs.Stat(fmt.Sprintf("a/d%04d/f%05d", i%dirs, i)); err == nil {
					r.must(fs.Remove(fmt.Sprintf("a/d%04d/f%05d", i%dirs, i), false))
				}
			}
			writeBench(r.mergeRig, fs, img, fmt.Sprintf("a/d%04d/new%03d", rng.Intn(dirs), k), benchBytes(k, 1200))
			writeBench(r.mergeRig, fs, img, "b/x", benchBytes(k, 5000))
		})
	}
	derive := func(c volimg.CommitRef, from *SubImageFrom) (*SubImageResult, time.Duration) {
		start := time.Now()
		res, err := r.g.SubImage(r.ctx, SubImageReq{VolumeID: r.vol, OrgID: r.org, Commit: c, SubPath: "a", MaxBytes: 8 << 30, From: from})
		r.must(err)
		return res, time.Since(start)
	}

	// 1. One head move's derivation, whole and as a delta.
	base, _ := derive(genesis, nil)
	baseSub := base
	p := genesis
	var fullT, deltaT []time.Duration
	for k := 1; k <= 6; k++ {
		h := move(p, k)
		res, d := derive(h, fromOf(p, baseSub))
		deltaT = append(deltaT, d)
		if k%3 == 1 && os.Getenv("PT_SUBDERIVE_POLICY") != "delta" {
			dir := volimg.SubDir(r.org, r.vol, h.CommitID, "a")
			img, err := r.st.GetFile(r.ctx, dir+"/image.json")
			r.must(err)
			ix, err := r.st.GetFile(r.ctx, dir+"/index.bin")
			r.must(err)
			r.forget(h)
			_, f := derive(h, nil)
			fullT = append(fullT, f)
			r.must(r.st.PutFile(r.ctx, dir+"/index.bin", ix))
			r.must(r.st.PutFile(r.ctx, dir+"/image.json", img))
		}
		p, baseSub = h, res
	}
	t.Logf("[measure] derivation per head move, %d-file folder: full %v, delta %v", files, durs(fullT), durs(deltaT))

	// 2. A stream of head moves, a mount of the folder syncing behind it.
	for _, policy := range policies {
		res := stream(t, policy, p, baseSub, moves, every, move, derive)
		t.Logf("[measure] %s: %d head moves every %v: %s", policy, moves, every, res)
	}
}

// durs summarizes durations: min / median / max.
func durs(ds []time.Duration) string {
	if len(ds) == 0 {
		return "-"
	}
	s := append([]time.Duration(nil), ds...)
	sort.Slice(s, func(i, j int) bool { return s[i] < s[j] })
	q := func(f float64) time.Duration { return s[int(f*float64(len(s)-1))].Round(time.Millisecond) }
	return fmt.Sprintf("min=%v p50=%v p95=%v max=%v n=%d", q(0), q(0.5), q(0.95), q(1), len(s))
}

// stream moves head every `every`, derives under policy, and has a mount
// sync (a head read each second, as a host's syncs and retries do) from the
// start to 30 s past the last move. It reports the derivations, the head
// reads answered "still being derived" (the CP's 503 under the full
// policy), and each head move's lag: until the mount shows that head or a
// later one.
func stream(t *testing.T, policy string, p0 volimg.CommitRef, sub0 *SubImageResult, moves int, every time.Duration,
	move func(volimg.CommitRef, int) volimg.CommitRef, derive func(volimg.CommitRef, *SubImageFrom) (*SubImageResult, time.Duration)) string {
	type img struct {
		seq int
		c   volimg.CommitRef
		sub *SubImageResult
	}
	var mu sync.Mutex
	heads := []volimg.CommitRef{p0}
	movedAt := []time.Time{time.Now()}
	images := map[int]img{0: {0, p0, sub0}}
	newest := 0 // the newest derived seq
	var deriveT []time.Duration
	derivations := 0
	var wg sync.WaitGroup
	busy := false
	var kick func()
	start := func(seq int) {
		mu.Lock()
		c := heads[seq]
		var from *SubImageFrom
		if policy == "delta" {
			from = fromOf(images[newest].c, images[newest].sub)
		}
		derivations++
		mu.Unlock()
		wg.Add(1)
		go func() {
			defer wg.Done()
			res, d := derive(c, from)
			mu.Lock()
			deriveT = append(deriveT, d)
			images[seq] = img{seq, c, res}
			if seq > newest {
				newest = seq
			}
			busy = false
			mu.Unlock()
			if policy == "delta" {
				kick()
			}
		}()
	}
	// delta: one at a time, for the head as it is when the last one lands.
	kick = func() {
		mu.Lock()
		h := len(heads) - 1
		if busy || h <= newest {
			mu.Unlock()
			return
		}
		busy = true
		mu.Unlock()
		start(h)
	}
	shows := 0
	reached := make([]time.Duration, moves+1)
	for i := range reached {
		reached[i] = -1
	}
	notFound := 0
	done := make(chan struct{})
	var sw sync.WaitGroup
	sw.Add(1)
	go func() { // the mount's syncs
		defer sw.Done()
		tick := time.NewTicker(time.Second)
		defer tick.Stop()
		for {
			select {
			case <-done:
				return
			case <-tick.C:
			}
			mu.Lock()
			h := len(heads) - 1
			got := -1
			if policy == "full" {
				if _, ok := images[h]; ok {
					got = h
				} else if h > shows {
					notFound++
				}
			} else if newest > shows {
				got = newest
			}
			if got > shows {
				for s := shows + 1; s <= got; s++ {
					reached[s] = time.Since(movedAt[s])
				}
				shows = got
			}
			mu.Unlock()
		}
	}()
	cur := p0
	for k := 1; k <= moves; k++ {
		time.Sleep(every)
		cur = move(cur, 1000+k)
		mu.Lock()
		heads = append(heads, cur)
		movedAt = append(movedAt, time.Now())
		mu.Unlock()
		if policy == "full" {
			start(k)
		} else {
			kick()
		}
	}
	time.Sleep(30 * time.Second)
	close(done)
	sw.Wait()
	wg.Wait()
	var lags []time.Duration
	never := 0
	for s := 1; s <= moves; s++ {
		if reached[s] < 0 {
			never++
			continue
		}
		lags = append(lags, reached[s])
	}
	return fmt.Sprintf("derivations=%d (each %s) still-deriving-answers=%d sync lag %s, never reached within 30 s of the last move: %d",
		derivations, durs(deriveT), notFound, durs(lags), never)
}
