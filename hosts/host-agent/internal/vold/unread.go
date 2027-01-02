//go:build linux

package vold

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// A generation's directory is the only copy of what its guest wrote since
// the last commit, and its state.json is what makes it a mount. A read of
// that file which fails says nothing of either: file or memory pressure as
// the daemon starts, or one bad read of the disk, and the next read works.
// It used to count as "no such mount": Recover removed the directory and
// told nobody, and the guest's disk failed under a row that said mounted.
//
// So only a file that is surely not there counts as not there. A read that
// fails is tried again for readAgainFor, while Recover still holds back
// every mount call (ErrRecovering): the mount is neither absent nor new
// meanwhile. What cannot be read even then is set aside (setAside): nothing
// of it is removed, the control plane hears it lost, an alert says where its
// writes are, and no Open makes that generation anew.

// readAgainFor is how long readAgain goes on, readAgainPause its first
// pause. A command that needs a recovering daemon waits longer than that
// for it (the host agent's volClientWait). (Variables for tests.)
var (
	readAgainFor   = 10 * time.Second
	readAgainPause = 50 * time.Millisecond
)

// readAgain runs read until it works, until what it reads is surely not
// there, or until the time is over.
func readAgain[T any](until time.Time, read func() (T, error)) (T, error) {
	for pause := readAgainPause; ; pause = min(2*pause, time.Second) {
		v, err := read()
		if err == nil || errors.Is(err, fs.ErrNotExist) || !time.Now().Before(until) {
			return v, err
		}
		if pause == readAgainPause {
			log.Printf("[vold] %v; reading it again for up to %s", err, time.Until(until).Round(time.Second))
		}
		time.Sleep(min(pause, time.Until(until)))
	}
}

func readFileAgain(p string) ([]byte, error) {
	return readAgain(time.Now().Add(readAgainFor), func() ([]byte, error) { return os.ReadFile(p) })
}

func readDirAgain(p string) ([]os.DirEntry, error) {
	return readAgain(time.Now().Add(readAgainFor), func() ([]os.DirEntry, error) { return os.ReadDir(p) })
}

func statAgain(p string) (os.FileInfo, error) {
	return readAgain(time.Now().Add(readAgainFor), func() (os.FileInfo, error) { return os.Stat(p) })
}

// errStateTorn is a state.json that is there and not whole.
var errStateTorn = errors.New("torn state")

// stateIn reads the state of the generation in dir. fs.ErrNotExist means
// that there is surely none; any other error says nothing of the mount.
func stateIn(dir string) (st mountState, err error) {
	p := filepath.Join(dir, "state.json")
	b, err := readFileAgain(p)
	if err != nil {
		return st, err
	}
	if err := json.Unmarshal(b, &st); err != nil {
		return st, fmt.Errorf("%w: %s: %v", errStateTorn, p, err)
	}
	return st, nil
}

// errStateUnread answers an Open whose generation's state cannot be looked
// at: nothing is made in its place, and the caller asks again.
var errStateUnread = &CodedError{Code: "unavailable", Msg: "the mount's state on its host cannot be read right now; retry shortly", Retryable: true}

// replayingMarker, in a generation's directory, marks one whose replay of a
// lost host's writes has not finished: what its overlay holds is no guest's,
// and the chain it came from still has all of it.
const replayingMarker = "replaying"

// holdsWrites reports whether the directory of a generation without a state
// holds anything a guest wrote. What cannot be looked at counts as written.
// The overlays alone decide: a guest's change of a file always writes, and
// an epoch with nothing but zeroed ranges holds none.
func holdsWrites(dir string) bool {
	if _, err := os.Lstat(filepath.Join(dir, replayingMarker)); err == nil {
		return false
	}
	ents, err := readDirAgain(dir)
	if err != nil {
		return !errors.Is(err, fs.ErrNotExist)
	}
	for _, e := range ents {
		if !strings.HasPrefix(e.Name(), "epoch-") || !strings.HasSuffix(e.Name(), ".ovl") {
			continue
		}
		fi, err := e.Info()
		if err != nil {
			return true
		}
		if st, ok := fi.Sys().(*syscall.Stat_t); !ok || st.Blocks > 0 {
			return true
		}
	}
	return false
}

// removeGeneration removes a generation's directory. It is renamed first, so
// a removal that a crash cuts short leaves what Recover goes on removing,
// never writes without a state.
func removeGeneration(dir string) error {
	gone := fmt.Sprintf("%s.retired.%d", dir, time.Now().UnixNano())
	if os.Rename(dir, gone) != nil {
		gone = dir
	}
	err := os.RemoveAll(gone)
	removeMountParentIfEmpty(filepath.Dir(dir))
	return err
}

// stateOrAside reads the state of the generation in dir, for a daemon that
// has no Mount of it. Without one (ok false) the directory is dealt with: it
// is removed when that loses nothing that is still there, and set aside else.
func (d *Daemon) stateOrAside(dir string) (_ mountState, ok bool) {
	st, err := stateIn(dir)
	missing := errors.Is(err, fs.ErrNotExist)
	switch {
	case err == nil:
		return st, true
	case missing && !holdsWrites(dir): // made and never used, or a replay cut short
		_ = removeGeneration(dir)
	case (missing || errors.Is(err, errStateTorn)) && d.firstSinceReset():
		// state.json is replaced by rename without an fsync, so a host
		// reset can leave it empty, torn or not there; a daemon crash cannot
		// (the page cache survives it). Such a mount is from before the
		// reset: its uncommitted data is gone, and the control plane must
		// hear so, or the row stays "mounted" for good. (A closed mount's
		// durable state is fsynced by makeDurable and is never torn.)
		log.Printf("[vold] %s: no readable state (%v); treating it as lost with the reset", dir, err)
		id, gen, ok := mountDirIdent(dir)
		_ = removeGeneration(dir)
		if ok {
			go d.reportLost(id, gen)
		}
	default:
		d.setAside(dir, err)
	}
	return st, false
}

// ---- set aside ----

// reportedMarker, in a directory that was set aside, says that the control
// plane has heard of it.
const reportedMarker = "reported"

// asideError is what the owner of a mount that was set aside reads on it.
const asideError = "its host could not read this mount's state after the volume service restarted: the volume goes on from its last saved version, and what was written after that is not in it (a copy stays on the host for 7 days)"

func asideRoot(d *Daemon) string { return filepath.Join(d.cfg.DataDir, "unreadable") }

// asideOf is where the generation in dir is set aside: <mount>.g<N>, a name
// of its own (a mount id has no dot), as no later Open gets the generation.
func (d *Daemon) asideOf(dir string) string {
	return filepath.Join(asideRoot(d), filepath.Base(filepath.Dir(dir))+"."+filepath.Base(dir))
}

// setAside takes a generation nobody can read (cause) out of mounts, whole,
// and keeps it there droppedKeepFor for an operator. Its device is no
// mount's from here on: the orphan reaper fails it (devreap.go), so the
// guest sees an error, not a disk that hangs. A directory that cannot be
// moved stays where it is, for the next Recover to try again.
func (d *Daemon) setAside(dir string, cause error) {
	kept, now := d.asideOf(dir), time.Now()
	err := os.Chtimes(dir, now, now) // sweepAside counts from here
	if err == nil {
		err = os.MkdirAll(asideRoot(d), 0o700)
	}
	if err == nil {
		err = os.Rename(dir, kept)
	}
	if err != nil {
		log.Printf("[vold] %s cannot be set aside: %v; left in place", dir, err)
		kept = dir
	}
	removeMountParentIfEmpty(filepath.Dir(dir))
	id, gen, ok := mountDirIdent(dir)
	d.alert("vold.mount_state_unreadable",
		fmt.Errorf("mount %s generation %d cannot be read (%w): it is not served any more, and what its guest wrote since its last commit is kept at %s", id, gen, cause, kept),
		map[string]string{"mountId": id, "generation": fmt.Sprint(gen), "kept": kept})
	if ok {
		go d.reportAside(id, gen, kept)
	}
	d.startDroppedSweep()
}

// reportAside tells the control plane, once, that a generation set aside is
// lost.
func (d *Daemon) reportAside(id string, gen int, kept string) {
	if _, running := d.asideReports.LoadOrStore(kept, true); running {
		return
	}
	defer d.asideReports.Delete(kept)
	told := filepath.Join(kept, reportedMarker)
	if _, err := os.Lstat(told); err == nil {
		return
	}
	if d.reportEnd(id, gen, MountReport{State: "lost", Generation: gen, Error: asideError}) {
		_ = writeFile(told, nil)
	}
}

// sweepAside removes what was set aside droppedKeepFor ago, and reports what
// the control plane has not heard of yet.
func (d *Daemon) sweepAside() {
	ents, _ := os.ReadDir(asideRoot(d)) // on an error the next pass looks again
	for _, e := range ents {
		dir := filepath.Join(asideRoot(d), e.Name())
		fi, err := e.Info()
		if err != nil {
			continue
		}
		if time.Since(fi.ModTime()) > droppedKeepFor {
			log.Printf("[vold] %s was set aside more than %s ago; removed", dir, droppedKeepFor)
			_ = os.RemoveAll(dir)
			continue
		}
		id, g, _ := strings.Cut(e.Name(), ".g")
		if gen, err := strconv.Atoi(g); err == nil {
			go d.reportAside(id, gen, dir)
		}
	}
}

// keptAside reports whether the writes of the generation in dir, which has
// no state there, are set aside: by an earlier Recover, or now. Nothing may
// be made in its place then. A look that fails counts as yes.
func (d *Daemon) keptAside(dir string) bool {
	if holdsWrites(dir) {
		d.setAside(dir, errors.New("state.json is not there"))
		return true
	}
	_, err := os.Lstat(d.asideOf(dir))
	return !errors.Is(err, fs.ErrNotExist)
}

// ---- host resets ----

// bootFile names, in DataDir, the boot in which a daemon of this host last
// finished Recover.
const bootFile = "recovered-boot"

// firstSinceReset reports whether no daemon finished Recover since the host
// was reset. Only then is the reset taken for what left a state.json empty or
// torn (stateOrAside): Recover leaves none of those it finds behind. Not
// known is no.
func (d *Daemon) firstSinceReset() bool {
	b, err := os.ReadFile(filepath.Join(d.cfg.DataDir, bootFile))
	return err == nil && len(b) > 0 && string(b) != d.bootID
}

// noteRecovered records that Recover has finished in this boot.
func (d *Daemon) noteRecovered() {
	p := filepath.Join(d.cfg.DataDir, bootFile)
	if b, err := os.ReadFile(p); err == nil && string(b) == d.bootID {
		return
	}
	if err := writeFileSynced(p, []byte(d.bootID)); err != nil {
		log.Printf("[vold] note the boot: %v", err)
		_ = os.Remove(p) // an older note would make a reset of what comes later
	}
}
