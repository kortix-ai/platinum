package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// fakeProc writes a /proc/<pid> tree shaped like the .126 CH: comm
// cloud-hyperviso, a zombie-ish leader with PF_EXITING, two threads in D in
// io_wq_put_and_exit, two io workers in D in submit_bio_wait, no fds.
func fakeProc(t *testing.T, root string, pid int, sbx string, exiting bool, fds int) {
	t.Helper()
	dir := filepath.Join(root, strconv.Itoa(pid))
	must := func(err error) {
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.MkdirAll(filepath.Join(dir, "fd"), 0o755))
	must(os.WriteFile(filepath.Join(dir, "comm"), []byte("cloud-hyperviso\n"), 0o644))
	must(os.WriteFile(filepath.Join(dir, "cgroup"), []byte("0::/system.slice/pt-ch-"+sbx+".scope\n"), 0o644))
	state, flags := "S", "4194560"
	if exiting {
		state, flags = "Z", strconv.Itoa(4194560|pfExiting)
	}
	must(os.WriteFile(filepath.Join(dir, "stat"), []byte(strconv.Itoa(pid)+" (cloud-hyperviso) "+state+" 1 1 1 0 -1 "+flags+" 0 0 0 0\n"), 0o644))
	must(os.WriteFile(filepath.Join(dir, "wchan"), []byte("0"), 0o644))
	for i := 0; i < fds; i++ {
		must(os.WriteFile(filepath.Join(dir, "fd", strconv.Itoa(i)), nil, 0o644))
	}
	task := func(tid int, st, wchan string) {
		td := filepath.Join(dir, "task", strconv.Itoa(tid))
		must(os.MkdirAll(td, 0o755))
		must(os.WriteFile(filepath.Join(td, "stat"), []byte(strconv.Itoa(tid)+" (x) "+st+" 1 1 1 0 -1 0 0 0 0 0\n"), 0o644))
		must(os.WriteFile(filepath.Join(td, "wchan"), []byte(wchan), 0o644))
	}
	if exiting {
		task(pid+13, "D", "io_wq_put_and_exit")
		task(pid+14, "D", "io_wq_put_and_exit")
		task(pid+29, "D", "submit_bio_wait")
		task(pid+31, "D", "submit_bio_wait")
		task(pid+32, "D", "submit_bio_wait")
	} else {
		task(pid, "S", "ep_poll")
	}
}

func isolateStuck(t *testing.T) (root string, alerts *[]chStuckExit) {
	t.Helper()
	root = t.TempDir()
	prevRoot, prevAlert := stuckProcRoot, chStuckAlert
	stuckProcRoot = root
	var mu sync.Mutex
	got := []chStuckExit{}
	alerts = &got
	chStuckAlert = func(e chStuckExit) { mu.Lock(); got = append(got, e); mu.Unlock() }
	chStuckMu.Lock()
	prevPids := chStuckPids
	chStuckPids = map[int]*chStuckExit{}
	chStuckMu.Unlock()
	t.Cleanup(func() {
		stuckProcRoot, chStuckAlert = prevRoot, prevAlert
		chStuckMu.Lock()
		chStuckPids = prevPids
		chStuckMu.Unlock()
		wedgedVMMs.Range(func(k, _ any) bool { wedgedVMMs.Delete(k); return true })
	})
	return root, alerts
}

func TestProbeCHReadsTheStuckExit(t *testing.T) {
	root, _ := isolateStuck(t)
	fakeProc(t, root, 1860678, "sbx_01M64RYV0QDVE3BRDBB8D05EBA", true, 0)
	p := probeCH(1860678)
	if !p.present || !p.exiting || p.threadsInD != 5 || p.wchan != "submit_bio_wait" || p.fds != 0 {
		t.Fatalf("probe = %+v, want present exiting D=5 wchan=submit_bio_wait fds=0", p)
	}
	if q := probeCH(999999); q.present {
		t.Fatal("a pid with no /proc entry is gone")
	}
}

func TestStuckExitIsRegisteredAlertedOnceAndReported(t *testing.T) {
	root, alerts := isolateStuck(t)
	fakeProc(t, root, 4242, "sbx_01M64RYV0QDVE3BRDBB8D05EBA", true, 0)
	since := time.Now().Add(-90 * time.Second)
	noteCHStuckExit("sbx_01M64RYV0QDVE3BRDBB8D05EBA", 4242, since, probeCH(4242))
	noteCHStuckExit("sbx_01M64RYV0QDVE3BRDBB8D05EBA", 4242, since, probeCH(4242))
	if len(*alerts) != 1 {
		t.Fatalf("alerts = %d, want exactly one per pid", len(*alerts))
	}
	rep := chStuckExitsReport()
	if len(rep) != 1 {
		t.Fatalf("report = %v", rep)
	}
	b, _ := json.Marshal(rep)
	var wire []map[string]any
	if err := json.Unmarshal(b, &wire); err != nil {
		t.Fatal(err)
	}
	w := wire[0]
	if len(w) != 5 || w["sandboxId"] != "sbx_01M64RYV0QDVE3BRDBB8D05EBA" || w["pid"] != float64(4242) ||
		w["wchan"] != "submit_bio_wait" || w["threadsInD"] != float64(5) {
		t.Fatalf("wire entry = %v (want exactly sandboxId, pid, since, wchan, threadsInD)", w)
	}
	if _, err := time.Parse(time.RFC3339, w["since"].(string)); err != nil {
		t.Fatalf("since %v is not RFC3339", w["since"])
	}
	// The box is also a wedged sandbox, so /start relocates or refuses it.
	// (The registry itself: wedgedSandboxIDs prunes by the real /proc, where 4242 is not.)
	if w, ok := wedgedVMMs.Load("sbx_01M64RYV0QDVE3BRDBB8D05EBA"); !ok || !containsPid(w.(wedgedVMM).pids, 4242) {
		t.Fatal("a stuck exit must be noted as a wedged VMM")
	}
	// Gone: dropped, and the field is omitted.
	dropCHStuckExit(4242)
	if rep := chStuckExitsReport(); rep != nil {
		t.Fatalf("empty registry must report nil (omitted), got %v", rep)
	}
}

func TestStartScanFindsOnlyUnownedExitingCH(t *testing.T) {
	root, alerts := isolateStuck(t)
	fakeProc(t, root, 1860678, "sbx_01M64RYV0QDVE3BRDBB8D05EBA", true, 0)   // the .126 one
	fakeProc(t, root, 2000, "sbx_01M6J0QWHGFS5CCTX3VR6V8X3K", false, 409)   // a healthy unowned CH
	fakeProc(t, root, 3000, "sbx_01M6KDCQFJS69SGZDWPHD2AZ4W", true, 0)      // exiting, but the agent owns it
	if err := os.MkdirAll(filepath.Join(root, "4000"), 0o755); err != nil { // not a CH
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(root, "4000", "comm"), []byte("bash\n"), 0o644)
	prevRecheck := chStuckExitRecheck
	chStuckExitRecheck = time.Hour // the follower sleeps; the scan's own entry is what is checked
	t.Cleanup(func() { chStuckExitRecheck = prevRecheck })
	owned := func(id string) bool { return id == "sbx_01M6KDCQFJS69SGZDWPHD2AZ4W" }
	if n := scanStuckCHAtStart(owned, 10*time.Second); n != 1 {
		t.Fatalf("scan registered %d, want 1 (only the unowned exiting CH)", n)
	}
	rep := chStuckExitsReport()
	if len(rep) != 1 || rep[0].PID != 1860678 || rep[0].SandboxID != "sbx_01M64RYV0QDVE3BRDBB8D05EBA" {
		t.Fatalf("report = %+v", rep)
	}
	if len(*alerts) != 1 {
		t.Fatalf("alerts = %d", len(*alerts))
	}
	chWatching.Delete(1860678)
}

func TestProbeCHIsBounded(t *testing.T) {
	_, _ = isolateStuck(t)
	// A /proc that never answers: a FIFO named stat blocks a reader forever.
	root := t.TempDir()
	dir := filepath.Join(root, "77")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(filepath.Join(dir, "stat"), 0o600); err != nil {
		t.Skipf("no mkfifo here: %v", err)
	}
	stuckProcRoot = root
	prev := chStuckProbeTimeout
	chStuckProbeTimeout = 200 * time.Millisecond
	t.Cleanup(func() { chStuckProbeTimeout = prev })
	// The abandoned probe sits in open(2) on the FIFO; a writer's open lets it
	// go (it then reads EOF) before the vars are restored.
	fifo := filepath.Join(dir, "stat")
	t.Cleanup(func() {
		if f, err := os.OpenFile(fifo, os.O_WRONLY, 0); err == nil {
			_ = f.Close()
		}
	})
	t0 := time.Now()
	p := probeCH(77)
	if took := time.Since(t0); took > 2*time.Second {
		t.Fatalf("probe took %s: it must give up at its timeout", took)
	}
	if !p.present || !p.timedOut || p.wchan != "probe_timeout" {
		t.Fatalf("a probe that times out reports present+timedOut, got %+v", p)
	}
}

func TestKillCHAndWaitFollowsEveryKilledCH(t *testing.T) {
	body := funcBody(t, srcOf(t, "reaper.go"), "func killCHAndWait(cmd *exec.Cmd, jailDir string) (survivors []int) {")
	for _, want := range []string{"watchKilledCHExit(filepath.Base(jailDir), pid)\n\t\t\t// Wait for the reap", "watchKilledCHExit(filepath.Base(jailDir), pid)\n\t\tif !containsPid"} {
		if !strings.Contains(body, want) {
			t.Fatalf("killCHAndWait must hand every CH it kills to the stuck-exit watchdog (%q)", want)
		}
	}
	main := srcOf(t, "main.go")
	if !strings.Contains(main, `body["chStuckExits"] = stuck`) || !strings.Contains(main, "scanStuckCHAtStart(agentOwnsSandbox") {
		t.Fatal("the heartbeat must carry chStuckExits and the agent must scan at start")
	}
}

func TestWatchKilledCHExitClearsAPidThatExits(t *testing.T) {
	root, alerts := isolateStuck(t)
	prevAfter := chStuckExitAfter
	chStuckExitAfter = 10 * time.Millisecond
	t.Cleanup(func() { chStuckExitAfter = prevAfter })
	// pid 5555 has no /proc entry: it exited in time.
	_ = root
	watchKilledCHExit("sbx_x", 5555)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, busy := chWatching.Load(5555); !busy {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if rep := chStuckExitsReport(); rep != nil || len(*alerts) != 0 {
		t.Fatalf("a CH that exited is not a stuck exit: report %v alerts %v", rep, *alerts)
	}
}
