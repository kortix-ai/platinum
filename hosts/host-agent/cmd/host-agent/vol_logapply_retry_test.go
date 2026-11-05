package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volgw"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// volLogRig serves a mount's log reads (page) and its daemon (mountFails:
// vold answers the mount's info with a 500), and records the reads. The
// mount is another sandbox's: a round that gets as far as the guest applies
// nothing and counts its entries skipped, so a test sees what each round
// was handed.
type volLogRig struct {
	mu         sync.Mutex
	reads      []string
	mountFails atomic.Bool
}

func newVolLogRig(t *testing.T, mount string, page func(after int64) volLogPage) *volLogRig {
	t.Helper()
	rig := &volLogRig{}
	prevRoot := dataRoot
	dataRoot = t.TempDir()
	gw, err := volgw.New(volgw.Config{Store: volimg.NewMemStore(), ScratchDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/mounts/"+mount+"/log") {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		after, _ := strconv.ParseInt(r.URL.Query().Get("after"), 10, 64)
		rig.mu.Lock()
		rig.reads = append(rig.reads, r.URL.Query().Get("after"))
		rig.mu.Unlock()
		_ = json.NewEncoder(w).Encode(page(after))
	}))
	prevCP := cpURL
	cpURL = cp.URL
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/mounts/"+mount) {
			if rig.mountFails.Load() {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"error":"adopt: context deadline exceeded"}`))
				return
			}
			mi := vold.MountInfo{MountPath: "/mnt/drive"}
			mi.MountID, mi.SandboxID, mi.Generation = mount, "sbx_someone_else", 1
			_ = json.NewEncoder(w).Encode(mi)
			return
		}
		_, _ = w.Write([]byte(`{}`))
	})}
	go func() { _ = srv.Serve(ln) }()
	volClientMu.Lock()
	prevC := volClientV
	volClientV = vold.NewClient(sock)
	volClientMu.Unlock()
	prevGW := volGW.Swap(gw)
	prevRun, prevSync := volLogRetryRun, volSyncRetryRun
	volSyncRetryRun = func(string, string) {}
	t.Cleanup(func() {
		cp.Close()
		_ = srv.Close()
		cpURL, dataRoot, volLogRetryRun, volSyncRetryRun = prevCP, prevRoot, prevRun, prevSync
		volLogSettle("", mount, false)
		volClientMu.Lock()
		volClientV = prevC
		volClientMu.Unlock()
		volGW.Store(prevGW)
		volLogFollowUp(mount, nil, nil)
		volLogMu.Lock()
		delete(volLogCursors, mount)
		delete(volLogPending, mount)
		volLogMu.Unlock()
	})
	return rig
}

func (r *volLogRig) readsSoFar() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.reads)
}

func volLogDels(from, to int64) []volLogEntry {
	var es []volLogEntry
	for s := from; s <= to; s++ {
		es = append(es, volLogEntry{Seq: s, Path: "f" + strconv.FormatInt(s, 10), Op: "del", BaseVid: "V", MountID: "vm_writer"})
	}
	return es
}

// Commands that arrive while a run goes on (most of them, under load) hand
// it their rows, and the run applies those instead of reading them from the
// log again. Dropped, every carried row crossed the link twice, once in its
// command and once in the run's next read, and the log reads that starved
// behind the commands timed out (rig: 45 cp_busy deferrals against 5).
func TestVolLogApplyCoalescedRowsAreApplied(t *testing.T) {
	const sbx, mount = "sbx_coalesce", "vm_coalesce"
	reading, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	rig := newVolLogRig(t, mount, func(after int64) volLogPage {
		if after == 0 {
			once.Do(func() { close(reading) })
			<-release
			return volLogPage{Entries: volLogDels(1, 1), Last: 1}
		}
		// The log holds nothing past 4 (anything else read here was a row
		// a command carried, read again).
		return volLogPage{Entries: volLogDels(after+1, 4), Last: 4}
	})
	volLogRetryRun = func(json.RawMessage) {}
	first, _ := json.Marshal(map[string]any{"sandboxId": sbx, "mountId": mount, "from": 1})
	done := make(chan map[string]any, 1)
	go func() {
		res, err := volCmdLogApply(context.Background(), first)
		if err != nil {
			t.Errorf("run: %v", err)
		}
		r, _ := res.(map[string]any)
		done <- r
	}()
	<-reading
	for _, c := range [][2]int64{{3, 4}, {1, 3}} { // out of order: 2..3 arrives last
		p, _ := json.Marshal(map[string]any{"sandboxId": sbx, "mountId": mount, "from": c[0] + 1, "prev": c[0], "last": c[1], "entries": volLogDels(c[0]+1, c[1])})
		res, err := volCmdLogApply(context.Background(), p)
		if r, _ := res.(map[string]any); err != nil || r["coalesced"] != true || r["carried"] != true {
			t.Fatalf("command %v while the run reads = %v, %v; want coalesced with its rows kept", c, res, err)
		}
	}
	close(release)
	var r map[string]any
	select {
	case r = <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("the run did not end")
	}
	if got := rig.readsSoFar(); !reflect.DeepEqual(got, []string{"0", "4"}) {
		t.Fatalf("log reads after = %v, want the run's own read (0), then one after the carried rows (4)", got)
	}
	if r["skipped"] != 4 || r["cursor"] != int64(4) {
		t.Fatalf("result = %v, want all four entries handed to the guest step and the cursor at 4", r)
	}
}

// A run that fails (a daemon call that timed out under load, as every stale
// rig mount's last run did: "vold .../adopt: context deadline exceeded")
// keeps what it did not apply behind a cursor past it. It runs again by
// itself, backing off, until a run goes through; before, nothing ran it
// until the next append, and with the writers quiet the mount stayed stale.
func TestVolLogApplyFailedRunRunsAgain(t *testing.T) {
	prevMin := volLogRetryMin
	volLogRetryMin = 10 * time.Millisecond
	t.Cleanup(func() { volLogRetryMin = prevMin })
	const sbx, mount = "sbx_logfail", "vm_logfail"
	rig := newVolLogRig(t, mount, func(after int64) volLogPage {
		return volLogPage{Entries: volLogDels(after+1, 3), Last: 3}
	})
	ran := make(chan json.RawMessage, 4)
	volLogRetryRun = func(p json.RawMessage) { ran <- p }
	rig.mountFails.Store(true)
	payload, _ := json.Marshal(map[string]any{"sandboxId": sbx, "mountId": mount, "from": 1, "prev": 0, "last": 1, "entries": volLogDels(1, 1)})
	if _, msg, _ := handleVolCommand(context.Background(), hostCommand{ID: "cmd_logfail", Op: "volume.logapply", Payload: payload}); msg == "" {
		t.Fatal("the failed run did not fail its command")
	}
	volLogMu.Lock()
	cursor, pending := volLogCursors[mount], len(volLogPending[mount])
	volLogMu.Unlock()
	if cursor != 1 || pending != 1 {
		t.Fatalf("cursor %d pending %d, want the cursor past the carried row (1) and the row kept", cursor, pending)
	}
	var next json.RawMessage
	select {
	case next = <-ran:
	case <-time.After(5 * time.Second):
		t.Fatal("no run after the failure")
	}
	q, err := volParseApplyTarget("volume.logapply", next)
	if err != nil || q.SandboxID != sbx || q.MountID != mount || q.Entries != nil || q.Last != 0 {
		t.Fatalf("follow-up = %s (%v), want the mount without the command's rows", next, err)
	}
	// The daemon answers again: the next run applies what the failed one
	// kept, and what the log has after it.
	rig.mountFails.Store(false)
	res, err := volCmdLogApply(context.Background(), next)
	if r, _ := res.(map[string]any); err != nil || r["skipped"] != 3 {
		t.Fatalf("follow-up run = %v, %v; want the kept entry and the 2 read handed on", res, err)
	}
	volLogRetryMu.Lock()
	_, left := volLogRetries[mount]
	volLogRetryMu.Unlock()
	if left {
		t.Fatal("a run that went through left follow-ups scheduled")
	}
}

// A run that leaves entries to the merge (here two writers' puts of one path
// that do not chain) has the mount synced once its log goes quiet: nothing
// else runs that sync when head does not move again. Each such run starts
// the wait again, and one that applied everything arms nothing.
func TestVolLogApplyLeftToTheMergeSyncs(t *testing.T) {
	// The second conflicting run must restart the first run's wait before it
	// expires, or that wait's sync starts during the run and the run, ending
	// after it started, rightly owes a second one (synced twice: Dev deploy of
	// 8565a0382). The wait is long next to any scheduler stall, and the
	// restart is asserted on the timer's wait number, not on a clock margin.
	prevAfter := volLogSettleAfter
	t.Cleanup(func() { volLogSettleAfter = prevAfter })
	volLogSettleAfter = 150 * time.Millisecond
	const sbx, mount = "sbx_logmerge", "vm_logmerge"
	var conflict atomic.Bool
	newVolLogRig(t, mount, func(after int64) volLogPage {
		if !conflict.Load() {
			return volLogPage{Last: after}
		}
		return volLogPage{Entries: []volLogEntry{
			{Seq: after + 1, Path: "x", Op: "put", Vid: "V1", MountID: "vm_w1"},
			{Seq: after + 2, Path: "x", Op: "put", Vid: "V2", BaseVid: "V0", MountID: "vm_w2"},
		}, Last: after + 2}
	})
	synced := make(chan string, 4)
	volSyncRetryRun = func(s, m string) {
		volSyncAtHead(m, time.Now())
		synced <- s + "/" + m
	}
	payload, _ := json.Marshal(map[string]any{"sandboxId": sbx, "mountId": mount, "from": 1})
	run := func() map[string]any {
		res, err := volCmdLogApply(context.Background(), payload)
		if err != nil {
			t.Fatal(err)
		}
		return res.(map[string]any)
	}
	if r := run(); r["skipped"] != 0 {
		t.Fatalf("quiet run = %v", r)
	}
	select {
	case s := <-synced:
		t.Fatalf("a run with nothing left to the merge synced %s", s)
	case <-time.After(400 * time.Millisecond):
	}
	conflict.Store(true)
	// The wait is long next to anything the scheduler can stall the test
	// for, so the first run's wait can only be replaced, never expire.
	volLogSettleAfter = 2 * time.Second
	if r := run(); r["skipped"] != 1 {
		t.Fatalf("run = %v, want the path left to the merge", r)
	}
	firstWait := settleWait(mount)
	t0 := time.Now()
	run() // another before the wait is over: it starts again
	if w := settleWait(mount); w == firstWait || w == 0 {
		t.Fatalf("wait %d after a second run, want a new one (was %d)", w, firstWait)
	}
	select {
	case s := <-synced:
		if s != sbx+"/"+mount {
			t.Fatalf("synced %s", s)
		}
		if d := time.Since(t0); d < volLogSettleAfter {
			t.Fatalf("synced %s after the last run, want the full wait after it", d)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no sync after a run that left entries to the merge")
	}
	select {
	case s := <-synced:
		t.Fatalf("synced twice: %s", s)
	case <-time.After(400 * time.Millisecond):
	}
	// A mount that ended drops the wait.
	volLogSettleAfter = 150 * time.Millisecond
	run()
	volLogSettle(sbx, mount, false)
	select {
	case s := <-synced:
		t.Fatalf("synced an ended mount: %s", s)
	case <-time.After(400 * time.Millisecond):
	}
}

// settleWait is which wait the mount's settle timer is (0: none armed).
func settleWait(mount string) uint64 {
	volLogSettleMu.Lock()
	defer volLogSettleMu.Unlock()
	if s := volLogSettles[mount]; s != nil {
		return s.wait
	}
	return 0
}
