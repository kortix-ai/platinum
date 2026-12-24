package main

import (
	"bytes"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func withCHPrefaultThreads(t *testing.T, has bool) {
	t.Helper()
	prev := chHasPrefaultThreads
	chHasPrefaultThreads = func() bool { return has }
	t.Cleanup(func() { chHasPrefaultThreads = prev })
}

// newPrefaultJail is a jail with the dir a restore hands CH: "snap" for a
// restore_clone, "stop-snap" for a stop-snapshot resume.
func newPrefaultJail(t *testing.T, name string) (jail, snap string) {
	t.Helper()
	jail = t.TempDir()
	snap = filepath.Join(jail, name)
	if err := os.Mkdir(snap, 0o755); err != nil {
		t.Fatal(err)
	}
	return jail, snap
}

// captureLog collects what the agent logs while f runs.
func captureLog(t *testing.T, f func()) string {
	t.Helper()
	var buf bytes.Buffer
	prev, flags := log.Writer(), log.Flags()
	log.SetOutput(&buf)
	log.SetFlags(0)
	defer func() { log.SetOutput(prev); log.SetFlags(flags) }()
	f()
	return buf.String()
}

func TestPrefaultThreadsWantedReadsTheHostSetting(t *testing.T) {
	for v, want := range map[string]int{
		"": 0, "0": 0, "1": 0, "-3": 0, "four": 0, "4 threads": 0,
		"2": 2, "4": 4, " 3\n": 3, "8": 8, "64": prefaultThreadsMax,
	} {
		t.Setenv("PT_CH_PREFAULT_THREADS", v)
		if got := prefaultThreadsWanted(); got != want {
			t.Errorf("PT_CH_PREFAULT_THREADS=%q: %d threads, want %d", v, got, want)
		}
	}
	os.Unsetenv("PT_CH_PREFAULT_THREADS")
	if got := prefaultThreadsWanted(); got != 0 {
		t.Errorf("unset: %d threads, want 0 (off)", got)
	}
}

// Asked, on a CH that reads it, the restore's dir gets the file CH looks for
// beside its memory-ranges, holding the thread count, and the agent says so.
func TestPrefaultThreadsMarkerWhenAskedAndCHReadsIt(t *testing.T) {
	withCHPrefaultThreads(t, true)
	t.Setenv("PT_CH_PREFAULT_THREADS", "4")
	for _, dir := range []string{"snap", "stop-snap"} {
		jail, snap := newPrefaultJail(t, dir)
		out := captureLog(t, func() { prefaultThreadsPrepare("sbx_on", jail, dir, false) })
		b, err := os.ReadFile(filepath.Join(snap, uffdPrefaultThreadsFile))
		if err != nil {
			t.Fatalf("%s: no marker for a host that asks: %v", dir, err)
		}
		if string(b) != "4\n" {
			t.Fatalf("%s: the marker holds %q, want the thread count", dir, b)
		}
		if fi, _ := os.Lstat(filepath.Join(snap, uffdPrefaultThreadsFile)); !fi.Mode().IsRegular() || fi.Mode().Perm() != 0o644 {
			t.Fatalf("%s: the marker must be a regular file CH's user can read: %v", dir, fi.Mode())
		}
		if !strings.Contains(out, "[perf] sbx_on prefault-threads 4") {
			t.Fatalf("%s: logged %q", dir, out)
		}
	}
}

// Off, a CH without 0014, or the restore that records its template's wake-up
// list: no marker, and one an earlier session left is removed.
func TestPrefaultThreadsNoMarkerOtherwise(t *testing.T) {
	for _, c := range []struct {
		name, env, log string
		has, recording bool
	}{
		{"off", "", "", true, false},
		{"one thread", "1", "", true, false},
		{"ch cannot", "4", "prefault-threads off(ch cannot)", false, false},
		{"recording the list", "4", "prefault-threads off(recording the wake-up list)", true, true},
	} {
		withCHPrefaultThreads(t, c.has)
		t.Setenv("PT_CH_PREFAULT_THREADS", c.env)
		jail, snap := newPrefaultJail(t, "snap")
		if err := os.WriteFile(filepath.Join(snap, uffdPrefaultThreadsFile), []byte("8\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		out := captureLog(t, func() { prefaultThreadsPrepare("sbx_off", jail, "snap", c.recording) })
		if _, err := os.Lstat(filepath.Join(snap, uffdPrefaultThreadsFile)); err == nil {
			t.Fatalf("%s: a marker is left in the snap dir", c.name)
		}
		if (c.log == "") != (out == "") || !strings.Contains(out, c.log) {
			t.Fatalf("%s: logged %q, want %q", c.name, out, c.log)
		}
	}
}

// With the setting off the restore is the one it was: the dir CH reads is left
// exactly as it was and nothing is logged.
func TestPrefaultThreadsOffChangesNothing(t *testing.T) {
	withCHPrefaultThreads(t, true)
	t.Setenv("PT_CH_PREFAULT_THREADS", "")
	jail, snap := newPrefaultJail(t, "stop-snap")
	for _, f := range []string{"config.json", "state.json", "memory-ranges", "memory-hot"} {
		if err := os.WriteFile(filepath.Join(snap, f), []byte(f), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	list := func() string {
		ents, err := os.ReadDir(snap)
		if err != nil {
			t.Fatal(err)
		}
		var b strings.Builder
		for _, e := range ents {
			fi, _ := e.Info()
			b.WriteString(e.Name() + " " + fi.Mode().String() + " " + strconv.FormatInt(fi.Size(), 10) + "\n")
		}
		return b.String()
	}
	before := list()
	out := captureLog(t, func() { prefaultThreadsPrepare("sbx_off", jail, "stop-snap", false) })
	if after := list(); after != before {
		t.Fatalf("off changed the snap dir:\n%s->\n%s", before, after)
	}
	if out != "" {
		t.Fatalf("off logged %q", out)
	}
}

// Nothing is followed through a symlink below the jail: a snap dir that is a
// link gets no marker, and a planted marker link is replaced, not followed.
func TestPrefaultThreadsFollowsNoSymlink(t *testing.T) {
	withCHPrefaultThreads(t, true)
	t.Setenv("PT_CH_PREFAULT_THREADS", "4")
	jail := t.TempDir()
	elsewhere := t.TempDir()
	if err := os.Symlink(elsewhere, filepath.Join(jail, "snap")); err != nil {
		t.Fatal(err)
	}
	out := captureLog(t, func() { prefaultThreadsPrepare("sbx_link", jail, "snap", false) })
	if _, err := os.Lstat(filepath.Join(elsewhere, uffdPrefaultThreadsFile)); err == nil {
		t.Fatal("the marker was written through a symlinked snap dir")
	}
	if !strings.Contains(out, "prefault-threads off(snap dir:") {
		t.Fatalf("logged %q", out)
	}
	jail2, snap2 := newPrefaultJail(t, "snap")
	if err := os.Symlink(filepath.Join(elsewhere, "target"), filepath.Join(snap2, uffdPrefaultThreadsFile)); err != nil {
		t.Fatal(err)
	}
	prefaultThreadsPrepare("sbx_link2", jail2, "snap", false)
	if _, err := os.Lstat(filepath.Join(elsewhere, "target")); err == nil {
		t.Fatal("a marker symlink was followed")
	}
	if fi, err := os.Lstat(filepath.Join(snap2, uffdPrefaultThreadsFile)); err != nil || !fi.Mode().IsRegular() {
		t.Fatalf("a planted symlink is replaced by the marker itself: %v", err)
	}
}

// The marker's name and the thread cap are the ones CH patch 0014 reads, and
// the CH capability probe looks for the name's bytes.
func TestPrefaultThreadsMarkerIsCHs(t *testing.T) {
	patch, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "infra", "ch", "patches", "0014-vmm-prefault-on-several-threads.patch"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(patch), `+const PREFAULT_THREADS_FILENAME: &str = "`+uffdPrefaultThreadsFile+`";`) {
		t.Fatalf("CH patch 0014 must read %q beside memory-ranges", uffdPrefaultThreadsFile)
	}
	if !strings.Contains(string(patch), "+const PREFAULT_THREADS_MAX: usize = "+strconv.Itoa(prefaultThreadsMax)+";") {
		t.Fatalf("CH patch 0014 must cap the threads at %d, as the agent does", prefaultThreadsMax)
	}
}

// Both restore paths write the marker before CH starts: a clone after the
// wake-up list's hooks (knowing whether it records), a stop-snapshot resume
// before either launch.
func TestPrefaultThreadsWiring(t *testing.T) {
	body := funcBody(t, readSource(t, "snapshot.go"), "func restoreCloneFrom(")
	refine := strings.Index(body, "hot = templateHotRefine(sandboxID, snapDir, cloneSnapDir, jailDir, hot, img.hotRefine)")
	mark := strings.Index(body, `prefaultThreadsPrepare(sandboxID, jailDir, "snap", hot.Mode == "record" || hot.Refine)`)
	spawn := strings.Index(body, "startCH(sandboxID, cpu, ramMb, args,")
	release := strings.Index(body, "pre.release(args)")
	if refine < 0 || mark < 0 || spawn < 0 || release < 0 || !(refine < mark && mark < release && mark < spawn) {
		t.Fatalf("restoreCloneFrom must write the marker after the wake-up list's hooks and before CH starts (refine %d, marker %d, release %d, CH start %d)", refine, mark, release, spawn)
	}
	body = funcBody(t, readSource(t, "pause.go"), "func loadAndResumeLocked(")
	mark = strings.Index(body, `prefaultThreadsPrepare(sandboxID, jailDir, "stop-snap", false)`)
	release = strings.Index(body, "cmd, err = pre.release(args)")
	spawn = strings.Index(body, "cmd, err = startCH(sandboxID, meta.Cpu, meta.RamMb, args, chLog)")
	if mark < 0 || release < 0 || spawn < 0 || !(mark < release && mark < spawn) {
		t.Fatalf("loadAndResumeLocked must write the marker before CH starts (marker %d, release %d, CH start %d)", mark, release, spawn)
	}
	if !strings.Contains(body, `snapDir := filepath.Join(jailDir, "stop-snap")`) {
		t.Fatal("loadAndResumeLocked's CH restores from jailDir/stop-snap, where the marker goes")
	}
}
