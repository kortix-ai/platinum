package main

// Trim a loop-backed data root so the space freed inside it goes back to the
// disk underneath.
//
// On hosts without a dedicated data volume, setup-data-dir.sh puts the data
// root in a sparse XFS image on the root disk (/var/platinum/data.xfs on a loop
// device) mounted without `discard`. Every delete the agent makes — cas-gc,
// template eviction, the reclaim valve, reaped sandboxes, guest trims that
// punch holes in rootfs files — frees blocks inside the XFS, but the image file
// keeps them until someone runs fstrim. On RedFox (2026-11-05) the outer NVMe
// reached 97% while the inner XFS read 74%: all the reclaim had happened, none
// of it had reached the disk. dataDiskReal (realdisk.go) makes the checks see
// that; this gives the space back.
//
// The trim runs in bounded slices (fstrim -o/-l) with a pause between them, at
// nice 19 / ionice idle, one pass at a time: a single whole-filesystem FITRIM
// on a multi-TB XFS walks every AG's free-space tree and holds AG locks while
// it does, and a full pass in 100 GiB slices measured ~1-2 min with no I/O
// stall on that host. A pass runs after the jobs that free space ask for one
// (cas-gc that freed bytes, the reclaim valve, the hourly template sweep), at
// most every dataTrimMinGap, and at least every dataTrimFloor regardless.
//
// Nothing here can stop the agent: a failed slice ends the pass and logs, a
// panic in a pass is recovered and logged, and a host whose data root is not
// a file-backed loop device never runs fstrim at all.

import (
	"context"
	"fmt"
	"log"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	dataTrimSlice        = int64(100) << 30 // bytes of filesystem address space per fstrim call
	dataTrimPause        = 2 * time.Second  // between slices
	dataTrimSliceTimeout = 5 * time.Minute  // one slice; a full pass is ~1-2 min
	dataTrimMinGap       = 10 * time.Minute // between passes asked for by reclaim
	dataTrimFloor        = time.Hour        // a pass at least this often
	dataTrimFirst        = 10 * time.Minute // after agent start: let a roll settle first
)

// trimSlice is one fstrim -o off -l length call.
type trimSlice struct{ off, length int64 }

// trimSlices cuts [0, size) into slices of at most slice bytes. The last one
// is short; a non-positive size or slice yields none.
func trimSlices(size, slice int64) []trimSlice {
	if size <= 0 || slice <= 0 {
		return nil
	}
	out := make([]trimSlice, 0, (size+slice-1)/slice)
	for off := int64(0); off < size; off += slice {
		n := slice
		if size-off < n {
			n = size - off
		}
		out = append(out, trimSlice{off, n})
	}
	return out
}

// dataRootTrimmer schedules and runs trim passes. Every side effect is a field
// so tests drive it without root, a loop device or fstrim.
type dataRootTrimmer struct {
	mu   sync.Mutex  // one pass at a time
	kick chan string // a reason; buffered 1, extra asks coalesce

	slice        int64
	pause        time.Duration
	sliceTimeout time.Duration
	minGap       time.Duration
	floor        time.Duration
	first        time.Duration

	backing func() (trimBacking, bool)                                  // ok=false: not loop-backed, skip
	fsSize  func() (int64, error)                                       // inner filesystem size in bytes
	run     func(ctx context.Context, off, length int64) (int64, error) // bytes fstrim reported trimmed
	sleep   func(time.Duration)
	now     func() time.Time
}

// trimPass is what one pass did.
type trimPass struct {
	ran         bool // false: not loop-backed, or a pass was already running
	slices      int  // slices completed
	total       int  // slices planned
	trimmed     int64
	outerBefore int64
	outerAfter  int64
	imageBefore int64
	imageAfter  int64
	took        time.Duration
	err         error
}

var dataTrim = newDataRootTrimmer()

func newDataRootTrimmer() *dataRootTrimmer {
	return &dataRootTrimmer{
		kick:         make(chan string, 1),
		slice:        dataTrimSlice,
		pause:        dataTrimPause,
		sliceTimeout: dataTrimSliceTimeout,
		minGap:       dataTrimMinGap,
		floor:        dataTrimFloor,
		first:        dataTrimFirst,
		backing:      readTrimBacking,
		fsSize:       dataRootFSSize,
		run:          runFstrimSlice,
		sleep:        time.Sleep,
		now:          time.Now,
	}
}

// kickDataRootTrim asks for a pass soon: space was just freed inside the data
// root. Never blocks. A no-op cost on hosts that are not loop-backed (the pass
// checks and returns).
func kickDataRootTrim(reason string) { dataTrim.request(reason) }

func (t *dataRootTrimmer) request(reason string) {
	select {
	case t.kick <- reason:
	default: // one already pending; it covers this one
	}
}

// loop runs passes until stop closes: an asked-for pass once minGap has passed
// since the last one, and a pass every floor without being asked. The first
// periodic pass comes `first` after start.
func (t *dataRootTrimmer) loop(stop <-chan struct{}) {
	t.loopWith(stop, func(reason string) { t.pass(reason) })
}

// loopWith is loop with the pass injectable, for tests of the schedule alone.
func (t *dataRootTrimmer) loopWith(stop <-chan struct{}, pass func(reason string)) {
	last := t.now().Add(t.first - t.floor) // periodic pass due at start+first
	pending, reason := false, ""
	for {
		due := last.Add(t.floor)
		if pending {
			due = last.Add(t.minGap)
		}
		wait := max(due.Sub(t.now()), 0)
		timer := time.NewTimer(wait)
		select {
		case <-stop:
			timer.Stop()
			return
		case r := <-t.kick:
			timer.Stop()
			if !pending {
				reason = r
			}
			pending = true
			continue
		case <-timer.C:
		}
		why := "periodic"
		if pending {
			why = reason
		}
		pending, reason = false, ""
		pass(why)
		last = t.now()
	}
}

// pass trims the whole data root once, slice by slice, if it is loop-backed.
// It never panics and never runs concurrently with another pass.
func (t *dataRootTrimmer) pass(reason string) (p trimPass) {
	if !t.mu.TryLock() {
		return p
	}
	defer t.mu.Unlock()
	defer func() {
		if r := recover(); r != nil {
			p.err = fmt.Errorf("panic: %v", r)
			log.Printf("[data-trim] pass panicked (recovered): %v", r)
		}
	}()
	before, ok := t.backing()
	if !ok {
		return p
	}
	size, err := t.fsSize()
	if err != nil {
		p.ran, p.err = true, fmt.Errorf("statfs data root: %w", err)
		log.Printf("[data-trim] %s: %v — skipped", reason, p.err)
		return p
	}
	p.ran = true
	p.outerBefore, p.imageBefore = before.outerAvail, before.fileAlloc
	start := t.now()
	slices := trimSlices(size, t.slice)
	p.total = len(slices)
	for i, s := range slices {
		if i > 0 {
			t.sleep(t.pause)
		}
		ctx, cancel := context.WithTimeout(context.Background(), t.sliceTimeout)
		n, err := t.run(ctx, s.off, s.length)
		cancel()
		if err != nil {
			// A later slice would most likely fail the same way; the next pass retries.
			p.err = fmt.Errorf("slice %d/%d (offset %d GiB): %w", i+1, len(slices), s.off>>30, err)
			break
		}
		p.slices++
		p.trimmed += n
	}
	p.took = t.now().Sub(start)
	if after, ok := t.backing(); ok {
		p.outerAfter, p.imageAfter = after.outerAvail, after.fileAlloc
	}
	const gib = float64(1 << 30)
	log.Printf("[data-trim] %s: %d/%d slices in %s; image %.1f→%.1f GiB (returned %.1f GiB); outer free %.1f→%.1f GiB; fstrim reported %.1f GiB",
		reason, p.slices, p.total, p.took.Round(time.Second),
		float64(p.imageBefore)/gib, float64(p.imageAfter)/gib, float64(p.imageBefore-p.imageAfter)/gib,
		float64(p.outerBefore)/gib, float64(p.outerAfter)/gib, float64(p.trimmed)/gib)
	if p.err != nil {
		captureErr(p.err, "data-trim", map[string]string{"reason": reason, "slices": strconv.Itoa(p.slices)})
	}
	return p
}

// trimBacking is the disk under a loop-backed data root, read before and after
// a pass to log what the pass gave back.
type trimBacking struct {
	outerAvail int64 // bytes free on the filesystem that holds the image file
	fileAlloc  int64 // bytes the image file occupies there
}

// readTrimBacking is ok only when the data root is a file-backed loop device
// (realdisk.go's loopBackingFile) and both numbers are readable.
func readTrimBacking() (trimBacking, bool) {
	file, ok := loopBackingFile(dataRoot)
	if !ok {
		return trimBacking{}, false
	}
	var fs syscall.Stat_t
	if err := syscall.Stat(file, &fs); err != nil {
		return trimBacking{}, false
	}
	var outer syscall.Statfs_t
	if err := syscall.Statfs(filepath.Dir(file), &outer); err != nil {
		return trimBacking{}, false
	}
	return trimBacking{outerAvail: int64(outer.Bavail) * int64(outer.Bsize), fileAlloc: fs.Blocks * 512}, true
}

// dataRootFSSize is the inner filesystem's size: the address space fstrim -o/-l
// range over: the data filesystem's own statfs, not dataDiskReal's minimum.
func dataRootFSSize() (int64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dataRoot, &st); err != nil {
		return 0, err
	}
	return int64(st.Blocks) * int64(st.Bsize), nil
}

// runFstrimSlice trims one range of the data root at the lowest CPU and I/O
// priority and returns the bytes fstrim reports trimmed.
func runFstrimSlice(ctx context.Context, off, length int64) (int64, error) {
	cmd := exec.CommandContext(ctx, "nice", "-n", "19", "ionice", "-c", "3",
		"fstrim", "-v", "-o", strconv.FormatInt(off, 10), "-l", strconv.FormatInt(length, 10), dataRoot)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return 0, fmt.Errorf("%w: %s", err, strings.TrimSpace(string(out)))
	}
	return fstrimBytes(string(out)), nil
}

// dataRootTrimLoop is the agent's goroutine. Logs once whether this host needs it.
func dataRootTrimLoop() {
	if _, ok := loopBackingFile(dataRoot); ok {
		log.Printf("[data-trim] %s is a loop-backed image: trimming it after reclaim and every %s", dataRoot, dataTrimFloor)
	}
	dataTrim.loop(nil)
}
