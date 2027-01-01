package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// fakeProc writes a /proc/<pid> tree shaped like the .126 CH: comm
// cloud-hyperviso, a zombie leader with PF_EXITING, two threads in D in
// io_wq_put_and_exit, three io workers in D in submit_bio_wait.
func fakeProc(t *testing.T, root string, pid int, sbx string) {
	t.Helper()
	dir := filepath.Join(root, strconv.Itoa(pid))
	put := func(name, text string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(filepath.Join(dir, name)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	put("comm", "cloud-hyperviso\n")
	put("cgroup", inScopeOf(sbx)+"\n")
	put("cmdline", "")
	put("stat", statLine("cloud-hyperviso", 'Z', 4194560|pfExiting, 9))
	put("wchan", "0")
	for i, wchan := range []string{"io_wq_put_and_exit", "io_wq_put_and_exit", "submit_bio_wait", "submit_bio_wait", "submit_bio_wait"} {
		task := filepath.Join("task", strconv.Itoa(pid+13+i))
		put(filepath.Join(task, "stat"), statLine("x", 'D', 0, 0))
		put(filepath.Join(task, "wchan"), wchan)
	}
}

func isolateStuck(t *testing.T) (root string) {
	t.Helper()
	prev := chProcRoot
	chProcRoot = t.TempDir()
	t.Cleanup(func() { dropEndings(); chProcRoot = prev })
	return chProcRoot
}

func TestProbeCHReadsTheStuckExit(t *testing.T) {
	fakeProc(t, isolateStuck(t), 1860678, "sbx_01M64RYV0QDVE3BRDBB8D05EBA")
	w := currentStuckWatch()
	if p, want := w.probe(1860678), (chProbe{present: true, threadsInD: 5, wchan: "submit_bio_wait"}); p != want {
		t.Fatalf("probe = %+v, want %+v", p, want)
	}
	if q := w.probe(999999); q.present {
		t.Fatal("a pid with no /proc entry is gone")
	}
}

func TestProbeCHIsBounded(t *testing.T) {
	// A /proc that never answers: a FIFO blocks its reader for good.
	fifo := filepath.Join(isolateStuck(t), "77", "wchan")
	if err := os.Mkdir(filepath.Dir(fifo), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Skipf("no mkfifo here: %v", err)
	}
	// The abandoned probe sits in open(2) on the FIFO; a writer's open lets it go.
	t.Cleanup(func() {
		if f, err := os.OpenFile(fifo, os.O_WRONLY, 0); err == nil {
			_ = f.Close()
		}
	})
	w := currentStuckWatch()
	w.probeTimeout = 200 * time.Millisecond
	t0 := time.Now()
	p := w.probe(77)
	if took := time.Since(t0); took > 2*time.Second {
		t.Fatalf("probe took %s: it must give up at its timeout", took)
	}
	if !p.present || p.wchan != "probe_timeout" {
		t.Fatalf("a probe that times out reports the process present, got %+v", p)
	}
}

// A hypervisor that does not finish its exit is on every heartbeat until it is gone, and
// alerted about once.
func TestAStuckExitIsReportedUntilItIsGone(t *testing.T) {
	const id = "sbx_01M64RYV0QDVE3BRDBB8D05EBA"
	withDataRoot(t, t.TempDir())
	root, alerts, heal := isolateStuck(t), initWithCapture(t), withDeafKill(t)
	recheck := chStuckExitRecheck
	chStuckExitRecheck = 0
	t.Cleanup(func() { chStuckExitRecheck = recheck })
	pid := startFakeCH(t, vmJail(t, id), "").Process.Pid
	fakeProc(t, root, pid, id)

	if err := endVM(id, true, "stop", nil); err != nil {
		t.Fatalf("no vCPU of it is left: %v", err)
	}
	if got := wedgedSandboxIDs(); !slices.Equal(got, []string{id}) {
		t.Fatalf("wedged %v: its sandbox cannot start here", got)
	}
	followNow(id)
	if len(chStuckExitsReport()) != 0 || len(alerts.events) != 0 {
		t.Fatalf("reported %v, %d alerts: its minute is not over", chStuckExitsReport(), len(alerts.events))
	}
	vmsMu.Lock()
	since := time.Now().Add(-90 * time.Second)
	endingVMs[id].since = since
	vmsMu.Unlock()
	for range 2 {
		followNow(id)
	}
	if len(alerts.events) != 1 || alerts.events[0].Tags["where"] != "ch.stuck_exit" || alerts.events[0].Tags["wchan"] != "submit_bio_wait" {
		t.Fatalf("alerts %+v, want one", alerts.events)
	}
	b, err := json.Marshal(chStuckExitsReport())
	if err != nil {
		t.Fatal(err)
	}
	if want := fmt.Sprintf(`[{"sandboxId":%q,"pid":%d,"since":%q,"wchan":"submit_bio_wait","threadsInD":5}]`, id, pid, since.UTC().Format(time.RFC3339)); string(b) != want {
		t.Fatalf("on the wire %s, want %s", b, want)
	}

	heal()
	followToItsEnd(t, id)
	if rep := chStuckExitsReport(); rep != nil { // the field is left out then
		t.Fatalf("still reported: %v", rep)
	}
	if got := wedgedSandboxIDs(); len(got) != 0 {
		t.Fatalf("still wedged: %v", got)
	}
}

// The control plane takes a sandbox off its list when a beat does not name it. So an
// empty list is one, and not nil, which would be left out. A VM that may still run is
// not on it: started elsewhere there would be two.
func TestTheListOfWedgedSandboxes(t *testing.T) {
	isolateStuck(t)
	if got := wedgedSandboxIDs(); got == nil || len(got) != 0 {
		t.Fatalf("got %#v, want an empty list", got)
	}
	add := func(id string, over, followed bool) {
		vmsMu.Lock()
		endingVMs[id] = &endingVM{sandboxID: id, turn: make(chan struct{}, 1), over: over, followed: followed}
		vmsMu.Unlock()
	}
	add("sbx_z", true, true)
	add("sbx_mayrun", false, true)
	add("sbx_justnow", true, false) // its end takes no longer than any other yet
	add("sbx_a", true, true)
	if got := wedgedSandboxIDs(); !slices.Equal(got, []string{"sbx_a", "sbx_z"}) {
		t.Fatalf("got %v", got)
	}
	for i := range wedgedReportCap {
		add(fmt.Sprintf("sbx_b%03d", i), true, true)
	}
	if got := wedgedSandboxIDs(); len(got) != wedgedReportCap || !slices.IsSorted(got) {
		t.Fatalf("%d of them, sorted=%v; want the first %d", len(got), slices.IsSorted(got), wedgedReportCap)
	}
}

func TestTheHeartbeatCarriesBothLists(t *testing.T) {
	main := srcOf(t, "main.go")
	for _, want := range []string{`body["wedgedSandboxes"] = wedgedSandboxIDs()`, `body["chStuckExits"] = stuck`} {
		if !strings.Contains(main, want) {
			t.Errorf("the heartbeat lost %s", want)
		}
	}
}
