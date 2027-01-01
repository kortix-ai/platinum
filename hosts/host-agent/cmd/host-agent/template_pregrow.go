package main

// A template is grown to a requested disk size once per host, not once per
// create.
//
// cloneRootfs grows every clone to its disk_gb (truncate + resize2fs) on the
// create path. Prod, 24 h to 2026-10-15, all 5 hosts: 1,117 grows, p50 45 ms
// but p99 2.4-4.9 s and max 8.3 s; ~200 s of create latency a day. It is the
// same few grows over and over: two (template, size) pairs are 85% of that
// time (367 creates to 40G, 463 to 30G), and only 38 creates a day are the
// first of their (template, size, host).
//
// So the first create that pays for a grow schedules a variant: a background
// reflink copy of the template, grown to that size with the same truncate +
// resize2fs, given the 64 MB journal if the template has none (journal zero
// blocks punched to holes, as in template_journal.go), checked with e2fsck -fn,
// and renamed into place. Later creates at that size clone the variant, whose
// size is already the target, so the grow and the journal are both skipped.
// A variant costs its template next to nothing: every block of the template
// is shared through the reflink, and the grow writes only the new groups'
// metadata (under 1 MiB for 1.4 GiB -> 40G). Not the new inode tables: resize2fs
// "zeroes" those with FALLOC_FL_ZERO_RANGE unless it finds
// /sys/fs/ext4/features/lazy_itable_init, which the guestfs jail (#1871) does
// not have, and on XFS that allocates them as unshared unwritten extents, 1/64
// of the added size. The variant punches them back to holes
// (punchImpliedHoles), which read as the same zeros.
//
// A variant can never outlive the template it was grown from: its name carries
// a hash of the template's identity (inode, size, mtime, manifest sidecars), a
// create only looks up the variant for the template's CURRENT identity, and a
// re-materialized, journal-swapped or evicted template simply has no variant
// until the next grow prepares one. A create pins the variant it uses with a
// hard link, so a sweep that deletes it mid-clone cannot fail the clone.
// Eviction removes a template's variants with it (removeTemplateVariants).
//
// The template-eviction sweeps decide "idle" from the template file's atime,
// which a reflink read of the template bumps. A create that clones a variant
// does not read the template, so it bumps the template's atime itself (mtime,
// part of the identity, is left alone): a hot template must never look idle.
//
// PT_TEMPLATE_PREGROW=0 turns it off; every create then grows its own clone
// exactly as before.

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// maxTemplateVariants bounds the sizes one template is kept pre-grown at. Prod's
// busiest template is created at one or two sizes; a template asked for at
// many sizes keeps growing per create beyond the first few.
const maxTemplateVariants = 3

var pregrowInflight sync.Map // "<template path>#<GiB>" -> struct{}

// Register before copying, under the cleanup lock: an old sweep must finish
// before a builder reuses the same temporary path.
var pregrowCleanupMu sync.Mutex
var pregrowActiveCopies = map[string]bool{}

func templatePregrowOn() bool { return os.Getenv("PT_TEMPLATE_PREGROW") != "0" }

// templateIdentity hashes what makes a template file THIS generation: the
// inode and size and mtime of the file, and the manifest sidecars the
// materializer trusts. A republish, a journal swap (#1588) or an eviction and
// re-materialize all change it.
func templateIdentity(tpl string) (string, error) {
	fi, err := os.Stat(tpl)
	if err != nil {
		return "", err
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return "", errors.New("no inode")
	}
	etag, _ := os.ReadFile(tpl + ".manifest-etag")
	sha, _ := os.ReadFile(tpl + ".manifest-sha256")
	h := sha256.New()
	fmt.Fprintf(h, "%d\x00%d\x00%d\x00%s\x00%s", st.Ino, fi.Size(), fi.ModTime().UnixNano(), etag, sha)
	return hex.EncodeToString(h.Sum(nil))[:16], nil
}

func variantPath(tpl string, diskGb int, id string) string {
	return fmt.Sprintf("%s.grown-%dG.%s", tpl, diskGb, id)
}

// variantForCurrent is the variant path for tpl's generation right now ("" if
// the template is gone).
func variantForCurrent(tpl string, diskGb int) string {
	id, err := templateIdentity(tpl)
	if err != nil {
		return ""
	}
	return variantPath(tpl, diskGb, id)
}

// pregrownSource returns the file a create at diskGb should clone, and a
// release func to call once the clone is done. That is the template itself
// unless a variant grown from the template's current generation exists.
func pregrownSource(tpl string, diskGb int) (string, func()) {
	none := func() {}
	if !templatePregrowOn() || diskGb <= 0 || !isPreparableTemplate(tpl) {
		return tpl, none
	}
	id, err := templateIdentity(tpl)
	if err != nil {
		return tpl, none
	}
	v := variantPath(tpl, diskGb, id)
	pin := fmt.Sprintf("%s.pin-%d-%d", v, os.Getpid(), time.Now().UnixNano())
	if err := os.Link(v, pin); err != nil {
		return tpl, none // no variant for this generation and size
	}
	// The template may have been republished between the identity and the
	// link; the pinned variant is then of a superseded generation.
	if id2, err := templateIdentity(tpl); err != nil || id2 != id {
		_ = os.Remove(pin)
		return tpl, none
	}
	touchTemplateAtime(tpl)
	return pin, func() { _ = os.Remove(pin) }
}

// touchTemplateAtime records a use of tpl the way a reflink read of it would,
// for the eviction sweeps. Only the atime: the mtime is part of the identity.
func touchTemplateAtime(tpl string) {
	_ = os.Chtimes(tpl, time.Now(), time.Time{}) // a zero mtime leaves it as it is
}

// schedulePregrow prepares, in the background, a variant of tpl at diskGb.
// One preparation per (template, size) at a time.
func schedulePregrow(tpl string, diskGb int) {
	if !templatePregrowOn() || diskGb <= 0 || casMat == nil || !isPreparableTemplate(tpl) {
		return
	}
	key := tpl + "#" + strconv.Itoa(diskGb)
	if _, busy := pregrowInflight.LoadOrStore(key, struct{}{}); busy {
		return
	}
	go func() {
		defer pregrowInflight.Delete(key)
		t := time.Now()
		// The create that schedules this usually scheduled the template's
		// journal just before (template_journal.go). A variant grown from the
		// file that swap is about to replace is stale on arrival, and the next
		// create would grow again (E12: one extra grow per template, size and
		// host), so let the swap land first.
		for deadline := time.Now().Add(2 * time.Minute); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
			if _, busy := templateJournalInflight.Load(tpl); !busy {
				break
			}
		}
		// A swap can still land mid-way through an attempt (one scheduled by
		// another create, say); a second attempt grows from the swapped file.
		var v string
		var err error
		for attempt := 0; attempt < 2 && v == "" && err == nil; attempt++ {
			v, err = prepareVariant(tpl, diskGb)
			if _, done := os.Stat(variantForCurrent(tpl, diskGb)); done == nil {
				break
			}
		}
		switch {
		case err != nil:
			log.Printf("[host-agent] template pregrow: %s at %dG not prepared, its creates keep growing their own: %v", tpl, diskGb, err)
		case v != "":
			log.Printf("[host-agent] template pregrow: %s grown to %dG once (%dms); creates at that size no longer grow theirs",
				tpl, diskGb, time.Since(t).Milliseconds())
		}
	}()
}

// prepareVariant builds the variant of tpl at diskGb and returns its path, or
// "" when there was nothing to do (already there, too many sizes, or the
// template changed underneath).
func prepareVariant(tpl string, diskGb int) (string, error) {
	id, err := templateIdentity(tpl)
	if err != nil {
		return "", err
	}
	sweepTemplateVariants(tpl, id)
	v := variantPath(tpl, diskGb, id)
	if _, err := os.Stat(v); err == nil {
		return "", nil
	}
	if n := len(currentVariants(tpl, id)); n >= maxTemplateVariants {
		return "", fmt.Errorf("already %d sizes pre-grown (cap %d)", n, maxTemplateVariants)
	}
	tmp := v + ".tmp"
	pregrowCleanupMu.Lock()
	pregrowActiveCopies[tmp] = true
	pregrowCleanupMu.Unlock()
	defer func() {
		pregrowCleanupMu.Lock()
		delete(pregrowActiveCopies, tmp)
		pregrowCleanupMu.Unlock()
	}()
	_ = os.Remove(tmp)
	defer os.Remove(tmp) // a no-op once renamed
	if err := templateJournalCopy(tpl, tmp); err != nil {
		return "", err
	}
	target := int64(diskGb) << 30
	if fi, err := os.Stat(tmp); err != nil || fi.Size() >= target {
		return "", fmt.Errorf("template is not smaller than %dG", diskGb)
	}
	if err := os.Truncate(tmp, target); err != nil {
		return "", err
	}
	// Zeroed inode tables, always: what the jail already gets (no /sys), now
	// regardless of where it runs, so the guest never zeroes them itself.
	// Their zeros are then punched back to holes below.
	resize := guestFS(tmp, "resize2fs", tmp)
	resize.Env = []string{"RESIZE2FS_FORCE_ITABLE_INIT=1"}
	if out, err := resize.combinedOutput(); err != nil {
		return "", fmt.Errorf("resize2fs: %v: %s", err, lastLine(string(out)))
	}
	// resize2fs "zeroes" the new groups' inode tables with FALLOC_FL_ZERO_RANGE:
	// on XFS that is allocated, unshared, unwritten extents, 1/64 of the added
	// size at the default inode ratio (609 MiB of a 1.4 GiB template grown to
	// 40G). A hole reads the same and costs nothing. The whole file, not just
	// the added tail: with flex_bg, resize2fs puts new groups' inode tables in
	// free space next to the existing ones, inside the template's old size.
	// Written blocks, shared or not, are left exactly as they are.
	if freed, err := punchImpliedHoles(tmp, 0); err != nil {
		log.Printf("[host-agent] template pregrow: %s keeps its new inode tables as allocated zeros: %v", tmp, err)
	} else if freed > 0 {
		log.Printf("[host-agent] template pregrow: %s returned %d MiB of zeroed inode tables to holes", tmp, freed>>20)
	}
	if ensureRootfsJournal("template-pregrow", tmp) {
		if sb, err := readExt4Superblock(tmp); err == nil {
			if err := digJournalHoles(tmp, sb.blockSize()); err != nil {
				log.Printf("[host-agent] template pregrow: %s keeps its journal as written zeros: %v", tmp, err)
			}
		}
	}
	if out, err := guestFS(tmp, "e2fsck", "-fn", tmp).readOnly().combinedOutput(); err != nil {
		return "", fmt.Errorf("e2fsck -fn on the grown copy: %v: %s", err, lastLine(string(out)))
	}
	if id2, err := templateIdentity(tpl); err != nil || id2 != id {
		return "", nil // republished meanwhile; this copy is of the old generation
	}
	if err := os.Rename(tmp, v); err != nil {
		return "", err
	}
	return v, nil
}

func variantFiles(tpl string) []string {
	m, _ := filepath.Glob(tpl + ".grown-*")
	return m
}

// currentVariants are the finished variants of tpl's current generation.
func currentVariants(tpl, id string) []string {
	var out []string
	for _, p := range variantFiles(tpl) {
		if strings.HasSuffix(p, "."+id) {
			out = append(out, p)
		}
	}
	return out
}

// sweepTemplateVariants removes what no create can use any more: variants of
// an older generation, and pins and temp copies left by a crash (an hour is
// far longer than any clone or preparation).
func sweepTemplateVariants(tpl, id string) {
	pregrowCleanupMu.Lock()
	defer pregrowCleanupMu.Unlock()
	for _, p := range variantFiles(tpl) {
		if pregrowActiveCopies[p] {
			continue
		}
		switch {
		case strings.Contains(p, ".pin-"):
			// A pin is a hard link: its mtime is the variant's, however old.
			// Its own age is the timestamp in its name.
			ns, err := strconv.ParseInt(p[strings.LastIndex(p, "-")+1:], 10, 64)
			if err == nil && time.Since(time.Unix(0, ns)) > time.Hour {
				_ = os.Remove(p)
			}
		case strings.HasSuffix(p, ".tmp"):
			if fi, err := os.Lstat(p); err == nil && time.Since(fi.ModTime()) > time.Hour {
				_ = os.Remove(p)
			}
		case !strings.HasSuffix(p, "."+id):
			_ = os.Remove(p)
		}
	}
}

// removeTemplateVariants goes with the template: every eviction that removes a
// template's rootfs calls it.
func removeTemplateVariants(tpl string) {
	pregrowCleanupMu.Lock()
	defer pregrowCleanupMu.Unlock()
	for _, p := range variantFiles(tpl) {
		if pregrowActiveCopies[p] {
			continue
		}
		_ = os.Remove(p)
	}
}
