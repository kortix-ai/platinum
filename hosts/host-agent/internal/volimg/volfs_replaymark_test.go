package volimg

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"
)

// A replay from a mark must leave exactly the image a replay of the whole
// log leaves. A kernel churns a small (4 MiB) journal through many crash
// cuts, so its log wraps and its tail passes the marks; each cut is
// replayed whole and from the last cut's mark, over the image that cut's
// replay made, and the two must agree byte for byte and be clean. Some
// cuts' results are thrown away (the commit never landed): the next cut
// replays from the older mark, over the older image. Needs root, a loop
// device, e2fsprogs and PT_VOLFS_TEST_HELPER. Each cut logs the log blocks
// each replay wrote and its time (helper start, replay, and for the mark the
// carried blocks laid back), and the run logs the totals and medians.
func TestJournalReplayFromAMarkIsTheWholeReplay(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" || os.Geteuid() != 0 {
		t.Skip("needs root and PT_VOLFS_TEST_HELPER")
	}
	run := func(name string, args ...string) string {
		t.Helper()
		out, err := exec.Command(name, args...).CombinedOutput()
		if err != nil {
			t.Fatalf("%s %v: %v\n%s", name, args, err, out)
		}
		return string(out)
	}
	dir := t.TempDir()
	dev, mnt := filepath.Join(dir, "dev"), filepath.Join(dir, "mnt")
	if err := os.WriteFile(dev, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(dev, 256<<20); err != nil {
		t.Fatal(err)
	}
	run("mkfs.ext4", "-q", "-F", "-b", "4096", "-J", "size=4", "-O", "metadata_csum,64bit", dev)
	if err := os.Mkdir(mnt, 0o755); err != nil {
		t.Fatal(err)
	}
	// commit=1: the guest commits its transactions to the log every second,
	// and writes their blocks home only later (writeback, checkpoints), so
	// the device lags the log as a running guest's does.
	run("mount", "-o", "loop,noatime,commit=1", dev, mnt)
	mounted := true
	defer func() {
		if mounted {
			_ = exec.Command("umount", mnt).Run()
		}
	}()

	// replay runs the helper over a copy of the cut (the epoch as written)
	// and, from a mark, lays back each eligible block from base. It returns
	// the log blocks the helper replayed and the time from the helper's start
	// to the last block laid back (the copy of the cut is not counted).
	replay := func(cut, out string, from *JournalMark, base string) (*ReplayOutcome, uint32, time.Duration) {
		t.Helper()
		run("cp", "--sparse=always", cut, out)
		f, err := os.OpenFile(out, os.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		start := time.Now()
		fs, err := StartVolfs(context.Background(), VolfsOptions{Helper: helper, ReplayJournal: true, ReplayMarks: true, ReplayFrom: from}, fileIO{f})
		if err != nil {
			t.Fatalf("replay of %s: %v", filepath.Base(cut), err)
		}
		o, replayed := fs.ReplayOut, fs.Replay
		if err := fs.Close(); err != nil {
			t.Fatal(err)
		}
		if o == nil {
			t.Fatal("the helper sent no mark")
		}
		if len(o.Eligible) > 0 {
			b, err := os.Open(base)
			if err != nil {
				t.Fatal(err)
			}
			defer b.Close()
			buf := make([]byte, 4096)
			for _, blk := range o.Eligible {
				if _, err := b.ReadAt(buf, int64(blk)*4096); err != nil {
					t.Fatal(err)
				}
				if _, err := f.WriteAt(buf, int64(blk)*4096); err != nil {
					t.Fatal(err)
				}
			}
		}
		return o, replayed, time.Since(start)
	}
	same := func(a, b string) bool {
		x, err := os.ReadFile(a)
		if err != nil {
			t.Fatal(err)
		}
		y, err := os.ReadFile(b)
		if err != nil {
			t.Fatal(err)
		}
		return bytes.Equal(x, y)
	}

	var mark *JournalMark
	base := ""
	used, carried, wrapped, behind := 0, 0, false, 0
	lastBlock := uint32(0)
	var wholeBlocks, incBlocks uint64
	var wholeTimes, incTimes []time.Duration
	const cuts = 40
	for i := 0; i < cuts; i++ {
		// Metadata churn: new files, renames, a removed tree (its blocks
		// are revoked, and a large file takes them back as data).
		d := filepath.Join(mnt, fmt.Sprintf("r%d", i))
		if err := os.MkdirAll(filepath.Join(d, "sub"), 0o755); err != nil {
			t.Fatal(err)
		}
		for k := 0; k < 300; k++ {
			p := filepath.Join(d, "sub", fmt.Sprintf("f%d", k))
			if err := os.WriteFile(p, []byte(strings.Repeat(string(rune('a'+k%26)), 100+k)), 0o644); err != nil {
				t.Fatal(err)
			}
			if k%5 == 0 {
				_ = os.Rename(p, p+".r")
			}
		}
		if i >= 3 {
			_ = os.RemoveAll(filepath.Join(mnt, fmt.Sprintf("r%d", i-3)))
		}
		if err := os.WriteFile(filepath.Join(mnt, fmt.Sprintf("big%d", i%4)), bytes.Repeat([]byte{byte(i)}, 1<<20), 0o644); err != nil {
			t.Fatal(err)
		}
		if i%9 == 5 {
			// Enough churn to fill the journal several times over: the
			// guest checkpoints, and its tail passes the last mark.
			for k := 0; k < 6000; k++ {
				p := filepath.Join(d, fmt.Sprintf("x%d", k%1500))
				if err := os.WriteFile(p, []byte{byte(k)}, 0o644); err != nil {
					t.Fatal(err)
				}
				if k%3 == 0 {
					_ = os.Remove(p)
				}
			}
		}
		if i%11 == 7 {
			// A freeze empties the log (s_start 0).
			run("fsfreeze", "-f", mnt)
			run("fsfreeze", "-u", mnt)
		}
		// Commit the transactions; checkpoint now and then (a full sync
		// writes the metadata home, and the tail moves).
		if i%4 == 0 {
			run("sync")
		} else {
			time.Sleep(1500 * time.Millisecond)
		}
		cut := filepath.Join(dir, fmt.Sprintf("cut%d", i))
		run("cp", "--sparse=always", dev, cut)

		whole := filepath.Join(dir, fmt.Sprintf("whole%d", i))
		ow, wn, wt := replay(cut, whole, nil, "")
		inc := filepath.Join(dir, fmt.Sprintf("inc%d", i))
		oi, in, it := replay(cut, inc, mark, base)
		wholeBlocks += uint64(wn)
		incBlocks += uint64(in)
		wholeTimes = append(wholeTimes, wt)
		incTimes = append(incTimes, it)
		if !same(whole, inc) {
			t.Fatalf("cut %d: the replay from the mark (from=%v, mark %+v) differs from the whole replay", i, oi.FromMark, markHead(mark))
		}
		if out, err := exec.Command("e2fsck", "-fn", inc).CombinedOutput(); err != nil {
			t.Fatalf("cut %d: e2fsck after the replay from the mark: %v\n%s", i, err, out)
		}
		if oi.FromMark {
			used++
			carried += len(oi.Eligible)
			if oi.Next != nil && oi.Next.Block < lastBlock {
				wrapped = true
			}
		} else if mark != nil && (int32(ow.TailSeq-mark.Seq) > 0 || ow.Next == nil) {
			behind++ // the guest checkpointed past the mark, or emptied its log
		}
		if oi.Next != nil {
			lastBlock = oi.Next.Block
		}
		t.Logf("cut %d: from mark %t, tail %d end %d, %d carried still in the log, next carries %d; replayed whole %d blocks in %v, from the mark %d blocks in %v", i, oi.FromMark, oi.TailSeq, oi.EndSeq, len(oi.Eligible), nextLen(oi.Next), wn, wt, in, it)
		_ = os.Remove(whole)
		_ = os.Remove(cut)
		if i%7 == 3 {
			// The commit of this cut never landed: the next cut is replayed
			// from the older mark, over the older image.
			_ = os.Remove(inc)
			continue
		}
		if base != "" {
			_ = os.Remove(base)
		}
		base, mark = inc, oi.Next
	}
	run("umount", mnt)
	mounted = false
	if used < cuts/2 || carried == 0 || !wrapped || behind == 0 {
		t.Fatalf("the run did not exercise the mark: %d of %d cuts replayed from one, %d carried blocks, wrapped %t, %d past the tail", used, cuts, carried, wrapped, behind)
	}
	t.Logf("%d of %d cuts from a mark, %d carried blocks laid back, %d cuts with the tail past the mark, the log wrapped", used, cuts, carried, behind)
	t.Logf("totals over %d cuts: whole replay %d log blocks, %v (median %v per cut); from the mark %d log blocks, %v (median %v per cut)",
		cuts, wholeBlocks, sum(wholeTimes), median(wholeTimes), incBlocks, sum(incTimes), median(incTimes))
}

func sum(d []time.Duration) time.Duration {
	var s time.Duration
	for _, x := range d {
		s += x
	}
	return s
}

func median(d []time.Duration) time.Duration {
	if len(d) == 0 {
		return 0
	}
	c := append([]time.Duration(nil), d...)
	sort.Slice(c, func(i, j int) bool { return c[i] < c[j] })
	if len(c)%2 == 1 {
		return c[len(c)/2]
	}
	return (c[len(c)/2-1] + c[len(c)/2]) / 2
}

func markHead(m *JournalMark) string {
	if m == nil {
		return "none"
	}
	return fmt.Sprintf("seq %d block %d carry %d", m.Seq, m.Block, len(m.Carry))
}

func nextLen(m *JournalMark) int {
	if m == nil {
		return -1
	}
	return len(m.Carry)
}

// A mark is the helper's: one for another journal, or one whose block no
// longer starts its transaction, replays the whole log and carries nothing.
func TestJournalReplayMarkOfAnotherLogIsIgnored(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" || os.Geteuid() != 0 {
		t.Skip("needs root and PT_VOLFS_TEST_HELPER")
	}
	run := func(name string, args ...string) {
		t.Helper()
		if out, err := exec.Command(name, args...).CombinedOutput(); err != nil {
			t.Fatalf("%s %v: %v\n%s", name, args, err, out)
		}
	}
	dir := t.TempDir()
	dev, mnt := filepath.Join(dir, "dev"), filepath.Join(dir, "mnt")
	if err := os.WriteFile(dev, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(dev, 128<<20); err != nil {
		t.Fatal(err)
	}
	run("mkfs.ext4", "-q", "-F", "-b", "4096", "-J", "size=4", dev)
	if err := os.Mkdir(mnt, 0o755); err != nil {
		t.Fatal(err)
	}
	run("mount", "-o", "loop", dev, mnt)
	defer exec.Command("umount", mnt).Run()
	for k := 0; k < 200; k++ {
		if err := os.WriteFile(filepath.Join(mnt, fmt.Sprintf("f%d", k)), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	run("sync", "-f", mnt)
	cut := filepath.Join(dir, "cut")
	run("cp", "--sparse=always", dev, cut)
	first := func(from *JournalMark) *ReplayOutcome {
		t.Helper()
		img := filepath.Join(dir, "img")
		run("cp", "--sparse=always", cut, img)
		f, err := os.OpenFile(img, os.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		fs, err := StartVolfs(context.Background(), VolfsOptions{Helper: helper, ReplayJournal: true, ReplayMarks: true, ReplayFrom: from}, fileIO{f})
		if err != nil {
			t.Fatal(err)
		}
		o := fs.ReplayOut
		_ = fs.Close()
		return o
	}
	o := first(nil)
	if o == nil || o.Next == nil {
		t.Fatalf("no mark from a whole replay: %+v", o)
	}
	carry := []JournalCarry{{Block: 1000, Seq: o.TailSeq}}
	for name, mk := range map[string]*JournalMark{
		"another journal": {UUID: [16]byte{1}, Seq: o.TailSeq, Block: 1, Carry: carry},
		"another block":   {UUID: o.Next.UUID, Seq: o.TailSeq, Block: 7, Carry: carry},
		"a later seq":     {UUID: o.Next.UUID, Seq: o.EndSeq + 5, Block: o.Next.Block, Carry: carry},
	} {
		got := first(mk)
		if got.FromMark || len(got.Eligible) != 0 {
			t.Errorf("%s: replayed from the mark (%+v)", name, got)
		}
	}
}
