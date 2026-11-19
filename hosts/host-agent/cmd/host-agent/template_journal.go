package main

// A template's journal is written once, into the template, instead of into
// every clone of it.
//
// Templates are built journal-less (mkfs.ext4 -d), so ensureRootfsJournal
// gives each create's fresh clone a 64 MB journal, on the create path: the same
// 64 MB, every create. tune2fs "zeroes" it with FALLOC_FL_ZERO_RANGE, so on the
// data root's XFS each clone gets 64 MB of new unwritten extents plus an fsync
// (fiemap on the twin, 2026-10-15). Cheap on an idle disk, not on a busy one.
// Prod, 24 h to 2026-10-15, all 5 hosts: 3,031 journal adds, p50 16 ms but p99
// 2.0-3.2 s and max 9.8 s on disks busy with backups and snapshot uploads.
// That is 313 s of create latency a day, it is all of the "other=" in the
// cloneRootfs perf line (other= tracks it to the millisecond, max 9,795 vs
// 9,793 ms), and it dominated 19 of the 39 slowest clones. Every sandbox also
// holds the 64 MB allocated until its guest happens to use it.
//
// The journal is identical for every clone, so the template carries it: a
// reflink copy of the template gets it (the same tune2fs steps), the journal's
// zero blocks are punched back to holes, e2fsck checks the copy, and the copy replaces
// the template under the materializer's own lock (cas.SwapPrepared: never
// across a re-materialize, never over a newer generation). Every later clone
// inherits the journal through the reflink and ensureRootfsJournal finds
// nothing to do. The template's size, manifest sidecars and every block
// outside the journal are untouched, and the guest sees the filesystem it saw
// before: a clean ext4 with an empty 64 MB journal. A zeroed journal and a
// journal of holes read the same; neither has a log block jbd2 could replay.
//
// The create that paid for a journal triggers it, so templates already on a
// host when this ships are covered, and a template nobody creates from is
// never touched. Only CAS templates (under <dataRoot>/templates, published
// with a manifest sidecar): a restore stages its own image as the clone
// source, and snapshot templates, whose memory image holds the superblock,
// clone through cloneForkRootfs and never reach here.
//
// PT_TEMPLATE_JOURNAL_ONCE=0 turns it off; every create then writes its own
// journal exactly as before.

import (
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

var templateJournalInflight sync.Map // template rootfs path -> struct{}

// templateJournalCopy makes the private copy the journal is written into. A
// background reflink: O(1), and it yields the reflink gate to any create.
var templateJournalCopy = func(src, dst string) error {
	out, _, _, err := runReflink("template-journal "+src, true, "cp", "--reflink=always", src, dst)
	if err != nil {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func templateJournalOnce() bool { return os.Getenv("PT_TEMPLATE_JOURNAL_ONCE") != "0" }

// isPreparableTemplate: a CAS-materialized template rootfs, i.e. under
// <dataRoot>/templates and published with the manifest sidecar materializeFrom
// writes. A file without one was not published by the materializer, so it is
// not the materializer's lock that protects it.
func isPreparableTemplate(p string) bool {
	root := filepath.Join(dataRoot, "templates") + string(filepath.Separator)
	clean := filepath.Clean(p)
	if !strings.HasPrefix(clean, root) {
		return false
	}
	_, err := os.Stat(clean + ".manifest-etag")
	return err == nil
}

// scheduleTemplateJournal prepares src in the background, one preparation per
// template at a time. Creates meanwhile keep writing their own journal.
func scheduleTemplateJournal(src string) {
	if !templateJournalOnce() || casMat == nil || !isPreparableTemplate(src) {
		return
	}
	if _, busy := templateJournalInflight.LoadOrStore(src, struct{}{}); busy {
		return
	}
	go func() {
		defer templateJournalInflight.Delete(src)
		t := time.Now()
		swapped, err := casMat.SwapPrepared(src, func(dst string) error { return templateJournalCopy(src, dst) }, prepareTemplateJournal)
		switch {
		case err != nil:
			log.Printf("[host-agent] template journal: %s left as it was, its creates keep writing their own: %v", src, err)
		case swapped:
			log.Printf("[host-agent] template journal: %s now carries the %d MB journal (%dms); creates from it no longer write one",
				src, rootfsJournalMB, time.Since(t).Milliseconds())
		default:
			log.Printf("[host-agent] template journal: %s changed while it was being prepared; copy discarded, the next create retries", src)
		}
	}()
}

// prepareTemplateJournal gives a private copy of a template its journal, turns
// the journal's zero blocks back into holes, and refuses the copy unless a
// read-only e2fsck passes.
func prepareTemplateJournal(tmp string) error {
	if !ensureRootfsJournal("template", tmp) {
		return errors.New("no journal written: the image already has one, or is not a clean ext4")
	}
	sb, err := readExt4Superblock(tmp)
	if err != nil {
		return err
	}
	if jb, ok := sb.journalBytes(); !ok || jb < rootfsJournalMB<<20 || !sb.clean() {
		return fmt.Errorf("journal not in place after tune2fs (%d bytes, clean=%v)", jb, sb.clean())
	}
	if err := digJournalHoles(tmp, sb.blockSize()); err != nil {
		// Holes only save space; a journal of written zeros is just as correct.
		log.Printf("[host-agent] template journal: %s keeps its journal as written zeros: %v", tmp, err)
	}
	if out, err := guestFS(tmp, "e2fsck", "-fn", tmp).readOnly().combinedOutput(); err != nil {
		return fmt.Errorf("e2fsck -fn on the prepared copy: %v: %s", err, lastLine(string(out)))
	}
	return nil
}

// "(0-16383):1081344-1097727" or "(16383):1097727" in debugfs's EXTENTS list;
// "(ETB0):…" (an extent-tree block) has no logical range and does not match.
var journalExtentRe = regexp.MustCompile(`\((\d+)(?:-(\d+))?\):(\d+)(?:-(\d+))?`)

// digJournalHoles punches out every all-zero block of the journal inode's
// extents (punchZeroBlocks). Only the journal superblock (its first block)
// holds data; the rest is what tune2fs zeroed, and a hole reads as the same
// zeros.
func digJournalHoles(img string, blockSize int64) error {
	if blockSize <= 0 {
		return errors.New("unknown block size")
	}
	out, err := guestFS(img, "debugfs", "-R", "stat <8>", img).readOnly().combinedOutput()
	if err != nil {
		return fmt.Errorf("debugfs stat <8>: %v: %s", err, lastLine(string(out)))
	}
	i := strings.Index(string(out), "EXTENTS:")
	if i < 0 {
		i = strings.Index(string(out), "BLOCKS:") // a block-mapped journal (no extents feature)
	}
	if i < 0 {
		return errors.New("journal inode has no block list")
	}
	extents := journalExtentRe.FindAllStringSubmatch(string(out)[i:], -1)
	if len(extents) == 0 {
		return errors.New("journal inode extent list is empty")
	}
	for _, e := range extents {
		pStart, _ := strconv.ParseInt(e[3], 10, 64)
		pEnd := pStart
		if e[4] != "" {
			pEnd, _ = strconv.ParseInt(e[4], 10, 64)
		}
		off, length := pStart*blockSize, (pEnd-pStart+1)*blockSize
		if _, err := punchZeroBlocks(img, off, length, blockSize); err != nil {
			return fmt.Errorf("punch %d+%d: %w", off, length, err)
		}
	}
	return nil
}
