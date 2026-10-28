package volimg

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"runtime"
	"sort"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type newCall struct {
	idx int
	sha SHA
	raw SHA // of the bytes New was handed
}

// planBoth plans the same commit with the serial planner and PlanChunks.
func planBoth(t *testing.T, in ChunkPlanIn) ChunkPlanStats {
	t.Helper()
	run := func(plan func(ChunkPlanIn) (*ChunkPlan, error)) (*ChunkPlan, []newCall) {
		var calls []newCall
		in := in
		in.New = func(idx int, sha SHA, raw []byte) error {
			calls = append(calls, newCall{idx, sha, Sum(raw)})
			return nil
		}
		p, err := plan(in)
		if err != nil {
			t.Fatal(err)
		}
		return p, calls
	}
	want, wantNew := run(planChunksSerial)
	for _, procs := range []int{1, runtime.GOMAXPROCS(0), 16} {
		old := runtime.GOMAXPROCS(procs)
		got, gotNew := run(PlanChunks)
		runtime.GOMAXPROCS(old)
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("GOMAXPROCS=%d: plan differs from the serial planner's\n got %s, %d chunks\nwant %s, %d chunks", procs, got.Stats, len(got.Chunks), want.Stats, len(want.Chunks))
		}
		if !reflect.DeepEqual(gotNew, wantNew) {
			t.Fatalf("GOMAXPROCS=%d: New saw %d calls, the serial planner made %d (or in another order)", procs, len(gotNew), len(wantNew))
		}
	}
	return want.Stats
}

// synthIn is the plan input of committing s's dirty units over base.
func synthIn(s *synthImage, st *MemStore, base map[int64]SHA, dirty map[int64]bool, files []FileExtents, cdc *Chunker) ChunkPlanIn {
	var blocks []int64
	seen := map[int64]bool{}
	for u := range dirty {
		blk := u / unitsPerBlock
		if !seen[blk] && !IsZero(s.img[blk*BlockSize:(blk+1)*BlockSize]) {
			blocks = append(blocks, blk)
		}
		seen[blk] = true
	}
	sort.Slice(blocks, func(i, j int) bool { return blocks[i] < blocks[j] })
	return ChunkPlanIn{
		Blocks: blocks, Files: files, CDC: cdc,
		Read:  func(off int64, p []byte) error { copy(p, s.img[off:]); return nil },
		Dirty: func(u int64) bool { return dirty[u] },
		Base: func(blk int64) (*Recipe, error) {
			sha := base[blk]
			if sha.IsZero() {
				return nil, nil
			}
			r, err := st.GetRecipe(context.Background(), "org", sha.String())
			if errors.Is(err, ErrNotFound) {
				return nil, nil
			}
			return r, err
		},
	}
}

// The pipelined planner makes the serial planner's plan, chunk for chunk,
// and calls New the same way, over random commits: files spanning blocks
// and many segments, sparse files, small files, duplicates and hard links,
// metadata, discards, and a base whose chunks the next commit inherits.
func TestPlanParallelMatchesSerial(t *testing.T) {
	var seen ChunkPlanStats
	for seed := uint64(1); seed <= 6; seed++ {
		t.Run(fmt.Sprint(seed), func(t *testing.T) {
			s := newSynth(64, seed)
			c := &synthCommit{t: t, st: NewMemStore(), cat: newMemCatalog(), org: "org", shas: map[int64]SHA{}}
			if seed%2 == 0 {
				c.cdc = NewChunker(CDCParams{Min: 512, Avg: 2048, Max: 8192})
			}
			dirty := map[int64]bool{}
			var changed []*synthFile
			for i := 0; i < 24; i++ {
				changed = append(changed, s.newFile(s.content(s.r.IntN(512<<10)), dirty))
			}
			changed = append(changed, s.newFile(s.content(5<<20+s.r.IntN(1<<20)), dirty)) // several segments and pieces
			changed = append(changed, s.newFile(s.fileData(changed[0]), dirty))           // a duplicate
			s.metadata(300, dirty)
			c.commit(s, dirty, changed)

			for round := 0; round < 3; round++ {
				dirty = map[int64]bool{}
				changed = nil
				ids := make([]uint64, 0, len(s.files))
				for ino := range s.files {
					ids = append(ids, ino)
				}
				sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
				for k := 0; k < 6; k++ {
					f := s.files[ids[s.r.IntN(len(ids))]]
					d := s.fileData(f)
					switch s.r.IntN(4) {
					case 0:
						if len(d) > 0 {
							at := s.r.IntN(len(d))
							copy(d[at:], s.content(min(len(d)-at, 1+s.r.IntN(64<<10))))
						}
					case 1:
						d = append(d, s.content(1+s.r.IntN(200<<10))...)
					case 2:
						at := s.r.IntN(len(d) + 1)
						d = append(append(append([]byte(nil), d[:at]...), s.content(1+s.r.IntN(5000))...), d[at:]...)
					case 3:
						f.units = append(f.units, -1, -1, -1)
						d = append(d, make([]byte, 3*UnitSize)...)
						d = append(d, s.content(1+s.r.IntN(30<<10))...)
					}
					s.writeFile(f, d, dirty)
					changed = append(changed, f)
				}
				changed = append(changed, s.newFile(s.content(s.r.IntN(300<<10)), dirty))
				s.metadata(40, dirty)
				for k := 0; k < 10; k++ {
					u := s.r.Int64N(s.nunits())
					clear(s.img[u*UnitSize : (u+1)*UnitSize])
					dirty[u] = true
				}
				// A block rewritten whole.
				blk := s.r.Int64N(int64(len(s.img) / BlockSize))
				for u := blk * unitsPerBlock; u < (blk+1)*unitsPerBlock; u++ {
					dirty[u] = true
				}
				var files []FileExtents
				for _, f := range changed {
					files = append(files, s.extents(f))
				}
				// A hard link, and an extent that is not unit aligned.
				files = append(files, files[0])
				if len(files[1].Extents) > 0 {
					x := files[1].Extents[0]
					files = append(files, FileExtents{Ino: 1 << 40, Extents: []Extent{{FileOff: 1, ImageOff: x.ImageOff, Len: x.Len}, x}})
				}
				st := planBoth(t, synthIn(s, c.st, c.shas, dirty, files, c.cdc))
				seen.Inherited += st.Inherited
				seen.Pieces += st.Pieces
				seen.FileChunks += st.FileChunks
				c.commit(s, dirty, changed)
			}
		})
	}
	if seen.Inherited == 0 || seen.Pieces == 0 || seen.FileChunks == 0 {
		t.Fatalf("the commits did not exercise every source: %+v", seen)
	}
}

// Large contiguous and fragmented images: many jobs, each many segments.
func TestPlanParallelMatchesSerialLarge(t *testing.T) {
	for _, frag := range []bool{false, true} {
		img := newBenchImage(48, 7, frag)
		in := img.in(func(off int64, p []byte) error { copy(p, img.img[off:]); return nil })
		// Units no file reports, some zero: pieces.
		for i := 0; i < 200; i++ {
			u := (int64(i) * 7919) % int64(len(img.img)/UnitSize)
			if i%3 == 0 {
				clear(img.img[u*UnitSize : (u+1)*UnitSize])
			}
		}
		in.Files = in.Files[:len(in.Files)*2/3]
		planBoth(t, in)
	}
}

func goroutinesSettle(t *testing.T, before int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for runtime.NumGoroutine() > before {
		if time.Now().After(deadline) {
			buf := make([]byte, 1<<20)
			t.Fatalf("%d goroutines left behind:\n%s", runtime.NumGoroutine()-before, buf[:runtime.Stack(buf, true)])
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// A plan that fails, by New, by a read or by a base recipe, returns that
// error promptly, makes no New call after it, and leaves no goroutine.
func TestPlanParallelStopsOnError(t *testing.T) {
	img := newBenchImage(64, 3, true)
	slow := func(off int64, p []byte) error {
		time.Sleep(200 * time.Microsecond)
		copy(p, img.img[off:])
		return nil
	}
	t.Run("new", func(t *testing.T) {
		before := runtime.NumGoroutine()
		boom := errors.New("catalog said no")
		var calls, after atomic.Int64
		in := img.in(slow)
		in.New = func(int, SHA, []byte) error {
			if calls.Add(1) > 5 {
				after.Add(1)
				return boom
			}
			return nil
		}
		start := time.Now()
		_, err := PlanChunks(in)
		if !errors.Is(err, boom) {
			t.Fatalf("err = %v", err)
		}
		if after.Load() != 1 {
			t.Fatalf("New called %d times after it failed", after.Load()-1)
		}
		if d := time.Since(start); d > 2*time.Second {
			t.Fatalf("plan took %s to stop", d)
		}
		goroutinesSettle(t, before)
	})

	t.Run("read", func(t *testing.T) {
		before := runtime.NumGoroutine()
		bad := errors.New("overlay read failed")
		in := img.in(func(off int64, p []byte) error {
			if off <= 40<<20 && off+int64(len(p)) > 40<<20 {
				return bad
			}
			copy(p, img.img[off:])
			return nil
		})
		want, wantErr := planChunksSerial(in)
		_, err := PlanChunks(in)
		if !errors.Is(err, bad) || !errors.Is(wantErr, bad) || want != nil {
			t.Fatalf("err = %v, serial %v", err, wantErr)
		}
		goroutinesSettle(t, before)
	})

	t.Run("base", func(t *testing.T) {
		before := runtime.NumGoroutine()
		bad := errors.New("recipe read failed")
		in := img.in(slow)
		in.Files = nil
		in.Dirty = func(u int64) bool { return u%2 == 0 }
		in.Base = func(blk int64) (*Recipe, error) {
			if blk == 9 {
				return nil, bad
			}
			return nil, nil
		}
		_, err := PlanChunks(in)
		if !errors.Is(err, bad) || !strings.Contains(err.Error(), "block 9") {
			t.Fatalf("err = %v", err)
		}
		goroutinesSettle(t, before)
	})
}

// A panic on any goroutine the plan starts (a read in a file stream's read
// ahead or in a block's pieces, Dirty on the producer, a base recipe fetch)
// is the plan's *PanicError, not the process's; one in New, on PlanChunks'
// own goroutine, still unwinds to the caller, and either way no goroutine
// and no worker budget is left behind.
func TestPlanParallelPanics(t *testing.T) {
	img := newBenchImage(64, 3, true)
	read := func(off int64, p []byte) error { copy(p, img.img[off:]); return nil }
	cases := map[string]func(in *ChunkPlanIn){
		"stream read": func(in *ChunkPlanIn) {
			in.Read = func(off int64, p []byte) error {
				if off <= 40<<20 && off+int64(len(p)) > 40<<20 {
					panic("overlay index out of range")
				}
				return read(off, p)
			}
		},
		"piece read": func(in *ChunkPlanIn) {
			in.Files = nil
			in.Read = func(off int64, p []byte) error {
				if off/BlockSize == 9 {
					panic("overlay index out of range")
				}
				return read(off, p)
			}
		},
		"dirty": func(in *ChunkPlanIn) {
			dirty := in.Dirty
			in.Dirty = func(u int64) bool {
				if u >= 30*unitsPerBlock {
					panic("bitmap index out of range")
				}
				return dirty(u)
			}
		},
		"base": func(in *ChunkPlanIn) {
			in.Files = nil
			in.Dirty = func(u int64) bool { return u%2 == 0 }
			in.Base = func(blk int64) (*Recipe, error) {
				if blk == 9 {
					panic("recipe decode")
				}
				return nil, nil
			}
		},
	}
	for name, mod := range cases {
		t.Run(name, func(t *testing.T) {
			before := runtime.NumGoroutine()
			in := img.in(read)
			mod(&in)
			_, err := PlanChunks(in)
			var pe *PanicError
			if !errors.As(err, &pe) {
				t.Fatalf("err = %v, want a *PanicError", err)
			}
			goroutinesSettle(t, before)
			if n := planExtra.Load(); n != 0 {
				t.Fatalf("%d extra workers still taken", n)
			}
		})
	}

	t.Run("new", func(t *testing.T) {
		before := runtime.NumGoroutine()
		in := img.in(func(off int64, p []byte) error {
			time.Sleep(100 * time.Microsecond)
			return read(off, p)
		})
		var calls atomic.Int64
		in.New = func(int, SHA, []byte) error {
			if calls.Add(1) == 5 {
				panic("writer bug")
			}
			return nil
		}
		func() {
			defer func() {
				if p := recover(); p != "writer bug" {
					t.Fatalf("recovered %v", p)
				}
			}()
			_, _ = PlanChunks(in)
			t.Fatal("PlanChunks returned")
		}()
		goroutinesSettle(t, before)
		if n := planExtra.Load(); n != 0 {
			t.Fatalf("%d extra workers still taken", n)
		}
	})
}

// Plans at once share one host-wide budget of extra workers: each gets one
// worker of its own, and the extras never pass GOMAXPROCS together.
func TestPlanWorkersHostBudget(t *testing.T) {
	old := runtime.GOMAXPROCS(6)
	defer runtime.GOMAXPROCS(old)
	var got []int
	var releases []func()
	for i := 0; i < 5; i++ {
		n, release := planWorkers()
		got = append(got, n)
		releases = append(releases, release)
	}
	if want := []int{6, 2, 1, 1, 1}; !reflect.DeepEqual(got, want) {
		t.Fatalf("workers = %v, want %v", got, want)
	}
	releases[0]()
	if n, release := planWorkers(); n != 6 {
		t.Fatalf("after a release: workers = %d, want 6", n)
	} else {
		release()
	}
	for _, r := range releases[1:] {
		r()
	}
	if n := planExtra.Load(); n != 0 {
		t.Fatalf("%d extra workers still taken", n)
	}
}
