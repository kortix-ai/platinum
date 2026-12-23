package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// hotRig drives hot_pause.go without a hypervisor: ch-remote, the timer, the
// stop, the report and memory pressure are recorded fakes; the jail, the marker
// and the disk-only stop-meta are real files.
type hotRig struct {
	t        *testing.T
	mu       sync.Mutex
	ch       []string // "pause sbx", "resume sbx"
	stops    []string // token of each stop the spill ran
	reports  []hotReport
	timers   map[string]func()
	pressure float64
	stopErr  error
}

type hotReport struct {
	sandbox, token string
	saved, known   bool
}

func newHotRig(t *testing.T) *hotRig {
	t.Helper()
	r := &hotRig{t: t, timers: map[string]func(){}}
	prevRoot := dataRoot
	dataRoot = t.TempDir()
	prev := struct {
		ch       func(string, time.Duration, ...string) ([]byte, error)
		after    func(time.Duration, func()) *time.Timer
		stop     func(string, string, bool) error
		diskOnly func(string, *vmEntry, string, string) error
		report   func(string, string, bool, bool, string)
		pressure func() (float64, bool)
		gap      time.Duration
		clock    func(string)
	}{hotCHRemote, hotAfterFunc, hotStop, hotStopDiskOnly, hotReportEnded, hotMemPressure, hotPressureGap, hotSyncClock}
	hotSyncClock = func(string) {}
	prevAwait, prevPending := hotAwaitPriorStop, hotPrefaultPending
	hotAwaitPriorStop = func(id string) {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.ch = append(r.ch, "await "+id)
	}
	hotPrefaultPending = func(*vmEntry) bool { return false }
	t.Cleanup(func() { hotAwaitPriorStop, hotPrefaultPending = prevAwait, prevPending })
	hotCHRemote = func(apiSock string, _ time.Duration, args ...string) ([]byte, error) {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.ch = append(r.ch, args[0]+" "+filepath.Base(filepath.Dir(apiSock)))
		return nil, nil
	}
	hotAfterFunc = func(d time.Duration, f func()) *time.Timer {
		// The armed func, fired by the test; a real timer that never fires.
		r.mu.Lock()
		defer r.mu.Unlock()
		for id, e := range hotEntries {
			if e.timer == nil {
				r.timers[id] = f
			}
		}
		return time.NewTimer(time.Hour)
	}
	hotStop = func(sandboxID, token string, keepFork bool) error {
		r.mu.Lock()
		r.stops = append(r.stops, token)
		err := r.stopErr
		r.mu.Unlock()
		if err != nil {
			return err
		}
		// Today's stop: the VM goes, a memory image's stop-meta stays.
		snap := filepath.Join(jailDirFor(sandboxID), "stop-snap")
		if err := os.MkdirAll(snap, 0o755); err != nil {
			t.Fatal(err)
		}
		b, _ := json.Marshal(stopSnapMeta{Cpu: 2, RamMb: 1024})
		if err := os.WriteFile(filepath.Join(snap, "stop-meta.json"), b, 0o644); err != nil {
			t.Fatal(err)
		}
		vmsMu.Lock()
		delete(vms, sandboxID)
		vmsMu.Unlock()
		return nil
	}
	hotStopDiskOnly = func(sandboxID string, v *vmEntry, why, token string) error {
		r.mu.Lock()
		r.stops = append(r.stops, "disk-only "+token)
		r.mu.Unlock()
		vmsMu.Lock()
		delete(vms, sandboxID)
		vmsMu.Unlock()
		return writeDiskOnlyStopMeta(sandboxID, v, filepath.Join(v.jailDir, "stop-snap"), 2, 1024, token)
	}
	hotReportEnded = func(sandboxID, token string, saved, known bool, _ string) {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.reports = append(r.reports, hotReport{sandboxID, token, saved, known})
	}
	hotMemPressure = func() (float64, bool) {
		r.mu.Lock()
		defer r.mu.Unlock()
		return r.pressure, true
	}
	hotPressureGap = time.Hour // the loop never ticks; hotRelievePressure is called directly
	t.Cleanup(func() {
		hotCHRemote, hotAfterFunc, hotStop, hotStopDiskOnly, hotReportEnded, hotMemPressure, hotPressureGap, hotSyncClock =
			prev.ch, prev.after, prev.stop, prev.diskOnly, prev.report, prev.pressure, prev.gap, prev.clock
		hotMu.Lock()
		for id, e := range hotEntries {
			if e.timer != nil {
				e.timer.Stop()
			}
			delete(hotEntries, id)
		}
		hotMu.Unlock()
		vmsMu.Lock()
		for id := range vms {
			if strings.HasPrefix(id, "sbx_hot") {
				delete(vms, id)
			}
		}
		vmsMu.Unlock()
		dataRoot = prevRoot
	})
	return r
}

// vm puts a running VM of id on this host, with its jail.
func (r *hotRig) vm(id string) *vmEntry {
	r.t.Helper()
	jail := jailDirFor(id)
	if err := os.MkdirAll(jail, 0o755); err != nil {
		r.t.Fatal(err)
	}
	v := &vmEntry{jailDir: jail, apiSock: filepath.Join(jail, "api.sock"), ip: "10.42.0.7", mac: "02:00:00:00:00:07",
		tapName: "pt-tap-7", cpu: 2, ramMb: 1024, vsockCid: 7}
	vmsMu.Lock()
	vms[id] = v
	vmsMu.Unlock()
	return v
}

func (r *hotRig) snapshot() (ch, stops []string, reports []hotReport) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.ch...), append([]string(nil), r.stops...), append([]hotReport(nil), r.reports...)
}

func noRefusal(string, *vmEntry) string { return "" }

// waitReports waits for the asynchronous report(s) of a hot pause's end.
func (r *hotRig) waitReports(n int) []hotReport {
	r.t.Helper()
	for i := 0; i < 200; i++ {
		if _, _, rep := r.snapshot(); len(rep) >= n {
			return rep
		}
		time.Sleep(5 * time.Millisecond)
	}
	_, _, rep := r.snapshot()
	r.t.Fatalf("wanted %d hot-pause-ended reports, got %v", n, rep)
	return nil
}

func TestHotPauseWindowIsBoundedAndCanBeTurnedOff(t *testing.T) {
	for _, c := range []struct {
		sec  int
		want time.Duration
	}{{0, 0}, {-3, 0}, {5, 5 * time.Second}, {60, 60 * time.Second}, {600, 60 * time.Second}} {
		if got := hotPauseWindow(c.sec); got != c.want {
			t.Errorf("hotPauseWindow(%d) = %s, want %s", c.sec, got, c.want)
		}
	}
	t.Setenv(envHotPause, "0")
	if got := hotPauseWindow(30); got != 0 {
		t.Fatalf("PT_HOT_PAUSE=0 must refuse every hot pause, got %s", got)
	}
}

// Pause then resume inside the window: one ch-remote pause, one ch-remote
// resume, the same address back, and no stop at all.
func TestHotPauseThenResumeRunsTheSameVMWithoutAStop(t *testing.T) {
	r := newHotRig(t)
	v := r.vm("sbx_hot1")
	if err := hotPauseVM("sbx_hot1", "cmd_p1", 30*time.Second, false, noRefusal); err != nil {
		t.Fatal(err)
	}
	if !isHotPaused("sbx_hot1") {
		t.Fatal("not registered as hot-paused")
	}
	m, ok := readHotMarker(v.jailDir)
	if !ok || m.Token != "cmd_p1" || m.IP != v.ip || m.Cpu != 2 || m.RamMb != 1024 || m.DeadlineMs-m.PausedAtMs != 30_000 {
		t.Fatalf("marker = %+v ok=%v", m, ok)
	}
	// The same stop delivered again is the same pause.
	if err := hotPauseVM("sbx_hot1", "cmd_p1", 30*time.Second, false, noRefusal); err != nil {
		t.Fatalf("a redelivered stop: %v", err)
	}
	applied := false
	ip, resumed := hotResume("sbx_hot1", func() error { applied = true; return nil })
	if !resumed || ip != v.ip {
		t.Fatalf("hotResume = %q, %v; want %q, true", ip, resumed, v.ip)
	}
	if !applied {
		t.Fatal("the start's egress policy was not applied to the kept TAP")
	}
	ch, stops, reports := r.snapshot()
	if strings.Join(ch, ",") != "pause sbx_hot1,resume sbx_hot1" {
		t.Fatalf("ch-remote calls = %v", ch)
	}
	if len(stops) != 0 || len(reports) != 0 {
		t.Fatalf("a resume inside the window must not stop the VM: stops=%v reports=%v", stops, reports)
	}
	if isHotPaused("sbx_hot1") {
		t.Fatal("still registered after the resume")
	}
	if _, err := os.Stat(hotMarkerPath(v.jailDir)); !os.IsNotExist(err) {
		t.Fatalf("marker left after the resume: %v", err)
	}
	// A second start finds nothing hot: it starts as before.
	if _, again := hotResume("sbx_hot1", nil); again {
		t.Fatal("a sandbox that is not hot-paused must start as before")
	}
}

// The window ends: the VM runs again for the stop's gates, today's stop runs
// with the pause's own token and the fork hint, and the end is reported with
// what the stop saved.
func TestHotPauseWindowEndRunsTodaysStopWithThePausesToken(t *testing.T) {
	r := newHotRig(t)
	r.vm("sbx_hot2")
	if err := hotPauseVM("sbx_hot2", "cmd_p2", 5*time.Second, true, noRefusal); err != nil {
		t.Fatal(err)
	}
	fire := r.timers["sbx_hot2"]
	if fire == nil {
		t.Fatal("no timer armed for the window")
	}
	fire()
	ch, stops, _ := r.snapshot()
	if strings.Join(ch, ",") != "pause sbx_hot2,await sbx_hot2,resume sbx_hot2" || strings.Join(stops, ",") != "cmd_p2" {
		t.Fatalf("ch=%v stops=%v; want the prior stop waited out with the VM paused, then the VM resumed, then one stop under cmd_p2", ch, stops)
	}
	rep := r.waitReports(1)
	if rep[0] != (hotReport{"sbx_hot2", "cmd_p2", true, true}) {
		t.Fatalf("report = %+v", rep[0])
	}
	if isHotPaused("sbx_hot2") {
		t.Fatal("still hot-paused after the spill")
	}
	if _, ok := readHotMarker(jailDirFor("sbx_hot2")); ok {
		t.Fatal("marker left after the spill")
	}
	// A start after the spill starts as before (from the stop's image).
	if _, resumed := hotResume("sbx_hot2", nil); resumed {
		t.Fatal("a spilled sandbox must not resume in place")
	}
}

// A start that arrives while the stop that ends a pause is running (waiting on
// the previous stop's upload, 69 s on prod) waits for that stop and then finds
// the stopped sandbox: it never sees the live VM and reports it running while
// the stop snapshots and kills it. Commands for the sandbox wait the same way.
func TestHotPauseStartDuringItsStopWaitsForTheStop(t *testing.T) {
	r := newHotRig(t)
	r.vm("sbx_hot7")
	if err := hotPauseVM("sbx_hot7", "cmd_p7", 5*time.Second, false, noRefusal); err != nil {
		t.Fatal(err)
	}
	inStop, release := make(chan struct{}), make(chan struct{})
	prev := hotStop
	hotStop = func(id, token string, keep bool) error {
		close(inStop)
		<-release
		return prev(id, token, keep)
	}
	spilled := make(chan struct{})
	go func() { r.timers["sbx_hot7"](); close(spilled) }()
	<-inStop
	if !isHotPaused("sbx_hot7") {
		t.Fatal("a pause whose stop is running must still read as hot-paused, or a start skips the wait")
	}
	type res struct {
		ip string
		ok bool
	}
	started := make(chan res, 1)
	go func() { ip, ok := hotResume("sbx_hot7", nil); started <- res{ip, ok} }()
	deleted := make(chan struct{})
	go func() { hotBeforeCommand("sandbox.delete", "sbx_hot7", "cmd_d7"); close(deleted) }()
	select {
	case got := <-started:
		t.Fatalf("the start went on during the stop: %+v", got)
	case <-deleted:
		t.Fatal("the delete went on during the stop")
	case <-time.After(150 * time.Millisecond):
	}
	close(release)
	<-spilled
	got := <-started
	<-deleted
	if got.ok {
		t.Fatal("a start after the stop resumed in place a VM that stop had stopped")
	}
	ch, stops, _ := r.snapshot()
	if strings.Join(ch, ",") != "pause sbx_hot7,await sbx_hot7,resume sbx_hot7" || strings.Join(stops, ",") != "cmd_p7" {
		t.Fatalf("ch=%v stops=%v; want only the stop's own resume and one stop", ch, stops)
	}
	if isHotPaused("sbx_hot7") {
		t.Fatal("still registered after its stop")
	}
}

// Memory pressure stops first what frees memory without filling it first (an
// on-demand restore still prefaulting goes last), the largest first.
func TestHotPausePressureStopsWhatFreesMemoryFirst(t *testing.T) {
	r := newHotRig(t)
	for i, c := range []struct {
		id    string
		ramMb int
	}{{"sbx_hotP", 4096}, {"sbx_hotS", 1024}, {"sbx_hotB", 2048}} {
		v := r.vm(c.id)
		v.ramMb = c.ramMb
		if err := hotPauseVM(c.id, "cmd_"+c.id, 30*time.Second, false, noRefusal); err != nil {
			t.Fatal(err)
		}
		hotMu.Lock()
		hotEntries[c.id].marker.PausedAtMs = int64(1000 + i)
		hotMu.Unlock()
	}
	hotPrefaultPending = func(v *vmEntry) bool { return filepath.Base(v.jailDir) == "sbx_hotP" }
	if got := strings.Join(hotPressureVictims(), ","); got != "sbx_hotB,sbx_hotS,sbx_hotP" {
		t.Fatalf("pressure order = %s", got)
	}
}

// A window's timer that fires late (as a resume took its pause) ends only its
// own pause, never the next one of the same sandbox.
func TestHotPauseStaleTimerLeavesTheNextPauseAlone(t *testing.T) {
	r := newHotRig(t)
	r.vm("sbx_hot6")
	if err := hotPauseVM("sbx_hot6", "cmd_a", 5*time.Second, false, noRefusal); err != nil {
		t.Fatal(err)
	}
	fireA := r.timers["sbx_hot6"]
	delete(r.timers, "sbx_hot6")
	if _, ok := hotResume("sbx_hot6", nil); !ok {
		t.Fatal("resume failed")
	}
	if err := hotPauseVM("sbx_hot6", "cmd_b", 5*time.Second, false, noRefusal); err != nil {
		t.Fatal(err)
	}
	fireA()
	if hotPauseToken("sbx_hot6") != "cmd_b" {
		t.Fatal("the first pause's timer ended the second pause")
	}
	if _, stops, _ := r.snapshot(); len(stops) != 0 {
		t.Fatalf("stops = %v", stops)
	}
	r.timers["sbx_hot6"]()
	if isHotPaused("sbx_hot6") {
		t.Fatal("the second pause's own timer must end it")
	}
}

// A spill whose stop gave up (pauseAndSave's rollback leaves the VM running)
// still ends stopped: the control plane has held it stopped since the pause.
func TestHotPauseSpillWhoseStopFailedStopsDiskOnly(t *testing.T) {
	r := newHotRig(t)
	r.vm("sbx_hot3")
	if err := hotPauseVM("sbx_hot3", "cmd_p3", 5*time.Second, false, noRefusal); err != nil {
		t.Fatal(err)
	}
	r.stopErr = errors.New("snapshot: disk full")
	hotSpill("sbx_hot3", "test")
	_, stops, _ := r.snapshot()
	if strings.Join(stops, ",") != "cmd_p3,disk-only cmd_p3" {
		t.Fatalf("stops = %v", stops)
	}
	rep := r.waitReports(1)
	if rep[0] != (hotReport{"sbx_hot3", "cmd_p3", false, true}) {
		t.Fatalf("report = %+v; the disk-only stop saved no memory", rep[0])
	}
}

// Every other command settles the pause first: a delete unpauses it (no stop,
// no report), the egress ops act on the kept TAP, the pause's own stop
// redelivered is left alone, anything else spills before it runs.
func TestHotPauseCommandsSettleThePauseFirst(t *testing.T) {
	r := newHotRig(t)
	for _, id := range []string{"sbx_hotA", "sbx_hotB", "sbx_hotC"} {
		r.vm(id)
		if err := hotPauseVM(id, "cmd_"+id, 30*time.Second, false, noRefusal); err != nil {
			t.Fatal(err)
		}
	}
	hotBeforeCommand("sandbox.start", "sbx_hotA", "cmd_s")
	hotBeforeCommand("sandbox.egress_policy", "sbx_hotA", "cmd_e")
	hotBeforeCommand("sandbox.stop", "sbx_hotA", "cmd_sbx_hotA")
	if !isHotPaused("sbx_hotA") {
		t.Fatal("start, egress policy and the pause's own stop must leave the pause in force")
	}
	hotBeforeCommand("sandbox.delete", "sbx_hotB", "cmd_d")
	if isHotPaused("sbx_hotB") {
		t.Fatal("a delete must end the pause")
	}
	hotBeforeCommand("sandbox.snapshot", "sbx_hotC", "cmd_snap")
	if isHotPaused("sbx_hotC") {
		t.Fatal("a snapshot must find the stopped sandbox")
	}
	ch, stops, _ := r.snapshot()
	if strings.Join(stops, ",") != "cmd_sbx_hotC" {
		t.Fatalf("stops = %v; only the snapshot's sandbox is stopped (with its pause's token)", stops)
	}
	want := map[string]bool{"resume sbx_hotB": true, "resume sbx_hotC": true}
	for _, c := range ch {
		if strings.HasPrefix(c, "resume ") && !want[c] {
			t.Fatalf("unexpected %q in %v", c, ch)
		}
	}
	rep := r.waitReports(1)
	if len(rep) != 1 || rep[0].sandbox != "sbx_hotC" {
		t.Fatalf("reports = %v; the delete's sandbox reports nothing", rep)
	}
}

// A refusal stops as before: nothing is paused, nothing armed.
func TestHotPauseRefusedLeavesTheStopAsBefore(t *testing.T) {
	r := newHotRig(t)
	r.vm("sbx_hot4")
	err := hotPauseVM("sbx_hot4", "cmd_p4", 30*time.Second, false, func(string, *vmEntry) string { return "it has a GPU" })
	if !errors.Is(err, errHotPauseRefused) || !strings.Contains(err.Error(), "GPU") {
		t.Fatalf("err = %v", err)
	}
	if err := hotPauseVM("sbx_none", "cmd_p5", 30*time.Second, false, hotPauseRefusal); !errors.Is(err, errHotPauseRefused) {
		t.Fatalf("a sandbox with no VM here: %v", err)
	}
	if ch, _, _ := r.snapshot(); len(ch) != 0 || isHotPaused("sbx_hot4") {
		t.Fatalf("a refused hot pause touched the VM: %v", ch)
	}
	// Memory pressure refuses too.
	r.pressure = 95
	if why := hotPauseRefusal("sbx_hot4", hotVM("sbx_hot4")); !strings.Contains(why, "memory") {
		t.Fatalf("refusal under pressure = %q", why)
	}
}

// A VM gone while paused (its hypervisor died, the host rebooted) never comes
// back from an older memory image: the jail becomes a disk-only stop under the
// pause's token, and the end is reported as nothing saved.
func TestHotPauseVMGoneLeavesADiskOnlyStop(t *testing.T) {
	r := newHotRig(t)
	v := r.vm("sbx_hot5")
	// An older memory image from an earlier stop.
	old := filepath.Join(v.jailDir, "stop-snap")
	if err := os.MkdirAll(old, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(old, "memory-ranges"), []byte("old ram"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := hotPauseVM("sbx_hot5", "cmd_p6", 30*time.Second, false, noRefusal); err != nil {
		t.Fatal(err)
	}
	vmsMu.Lock()
	delete(vms, "sbx_hot5")
	vmsMu.Unlock()
	if _, resumed := hotResume("sbx_hot5", nil); resumed {
		t.Fatal("a gone VM cannot resume in place")
	}
	b, err := os.ReadFile(filepath.Join(old, "stop-meta.json"))
	if err != nil {
		t.Fatal(err)
	}
	var m stopSnapMeta
	if json.Unmarshal(b, &m) != nil || !m.DiskOnly || m.Cpu != 2 || m.RamMb != 1024 || m.IP != v.ip {
		t.Fatalf("stop-meta = %s", b)
	}
	if _, err := os.Stat(filepath.Join(old, "memory-ranges")); !os.IsNotExist(err) {
		t.Fatal("the older memory image is still there to be resumed")
	}
	if mk, err := readStopSnapMarker(old); err != nil || mk.CaptureToken != "cmd_p6" {
		t.Fatalf("capture marker = %+v, %v; want the pause's token", mk, err)
	}
	rep := r.waitReports(1)
	if rep[0] != (hotReport{"sbx_hot5", "cmd_p6", false, true}) {
		t.Fatalf("report = %+v", rep[0])
	}
}

// An agent restart: a VM recovery adopted keeps what is left of its window; a
// VM whose window ran out meanwhile spills at once; a VM that is gone is a
// disk-only stop.
func TestHotPauseAdoptedAfterAnAgentRestart(t *testing.T) {
	r := newHotRig(t)
	now := time.Now()
	for id, deadline := range map[string]time.Time{"sbx_hotL": now.Add(20 * time.Second), "sbx_hotE": now.Add(-time.Second), "sbx_hotG": now.Add(20 * time.Second)} {
		jail := jailDirFor(id)
		if err := os.MkdirAll(jail, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := writeHotMarker(jail, hotMarker{Token: "cmd_" + id, PausedAtMs: now.Add(-10 * time.Second).UnixMilli(),
			DeadlineMs: deadline.UnixMilli(), IP: "10.42.0.9", Cpu: 2, RamMb: 1024}); err != nil {
			t.Fatal(err)
		}
	}
	r.vm("sbx_hotL")
	r.vm("sbx_hotE")
	var delays sync.Map
	hotAfterFunc = func(d time.Duration, f func()) *time.Timer {
		for id := range map[string]bool{"sbx_hotL": true, "sbx_hotE": true} {
			if _, seen := delays.Load(id); !seen && isHotPausedUnlocked(id) {
				delays.Store(id, d)
				r.mu.Lock()
				r.timers[id] = f
				r.mu.Unlock()
			}
		}
		return time.NewTimer(time.Hour)
	}
	hotPauseAdoptAtStartup()
	if !isHotPaused("sbx_hotL") || !isHotPaused("sbx_hotE") || isHotPaused("sbx_hotG") {
		t.Fatalf("adopted: L=%v E=%v G=%v", isHotPaused("sbx_hotL"), isHotPaused("sbx_hotE"), isHotPaused("sbx_hotG"))
	}
	if d, _ := delays.Load("sbx_hotL"); d.(time.Duration) < 15*time.Second || d.(time.Duration) > 20*time.Second {
		t.Fatalf("sbx_hotL re-armed for %v, want what was left of its window", d)
	}
	if d, _ := delays.Load("sbx_hotE"); d.(time.Duration) != 0 {
		t.Fatalf("sbx_hotE re-armed for %v, want 0 (its window ran out)", d)
	}
	rep := r.waitReports(1)
	if rep[0].sandbox != "sbx_hotG" || rep[0].saved {
		t.Fatalf("report = %+v; the gone VM's pause ends disk-only", rep[0])
	}
}

// isHotPausedUnlocked reads the registry from inside hotAfterFunc, which
// armHotEntry calls with hotMu held.
func isHotPausedUnlocked(id string) bool {
	_, ok := hotEntries[id]
	return ok
}

// Memory pressure spills the oldest hot pause first, and stops once the host
// is below its line.
func TestHotPausePressureSpillsOldestFirst(t *testing.T) {
	r := newHotRig(t)
	for i, id := range []string{"sbx_hotOld", "sbx_hotNew"} {
		r.vm(id)
		if err := hotPauseVM(id, "cmd_"+id, 30*time.Second, false, noRefusal); err != nil {
			t.Fatal(err)
		}
		hotMu.Lock()
		hotEntries[id].marker.PausedAtMs = int64(1000 + i)
		hotMu.Unlock()
	}
	r.pressure = 50
	if n := hotRelievePressure(); n != 0 {
		t.Fatalf("spilled %d below the line", n)
	}
	// One spill brings it under the line.
	prev := hotStop
	hotStop = func(id, token string, keep bool) error {
		r.mu.Lock()
		r.pressure = 60
		r.mu.Unlock()
		return prev(id, token, keep)
	}
	r.pressure = 90
	if n := hotRelievePressure(); n != 1 {
		t.Fatalf("spilled %d, want 1", n)
	}
	if isHotPaused("sbx_hotOld") || !isHotPaused("sbx_hotNew") {
		t.Fatal("the oldest hot pause must spill first")
	}
}

// The handlers are wired as the table in hot_pause.go says. Source-level: the
// handlers cannot run without a live hypervisor.
func TestHotPauseIsWiredIntoTheHandlers(t *testing.T) {
	src := readSrc(t, "main.go")
	stop := src[strings.Index(src, `case "sandbox.stop":`):]
	stop = stop[:strings.Index(stop, `case "sandbox.start":`)]
	hot, zero := strings.Index(stop, "hotPauseVM("), strings.Index(stop, `zeroizeSandbox(p.SandboxID, "sandbox.stop")`)
	if hot < 0 || zero < 0 || hot > zero {
		t.Fatal("sandbox.stop must try the hot pause before it zeroizes and stops")
	}
	if !strings.Contains(stop[hot:zero], "hotPauseCompletionResult(") || !strings.Contains(stop[hot:zero], `"snapCaptureToken": c.ID`) {
		t.Fatal("a hot pause completes stopped, under its own capture token, with the hot result")
	}
	start := src[strings.Index(src, `case "sandbox.start":`):]
	if r, v := strings.Index(start, "hotResume("), strings.Index(start, "volCarryReports("); r < 0 || r > v {
		t.Fatal("sandbox.start must resume a hot-paused VM before anything else")
	}
	h := funcBody(t, src, "func handle(ctx context.Context, c hostCommand) {")
	if b, s := strings.Index(h, "hotBeforeCommand(c.Op, sbxLabel, c.ID)"), strings.Index(h, "switch c.Op {"); b < 0 || b > s {
		t.Fatal("handle() must settle a hot pause before any command runs")
	}
	if !strings.Contains(funcBody(t, src, "func heartbeatLoop("), "if isHotPaused(id) {") {
		t.Fatal("the heartbeat must not probe a hot-paused guest")
	}
	m := funcBody(t, src, "func main() {")
	if a, p := strings.Index(m, "hotPauseAdoptAtStartup()"), strings.Index(m, "recoverRunningVMs()"); a < 0 || a < p {
		t.Fatal("main must adopt hot pauses after recovering the VMs")
	}
}
