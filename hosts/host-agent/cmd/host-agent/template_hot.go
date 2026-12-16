package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// A TEMPLATE'S WAKE-UP LIST.
//
// CH patch 0008 records the guest pages an on-demand restore faulted on, in
// first-touch order, and the next snapshot of that VM writes them beside
// memory-ranges as memory-hot. Patch 0010 installs the first 16,384 of them
// before the restored guest runs, 0008 replays the rest ahead of the prefault
// sweep. A stopped sandbox's resume gets that list; a template restore never
// does. Its image was taken from a cold-booted builder that was never restored,
// so nothing recorded a list, and no clone of it is ever snapshotted, so nothing
// writes one later. Every browser create therefore faults its wake-up set (the
// restore's own steps, the CDP proxy's node, Chromium; all in guest RAM since
// #3963 keeps the page cache in the image) one 4 KiB page at a time through
// CH's single handler thread.
//
// So the first restore of each template image on a host records the list, and
// every later restore of that image replays it:
//
//   - Record. The restore creates an empty memory-hot.record in the clone's
//     snap dir. CH patch 0012 opens it at the restore and, when the prefault is
//     done (or the session ends), writes the session's faults into it in
//     memory-hot's format. A collector checks that the session reached
//     "prefault done" (a record from a session cut short is partial), that the
//     template is still the same image, and keeps the list in the template
//     dir as memory-hot.<identity>.
//   - Replay. A restore that finds memory-hot.<identity> for the image it
//     restores copies it into the clone's snap dir as memory-hot, where CH
//     looks for it (beside the memory-ranges path it was given, the snap/
//     symlink). 0008 and 0010, already on every host, do the rest. A copy, not
//     a symlink: the jail is handed to the clone's CH identity before every
//     launch, and a per-VM uid is granted only state.json and memory-ranges in
//     a restore source (chRestoreSources).
//
// Bounds. A list holds at most 65,536 pages (CH's HOT_MAX_PAGES; 512 KiB on
// disk), PT_TEMPLATE_HOT_MAX_PAGES lowers it. The record window is the restore
// to its "prefault done": after that every data page is resident and nothing
// faults, so a longer window records nothing more. Only from a warm image
// (templateHotWarmFrac). One recording at a time per image, at most
// templateHotMaxAttempts per image per host (counted on disk, so an agent
// restart does not reset it), and the collector gives up after
// PT_TEMPLATE_HOT_RECORD_WAIT_S. A host whose CH lacks 0012 never asks.
//
// Invalidation. The list is named by the image's identity (templateHotIdentity:
// meta.json, which a bake writes last with its builtAt, and the inode, size and
// mtime of memory-ranges and state.json). A re-bake (#3963) removes the template
// dir first (snapshotTemplate), and a list recorded from the old image that
// lands after it is named by the old identity, so no restore ever replays it.
//
// Deleting a clone while it records. Every teardown passes the kill gate
// (awaitUFFDPrefaultBeforeKill) before the jail is removed, and the gate first
// settles the recording (templateHotBeforeKill): a record CH has written is
// taken there and then, and one CH has not written is withdrawn and its attempt
// given back. The gate's next step pauses the vCPUs and waits for the prefault,
// so CH would otherwise write a list cut at the pause and log "prefault done",
// and that short list would pass for a whole one.
//
// Operations. PT_TEMPLATE_HOT=0 turns both halves off; like every PT_ knob it is
// read from the agent's environment, so it takes an agent restart. A CH roll
// that carries 0012 but records nothing spends each image's attempts: after
// rolling a good CH, `rm /var/platinum/data/snapshot-templates/*/memory-hot.*.attempts`
// on the host lets the next warm restore of each image record again.

const (
	// templateHotPrefix names a template's list: memory-hot.<identity>.
	templateHotPrefix = "memory-hot."
	// templateHotRecordFile is CH patch 0012's HOT_RECORD_FILENAME. The same
	// bytes are the marker chHasTemplateHotRecord looks for in the binary.
	templateHotRecordFile = "memory-hot.record"
	// templateHotReplayFile is CH patch 0008's HOT_FILENAME.
	templateHotReplayFile = "memory-hot"
	// templateHotMaxAttempts recordings per image per host. A recording
	// fails only when its clone dies before its prefault is done, or the host's
	// CH writes nothing; trying forever would ask every restore.
	templateHotMaxAttempts = 2
	// templateHotMagic is memory-hot's 8-byte magic (patch 0008 HOT_MAGIC).
	templateHotMagic = "PTHOT001"
	// templateHotMaxListPages is CH's own cap on memory-hot (patch 0008
	// HOT_MAX_PAGES), the same number as hotWarmMaxPages.
	templateHotMaxListPages = 65536
	// hotRecordMaxBytes is the longest valid list on disk.
	hotRecordMaxBytes = 16 + 8*templateHotMaxListPages
)

func templateHotEnabled() bool { return strings.TrimSpace(os.Getenv("PT_TEMPLATE_HOT")) != "0" }

// templateHotMaxPages is the most pages a template list keeps:
// PT_TEMPLATE_HOT_MAX_PAGES, default and ceiling CH's own cap.
// A recording longer than this keeps its first touches.
func templateHotMaxPages() int {
	n := templateHotMaxListPages
	if v, err := strconv.Atoi(strings.TrimSpace(os.Getenv("PT_TEMPLATE_HOT_MAX_PAGES"))); err == nil && v > 0 && v < n {
		n = v
	}
	return n
}

// templateHotRecordWait bounds how long a recording waits for its clone's CH to
// fill the record: PT_TEMPLATE_HOT_RECORD_WAIT_S, default 120 (a 12 GiB image's
// prefault takes up to ~15 s; a browser's ~1-3 s).
func templateHotRecordWait() time.Duration {
	if v, err := strconv.Atoi(strings.TrimSpace(os.Getenv("PT_TEMPLATE_HOT_RECORD_WAIT_S"))); err == nil && v > 0 && v <= 3600 {
		return time.Duration(v) * time.Second
	}
	return 120 * time.Second
}

// templateHotWarmFrac: an image less resident than this is not recorded from.
// A recording made while the image is cold is short and it is kept for good:
// the guest waits on the disk, the prefault sweep overtakes it, and few of its
// pages fault. uffd_restore_bench (infra/ch/bench): a 20,000-page wake set
// recorded 4,528 pages from a cold image against 18,276 warm, and the replay of
// the short list took 187 ms against 73 ms for the warm one (225 ms without).
// The bake warms the image (warmOneSnapshot) and so does a restore of a cold
// one (#3946), so a later restore records instead.
const templateHotWarmFrac = 0.8

// Seams for tests.
var (
	templateHotPoll           = 250 * time.Millisecond
	templateHotStartCollector = func(r *templateHotRecording) { go r.collect() }
	chHasTemplateHotRecord    = func() bool { return chBinaryHas(chBinary, templateHotRecordFile) }
	templateHotResidency      = templateImageResident
)

// isTemplateSnapDir: snapDir is a template capture (snapshot-templates/<name>),
// not a stopped sandbox's image (memclone.go), which has its own list.
func isTemplateSnapDir(snapDir string) bool {
	return filepath.Dir(filepath.Clean(snapDir)) == filepath.Join(dataRoot, "snapshot-templates")
}

// templateHotIdentity names one template image: a re-bake, a re-capture or a
// rewrite of either file gives another name.
func templateHotIdentity(snapDir string) (string, error) {
	meta, err := os.ReadFile(filepath.Join(snapDir, "meta.json"))
	if err != nil {
		return "", err
	}
	h := sha256.New()
	h.Write([]byte("pt-template-hot-v1\n"))
	h.Write(meta)
	for _, f := range []string{"memory-ranges", "state.json"} {
		fi, err := os.Stat(filepath.Join(snapDir, f))
		if err != nil {
			return "", err
		}
		st, ok := fi.Sys().(*syscall.Stat_t)
		if !ok {
			return "", fmt.Errorf("stat %s: no inode", f)
		}
		fmt.Fprintf(h, "\n%s %d %d %d", f, st.Ino, fi.Size(), fi.ModTime().UnixNano())
	}
	return hex.EncodeToString(h.Sum(nil))[:16], nil
}

func templateHotListPath(snapDir, id string) string {
	return filepath.Join(snapDir, templateHotPrefix+id)
}

func templateHotAttemptsPath(snapDir, id string) string {
	return filepath.Join(snapDir, templateHotPrefix+id+".attempts")
}

var errHotIncomplete = errors.New("memory-hot: shorter than its count")

// parseHotPages reads memory-hot's format ("PTHOT001", u64 LE count, count u64
// LE guest-physical page addresses). errHotIncomplete: the header is there and
// the addresses are not all written yet.
func parseHotPages(data []byte) ([]uint64, error) {
	if len(data) < 16 {
		return nil, errHotIncomplete
	}
	if string(data[:8]) != templateHotMagic {
		return nil, errors.New("memory-hot: bad magic")
	}
	count := binary.LittleEndian.Uint64(data[8:16])
	if count == 0 || count > templateHotMaxListPages {
		return nil, fmt.Errorf("memory-hot: %d pages (want 1..%d)", count, templateHotMaxListPages)
	}
	want := 16 + 8*count
	if uint64(len(data)) < want {
		return nil, errHotIncomplete
	}
	if uint64(len(data)) > want {
		return nil, errors.New("memory-hot: longer than its count")
	}
	pages := make([]uint64, count)
	for i := range pages {
		g := binary.LittleEndian.Uint64(data[16+8*i:])
		if g%4096 != 0 {
			return nil, fmt.Errorf("memory-hot: address %#x is not page aligned", g)
		}
		pages[i] = g
	}
	return pages, nil
}

func encodeHotPages(pages []uint64) []byte {
	b := make([]byte, 16+8*len(pages))
	copy(b, templateHotMagic)
	binary.LittleEndian.PutUint64(b[8:], uint64(len(pages)))
	for i, g := range pages {
		binary.LittleEndian.PutUint64(b[16+8*i:], g)
	}
	return b
}

// The jail and, with a shared CH user, the template dir (chownTreeForCH) belong
// to a CH identity while the agent reads and writes them as root. So nothing
// here follows a symlink at the file it opens, a write never lands on a file
// that is already there, and a read is bounded.

// readNoFollow reads the regular file at path, at most max bytes and never
// through a symlink.
func readNoFollow(path string, max int) ([]byte, error) {
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	return readBounded(os.NewFile(uintptr(fd), path), max)
}

func readBounded(f *os.File, max int) ([]byte, error) {
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !fi.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file (%s)", filepath.Base(f.Name()), fi.Mode().Type())
	}
	data, err := io.ReadAll(io.LimitReader(f, int64(max)+1))
	if err != nil {
		return nil, err
	}
	if len(data) > max {
		return nil, fmt.Errorf("%s is longer than %d bytes", filepath.Base(f.Name()), max)
	}
	return data, nil
}

// writeNewFile creates path, which must not exist (a symlink there fails the
// create), and writes data. A failed write leaves no file.
func writeNewFile(path string, data []byte) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return err
	}
	_, werr := f.Write(data)
	if cerr := f.Close(); werr == nil {
		werr = cerr
	}
	if werr != nil {
		_ = os.Remove(path)
	}
	return werr
}

// replaceFile writes data to path in place of whatever is there, a symlink
// included (os.Remove takes the link, not its target).
func replaceFile(path string, data []byte) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return writeNewFile(path, data)
}

// openJailSnap opens the clone's snap dir with no symlink followed below the
// jail. The jail's parent (dataRoot/vms) is root's, everything in it the CH's.
func openJailSnap(jailDir string) (int, error) {
	jail, err := unix.Open(jailDir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, &os.PathError{Op: "open", Path: jailDir, Err: err}
	}
	defer unix.Close(jail)
	fd, err := unix.Openat(jail, "snap", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, &os.PathError{Op: "openat", Path: filepath.Join(jailDir, "snap"), Err: err}
	}
	return fd, nil
}

// readHotRecord reads the clone's record: a regular file, at most one byte past
// the longest valid list, with no symlink followed below the jail.
func readHotRecord(jailDir string) ([]byte, error) {
	snap, err := openJailSnap(jailDir)
	if err != nil {
		return nil, err
	}
	defer unix.Close(snap)
	fd, err := unix.Openat(snap, templateHotRecordFile, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, &os.PathError{Op: "openat", Path: templateHotRecordFile, Err: err}
	}
	return readBounded(os.NewFile(uintptr(fd), templateHotRecordFile), hotRecordMaxBytes)
}

// removeHotRecord unlinks the clone's record, with no symlink followed below the jail.
func removeHotRecord(jailDir string) {
	snap, err := openJailSnap(jailDir)
	if err != nil {
		return
	}
	defer unix.Close(snap)
	_ = unix.Unlinkat(snap, templateHotRecordFile, 0)
}

// templateHotStep is what a template restore did about its wake-up list.
type templateHotStep struct {
	Mode  string // "replay", "record", or "" (neither; Why says why)
	Pages int    // replay: pages handed to CH
	Why   string
	// Refine: a replaying restore that also records its misses (template_hot_refine.go).
	Refine bool
}

func (s templateHotStep) String() string {
	switch s.Mode {
	case "replay":
		if s.Refine {
			return fmt.Sprintf("replay pages=%d refine", s.Pages)
		}
		return fmt.Sprintf("replay pages=%d", s.Pages)
	case "record":
		return "record"
	}
	return "none(" + s.Why + ")"
}

// templateHotInFlight holds the recordings running on this host: by list path
// (one per image) and by the recording clone's jail (for the kill gate).
var templateHotInFlight = struct {
	sync.Mutex
	m      map[string]bool
	byJail map[string]*templateHotRecording
}{m: map[string]bool{}, byJail: map[string]*templateHotRecording{}}

// templateHotPrepare runs before a restore's CH spawn, with the clone's snap dir
// built. It hands CH the image's list when there is one, or asks CH to record
// it. It never fails the restore: every error is a restore without a list.
func templateHotPrepare(sandboxID, snapDir, cloneSnapDir, jailDir string) templateHotStep {
	// A jail can be reused (a retry of the same sandbox): CH must never find a
	// list or a record request an earlier restore left there, whatever this
	// restore is from.
	for _, f := range []string{templateHotReplayFile, templateHotRecordFile} {
		_ = os.Remove(filepath.Join(cloneSnapDir, f))
	}
	if !isTemplateSnapDir(snapDir) {
		return templateHotStep{Why: "not a template"}
	}
	step := templateHotPrepareTemplate(sandboxID, snapDir, cloneSnapDir, jailDir)
	log.Printf("[perf] %s template-hot %s %s", sandboxID, filepath.Base(snapDir), step)
	return step
}

func templateHotPrepareTemplate(sandboxID, snapDir, cloneSnapDir, jailDir string) templateHotStep {
	if !templateHotEnabled() {
		return templateHotStep{Why: "off"}
	}
	id, err := templateHotIdentity(snapDir)
	if err != nil {
		return templateHotStep{Why: "no identity"}
	}
	listPath := templateHotListPath(snapDir, id)
	if data, err := readNoFollow(listPath, hotRecordMaxBytes); err == nil {
		pages, perr := parseHotPages(data)
		if perr == nil {
			if werr := writeNewFile(filepath.Join(cloneSnapDir, templateHotReplayFile), data); werr != nil {
				return templateHotStep{Why: "copy failed"}
			}
			return templateHotStep{Mode: "replay", Pages: len(pages)}
		}
		// Only this agent writes it, by rename: a bad one is a torn write from
		// a crash. Drop it and record again.
		log.Printf("[template-hot] %s: dropping unreadable list %s: %v", filepath.Base(snapDir), filepath.Base(listPath), perr)
		_ = os.Remove(listPath)
	} else if !errors.Is(err, os.ErrNotExist) {
		log.Printf("[template-hot] %s: dropping unreadable list %s: %v", filepath.Base(snapDir), filepath.Base(listPath), err)
		_ = os.Remove(listPath)
	}
	if !chHasTemplateHotRecord() {
		return templateHotStep{Why: "ch cannot record"}
	}
	// The cheap refusals first: an image already recording, or one whose
	// attempts are spent, never pays the residency sample below.
	if why := templateHotRecordRefusal(snapDir, id, listPath); why != "" {
		return templateHotStep{Why: why}
	}
	// A cold image is skipped, not failed: no slot, no attempt.
	if r := templateHotResidency(snapDir); r >= 0 && r < templateHotWarmFrac {
		return templateHotStep{Why: "image cold"}
	}
	templateHotInFlight.Lock()
	defer templateHotInFlight.Unlock()
	if why := templateHotRecordRefusalLocked(snapDir, id, listPath); why != "" {
		return templateHotStep{Why: why} // another restore got there during the sample
	}
	attempts, _ := readAttempts(templateHotAttemptsPath(snapDir, id))
	if err := replaceFile(templateHotAttemptsPath(snapDir, id), []byte(strconv.Itoa(attempts+1))); err != nil {
		return templateHotStep{Why: "attempts not writable"}
	}
	if err := writeNewFile(filepath.Join(cloneSnapDir, templateHotRecordFile), nil); err != nil {
		return templateHotStep{Why: "record not writable"}
	}
	r := &templateHotRecording{
		sandboxID: sandboxID, snapDir: snapDir, id: id, jailDir: jailDir,
		deadline: time.Now().Add(templateHotRecordWait()),
	}
	templateHotInFlight.m[listPath] = true
	templateHotInFlight.byJail[jailDir] = r
	templateHotStartCollector(r)
	return templateHotStep{Mode: "record"}
}

func templateHotRecordRefusal(snapDir, id, listPath string) string {
	templateHotInFlight.Lock()
	defer templateHotInFlight.Unlock()
	return templateHotRecordRefusalLocked(snapDir, id, listPath)
}

func templateHotRecordRefusalLocked(snapDir, id, listPath string) string {
	if templateHotInFlight.m[listPath] {
		return "recording"
	}
	if n, _ := readAttempts(templateHotAttemptsPath(snapDir, id)); n >= templateHotMaxAttempts {
		return "attempts spent"
	}
	return ""
}

// readAttempts is the image's attempt count. ok is false for a file that is not
// a count, which reads as spent: never ask again for that image.
func readAttempts(path string) (n int, ok bool) {
	b, err := readNoFollow(path, 32)
	if errors.Is(err, os.ErrNotExist) {
		return 0, true
	}
	if err != nil {
		return templateHotMaxAttempts, false
	}
	n, err = strconv.Atoi(strings.TrimSpace(string(b)))
	if err != nil || n < 0 {
		return templateHotMaxAttempts, false
	}
	return n, true
}

// refundTemplateHotAttempt gives back an attempt a recording did not use.
func refundTemplateHotAttempt(snapDir, id string) {
	templateHotInFlight.Lock()
	defer templateHotInFlight.Unlock()
	p := templateHotAttemptsPath(snapDir, id)
	if n, ok := readAttempts(p); ok && n > 0 {
		_ = replaceFile(p, []byte(strconv.Itoa(n-1)))
	}
}

// templateHotRecording is one clone's recording of its template's list. The
// collector and the kill gate both end it; settle lets only the first one act.
type templateHotRecording struct {
	sandboxID, snapDir, id string
	jailDir                string
	deadline               time.Time
	// refine: a replaying restore's misses, appended to the list
	// (template_hot_refine.go), not a first list.
	refine bool

	mu      sync.Mutex
	settled bool
}

// settle runs end once for this recording, under its lock, and releases the
// image and the jail. It returns false when the recording was already settled.
func (r *templateHotRecording) settle(end func()) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.settled {
		return false
	}
	r.settled = true
	end()
	templateHotInFlight.Lock()
	delete(templateHotInFlight.m, templateHotListPath(r.snapDir, r.id))
	if templateHotInFlight.byJail[r.jailDir] == r {
		delete(templateHotInFlight.byJail, r.jailDir)
	}
	templateHotInFlight.Unlock()
	return true
}

func (r *templateHotRecording) isSettled() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.settled
}

// collect waits for the clone's CH to fill the record and keeps it as the
// image's list. It gives up when the record goes (a clone that died on its own
// and was torn down), when the record is malformed or not a plain file, or at
// the deadline; the attempt stays counted. A clone the agent deletes is settled
// by the kill gate first (templateHotBeforeKill).
func (r *templateHotRecording) collect() {
	for !r.isSettled() {
		pages, why, done := r.poll()
		if done {
			r.settle(func() { r.finish(pages, why) })
			return
		}
		if time.Now().After(r.deadline) {
			r.settle(func() {
				log.Printf("[template-hot] %s: no list from %s: nothing recorded within %s", filepath.Base(r.snapDir), r.sandboxID, templateHotRecordWait())
			})
			return
		}
		time.Sleep(templateHotPoll)
	}
}

// finish keeps a complete list, or logs why there is none. Called settled.
func (r *templateHotRecording) finish(pages []uint64, why string) {
	tpl := filepath.Base(r.snapDir)
	if r.refine {
		if why != "" {
			// The clone, not the image, ended it (its jail went before the record was complete): given back.
			if why == templateHotJailGone {
				refundTemplateHotRefine(r.snapDir, r.id)
			}
			log.Printf("[template-hot] %s: no refinement from %s: %s", tpl, r.sandboxID, why)
			return
		}
		added, total, err := r.keepRefined(pages)
		if err != nil {
			log.Printf("[template-hot] %s: refinement from %s not kept: %v", tpl, r.sandboxID, err)
			return
		}
		log.Printf("[template-hot] %s: refined by %s: %d missed pages of %d added, %d in the list", tpl, r.sandboxID, added, len(pages), total)
		return
	}
	if why != "" {
		log.Printf("[template-hot] %s: no list from %s: %s", tpl, r.sandboxID, why)
		return
	}
	if err := r.keep(pages); err != nil {
		log.Printf("[template-hot] %s: list from %s not kept: %v", tpl, r.sandboxID, err)
		return
	}
	log.Printf("[template-hot] %s: kept %d wake-up pages recorded by %s as %s; later restores replay them",
		tpl, len(pages), r.sandboxID, filepath.Base(templateHotListPath(r.snapDir, r.id)))
}

// templateHotBeforeKill settles the template recording in jailDir, if one is
// running, before the kill gate pauses its guest. CH writes the record just
// before its "prefault done" line: with the line there the record is complete
// and is taken now, before the teardown removes the jail. Without it, the gate
// would pause the vCPUs and CH would then finish the prefault and write a list
// cut at the pause: the request is withdrawn first and the attempt given back,
// since the clone, not the image, ended the recording.
func templateHotBeforeKill(jailDir string) {
	templateHotInFlight.Lock()
	r := templateHotInFlight.byJail[jailDir]
	templateHotInFlight.Unlock()
	if r == nil {
		return
	}
	if chLogHasPrefaultDone(jailDir) {
		r.settle(func() {
			pages, why, done := r.poll()
			if !done {
				why = "the session reached its prefault but left no complete record"
			}
			r.finish(pages, why)
		})
		return
	}
	r.settle(func() {
		removeHotRecord(jailDir)
		if r.refine {
			refundTemplateHotRefine(r.snapDir, r.id)
		} else {
			refundTemplateHotAttempt(r.snapDir, r.id)
		}
		log.Printf("[template-hot] %s: %s torn down before its prefault was done; its recording is withdrawn and the attempt given back",
			filepath.Base(r.snapDir), r.sandboxID)
	})
}

// templateHotJailGone: why a recording ended because its clone's jail (and record) went.
const templateHotJailGone = "the clone's jail is gone"

// poll looks at the record once. done with why=="" and pages: a complete list
// from a session that reached its prefault. done with why: give up.
func (r *templateHotRecording) poll() (pages []uint64, why string, done bool) {
	data, err := readHotRecord(r.jailDir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, templateHotJailGone, true
	}
	if err != nil {
		return nil, err.Error(), true
	}
	if len(data) == 0 {
		return nil, "", false
	}
	pages, err = parseHotPages(data)
	if errors.Is(err, errHotIncomplete) {
		return nil, "", false
	}
	// A refining session that missed nothing writes a record of no pages
	// (template_hot_refine.go): complete once the prefault is done.
	if r.refine && errors.Is(parseHotRecordEmpty(data), errHotEmpty) {
		if !chLogHasPrefaultDone(r.jailDir) {
			return nil, "", false
		}
		return nil, "", true
	}
	if err != nil {
		return nil, err.Error(), true
	}
	// CH 0012 also fills the record when a session ends before its prefault
	// (the VM stopped or died): that list is cut short. It writes the record
	// just before the "prefault done" line, so a complete session shows the
	// line a moment later; until then keep looking.
	if !chLogHasPrefaultDone(r.jailDir) {
		return nil, "", false
	}
	return pages, "", true
}

// keep stores pages as the list of the image they were recorded from, unless
// the template dir holds another image by now.
func (r *templateHotRecording) keep(pages []uint64) error {
	now, err := templateHotIdentity(r.snapDir)
	if err != nil {
		return fmt.Errorf("template gone: %w", err)
	}
	if now != r.id {
		return fmt.Errorf("template re-baked while recording (%s, now %s)", r.id, now)
	}
	if max := templateHotMaxPages(); len(pages) > max {
		pages = pages[:max]
	}
	listPath := templateHotListPath(r.snapDir, r.id)
	tmp := listPath + ".tmp"
	if err := replaceFile(tmp, encodeHotPages(pages)); err != nil {
		return err
	}
	if err := os.Rename(tmp, listPath); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	// A re-bake between the check above and the rename puts this list in the
	// new image's dir under the old name: take it out again.
	if after, err := templateHotIdentity(r.snapDir); err != nil || after != r.id {
		_ = os.Remove(listPath)
		return fmt.Errorf("template re-baked while its list was written (%s)", r.id)
	}
	removeHotRecord(r.jailDir)
	removeStaleTemplateHot(r.snapDir, r.id)
	return nil
}

// removeStaleTemplateHot removes the lists, attempt counts and temp files of
// images older than the one in snapDir: those of another identity written
// before its meta.json (a bake writes meta.json last). One of another identity
// written after it belongs to a newer image, a re-bake racing this call, and
// is left alone, as is everything of id.
func removeStaleTemplateHot(snapDir, id string) {
	meta, err := os.Stat(filepath.Join(snapDir, "meta.json"))
	if err != nil {
		return
	}
	matches, _ := filepath.Glob(filepath.Join(snapDir, templateHotPrefix+"*"))
	for _, m := range matches {
		if strings.HasPrefix(strings.TrimPrefix(filepath.Base(m), templateHotPrefix), id) {
			continue
		}
		if fi, err := os.Lstat(m); err == nil && fi.ModTime().Before(meta.ModTime()) {
			_ = os.Remove(m)
		}
	}
}

// chBinaryHas reports whether the binary at path contains marker. The answer is
// kept per (inode, size, mtime), so a binary swapped under a running agent
// (deploy-hosts ch_only) is read again.
func chBinaryHas(path, marker string) bool {
	fi, err := os.Stat(path)
	if err != nil {
		return false
	}
	var ino uint64
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		ino = st.Ino
	}
	key := fmt.Sprintf("%s\x00%s\x00%d\x00%d\x00%d", path, marker, ino, fi.Size(), fi.ModTime().UnixNano())
	chBinaryMarkers.Lock()
	defer chBinaryMarkers.Unlock()
	if v, ok := chBinaryMarkers.m[key]; ok {
		return v
	}
	data, err := os.ReadFile(path)
	has := err == nil && bytes.Contains(data, []byte(marker))
	if err == nil {
		if len(chBinaryMarkers.m) > 64 {
			chBinaryMarkers.m = map[string]bool{}
		}
		chBinaryMarkers.m[key] = has
		log.Printf("[host-agent] CH capability probe: %q=%v (%s)", marker, has, path)
	}
	return has
}

var chBinaryMarkers = struct {
	sync.Mutex
	m map[string]bool
}{m: map[string]bool{}}
