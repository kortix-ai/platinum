package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// volShareCountingDaemon is the share daemon behind a handler that counts
// what each route is sent, and can stand in for a daemon built before the
// per-socket push (old) or lose a per-socket push it acknowledges (drop).
type volShareCountingDaemon struct {
	shares *vold.Shares
	sock   string

	mu    sync.Mutex
	bytes map[string]int64
	calls map[string]int
	old   bool
	drop  int
}

func (d *volShareCountingDaemon) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	b, _ := io.ReadAll(r.Body)
	r.Body = io.NopCloser(strings.NewReader(string(b)))
	route := strings.TrimPrefix(r.URL.Path, "/v1/")
	d.mu.Lock()
	d.bytes[route] += int64(len(b))
	d.calls[route]++
	old, drop := d.old, false
	if route == "shares/peer-grants" && d.drop > 0 {
		d.drop--
		drop = true
	}
	d.mu.Unlock()
	switch {
	case old && route == "shares/peer-grants":
		w.WriteHeader(404)
		_, _ = w.Write([]byte(`{"error":"no such route"}`))
	case drop:
		_, _ = w.Write([]byte(`{}`))
	default:
		d.shares.ServeHTTP(w, r)
	}
}

func (d *volShareCountingDaemon) take() (bytes map[string]int64, calls map[string]int) {
	d.mu.Lock()
	defer d.mu.Unlock()
	bytes, calls = d.bytes, d.calls
	d.bytes, d.calls = map[string]int64{}, map[string]int{}
	return bytes, calls
}

// volShareGrantIDs is the attachments a guest arriving on the sandbox's
// socket may mount.
func volShareGrantIDs(d *volShareCountingDaemon, sandboxID string) []string {
	ids := []string{}
	for _, g := range d.shares.GrantsOf(volShareSocket(sandboxID)) {
		ids = append(ids, g.ID)
	}
	return ids
}

// volShareGrantsTestEnv is volShareTestEnv with a counting daemon in place
// of the plain one, and a guest that mounts anything.
func volShareGrantsTestEnv(t *testing.T) *volShareCountingDaemon {
	t.Helper()
	volShareTestEnv(t)
	dir, err := os.MkdirTemp("", "vg")
	if err != nil {
		t.Fatal(err)
	}
	d := &volShareCountingDaemon{shares: vold.NewShares(nodefs.Config{}), sock: filepath.Join(dir, "vold.sock"), bytes: map[string]int64{}, calls: map[string]int{}}
	ln, err := net.Listen("unix", d.sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: d}
	go srv.Serve(ln)
	t.Cleanup(func() {
		srv.Close()
		d.shares.Close()
		os.RemoveAll(dir)
	})
	volClientMu.Lock()
	volClientV = vold.NewClient(d.sock)
	volClientMu.Unlock()
	volShareGuestFn = func(context.Context, string, volGuestReq, time.Duration) (volGuestResp, error) {
		return volGuestResp{OK: true}, nil
	}
	return d
}

func volShareTestAttach(t *testing.T, sid, att string) {
	t.Helper()
	p, _ := json.Marshal(map[string]any{"sandboxId": sid, "attachmentId": att, "replicaId": "vnr_1", "volumeId": "vol_1", "mountPath": "/shared"})
	if _, err := volCmdShareAttach(context.Background(), p); err != nil {
		t.Fatalf("attach %s/%s: %v", sid, att, err)
	}
}

func volShareTestDetach(t *testing.T, sid, att string) {
	t.Helper()
	p, _ := json.Marshal(map[string]any{"sandboxId": sid, "attachmentId": att, "mountPath": "/shared"})
	if _, err := volCmdShareDetach(context.Background(), p); err != nil {
		t.Fatalf("detach %s/%s: %v", sid, att, err)
	}
}

// 2,000 node attaches on one host: what each attach sends the daemon stays
// the same from the first hundred to the last, instead of growing with the
// attachments already on the host. (The time per attach is logged: what
// still grows with them is the registry file, written whole.)
func TestVolShareAttachCostIsFlat(t *testing.T) {
	d := volShareGrantsTestEnv(t)
	// No CH runs here: the listener's chown would walk this machine's /proc.
	oldPid := runningCHPid
	runningCHPid = func(string) int { return 0 }
	t.Cleanup(func() { runningCHPid = oldPid })
	const n, bucket = 2000, 200
	type row struct {
		bytesPer float64
		perAtt   time.Duration
	}
	var rows []row
	for b := 0; b < n/bucket; b++ {
		d.take()
		start := time.Now()
		for i := b * bucket; i < (b+1)*bucket; i++ {
			volShareTestAttach(t, fmt.Sprintf("sbx_%04d", i), fmt.Sprintf("vm_%04d", i))
		}
		el := time.Since(start)
		bytes, _ := d.take()
		var sum int64
		for _, v := range bytes {
			sum += v
		}
		rows = append(rows, row{float64(sum) / bucket, el / bucket})
		t.Logf("attaches %4d-%4d: %8.0f bytes to the daemon per attach, %v per attach", b*bucket+1, (b+1)*bucket, rows[b].bytesPer, rows[b].perAtt)
	}
	if got := len(volShareGrantIDs(d, "sbx_1999")); got != 1 {
		t.Fatalf("the last sandbox holds %d grants", got)
	}
	first, last := rows[1], rows[len(rows)-1] // rows[0] holds the one whole push
	if last.bytesPer > first.bytesPer*1.5 {
		t.Fatalf("bytes per attach grew from %.0f to %.0f", first.bytesPer, last.bytesPer)
	}
}

// A per-socket push the daemon acknowledged but lost leaves the old grant in
// place until the next whole push (the supervisor's, every minute), which
// takes it away; a push that failed makes the next change a whole push.
func TestVolShareLostGrantPushIsRepaired(t *testing.T) {
	d := volShareGrantsTestEnv(t)
	volShareTestAttach(t, "sbx_A", "vm_a")
	volShareTestAttach(t, "sbx_B", "vm_b")
	d.mu.Lock()
	d.drop = 1
	d.mu.Unlock()
	volShareTestDetach(t, "sbx_A", "vm_a")
	if got := volShareGrantIDs(d, "sbx_A"); len(got) != 1 {
		t.Fatalf("the lost push should have left A's grant: %v", got)
	}
	volSharePushNoted()
	if got := volShareGrantIDs(d, "sbx_A"); len(got) != 0 {
		t.Fatalf("the whole push left A's grant: %v", got)
	}
	if got := volShareGrantIDs(d, "sbx_B"); len(got) != 1 {
		t.Fatalf("the whole push lost B's grant: %v", got)
	}

	// A failed per-socket push: the next change pushes everything.
	volShareSyncMu.Lock()
	volShareSynced = nil
	volShareSyncMu.Unlock()
	d.take()
	volShareTestAttach(t, "sbx_C", "vm_c")
	if _, calls := d.take(); calls["shares/grants"] != 1 {
		t.Fatalf("after a failed push the next change sent %v", calls)
	}
}

// A detach and then an attach of another sandbox, with the pushes of both
// and a whole push read before them all arriving late and out of order:
// the detached sandbox never gets its grant back, and the new one keeps
// its own.
func TestVolShareDetachThenAttachLeavesNoOldGrant(t *testing.T) {
	d := volShareGrantsTestEnv(t)
	volShareTestAttach(t, "sbx_A", "vm_a")
	c := vold.NewClient(d.sock)
	ctx := context.Background()
	// What a slow push read before the detach: the whole registry, and A's
	// grants alone.
	volSharesMu.Lock()
	staleSeq := volShareSeq
	staleA := volShareGrantsOfLocked("sbx_A")
	volSharesMu.Unlock()
	_, staleAll := volShareGrantsAt()

	volShareTestDetach(t, "sbx_A", "vm_a")
	volShareTestAttach(t, "sbx_B", "vm_b")

	o := vold.ShareOrder{Epoch: volShareEpoch, Seq: staleSeq}
	if err := c.SharePeerGrants(ctx, o, volShareSocket("sbx_A"), staleA); err != nil {
		t.Fatal(err)
	}
	if err := c.ShareGrantsAt(ctx, o, staleAll); err != nil {
		t.Fatal(err)
	}
	if got := volShareGrantIDs(d, "sbx_A"); len(got) != 0 {
		t.Fatalf("the detached sandbox got its grant back: %v", got)
	}
	if got := volShareGrantIDs(d, "sbx_B"); len(got) != 1 || got[0] != "vm_b" {
		t.Fatalf("the new sandbox's grants: %v", got)
	}
}

// A daemon built before the per-socket push (it answers 404) is sent whole
// pushes: asked once, then never again, and every grant is right.
func TestVolShareOldDaemonGetsWholePushes(t *testing.T) {
	d := volShareGrantsTestEnv(t)
	d.mu.Lock()
	d.old = true
	d.mu.Unlock()
	for i := 0; i < 5; i++ {
		volShareTestAttach(t, fmt.Sprintf("sbx_%d", i), fmt.Sprintf("vm_%d", i))
	}
	volShareTestDetach(t, "sbx_0", "vm_0")
	_, calls := d.take()
	if calls["shares/peer-grants"] != 1 {
		t.Fatalf("an old daemon was asked for per-socket pushes %d times", calls["shares/peer-grants"])
	}
	if got := volShareGrantIDs(d, "sbx_0"); len(got) != 0 {
		t.Fatalf("detached grant left on an old daemon: %v", got)
	}
	for i := 1; i < 5; i++ {
		if got := volShareGrantIDs(d, fmt.Sprintf("sbx_%d", i)); len(got) != 1 {
			t.Fatalf("sbx_%d on an old daemon: %v", i, got)
		}
	}
}

// An agent built before the order (whole pushes with none) and then a new
// agent: the new one's per-socket push is refused until its whole push
// lands, which it sends at once, and the grants are right throughout.
func TestVolShareOldAgentThenNewAgent(t *testing.T) {
	d := volShareGrantsTestEnv(t)
	volShareTestAttach(t, "sbx_A", "vm_a")
	// An old agent replaces the grants with its own (no order).
	c := vold.NewClient(d.sock)
	if err := c.ShareGrants(context.Background(), map[string][]vold.ShareGrant{volShareSocket("sbx_O"): {{ID: "vm_o", Root: "/r"}}}); err != nil {
		t.Fatal(err)
	}
	d.take()
	// This agent still thinks the daemon synced: its per-socket push is
	// refused, and it pushes everything.
	volShareTestAttach(t, "sbx_B", "vm_b")
	_, calls := d.take()
	if calls["shares/grants"] < 1 {
		t.Fatalf("no whole push after the refusal: %v", calls)
	}
	for sid, want := range map[string]int{"sbx_A": 1, "sbx_B": 1, "sbx_O": 0} {
		if got := volShareGrantIDs(d, sid); len(got) != want {
			t.Fatalf("%s: %v", sid, got)
		}
	}
}

// Attaches and detaches of many sandboxes at once, each pushing only its
// own grants (and sharing registry writes): afterwards the daemon grants
// exactly what the registry holds, and the file holds the registry.
func TestVolShareConcurrentChangesLeaveExactGrants(t *testing.T) {
	d := volShareGrantsTestEnv(t)
	oldPid := runningCHPid
	runningCHPid = func(string) int { return 0 }
	t.Cleanup(func() { runningCHPid = oldPid })
	volShareTestAttach(t, "sbx_seed", "vm_seed")
	var wg sync.WaitGroup
	for g := 0; g < 16; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 20; i++ {
				sid, att := fmt.Sprintf("sbx_%02d_%02d", g, i), fmt.Sprintf("vm_%02d_%02d", g, i)
				volShareTestAttach(t, sid, att)
				if i%3 == 0 {
					volShareTestDetach(t, sid, att)
				}
			}
		}()
	}
	wg.Wait()
	for g := 0; g < 16; g++ {
		for i := 0; i < 20; i++ {
			sid := fmt.Sprintf("sbx_%02d_%02d", g, i)
			want := 1
			if i%3 == 0 {
				want = 0
			}
			if got := volShareGrantIDs(d, sid); len(got) != want {
				t.Fatalf("%s: daemon grants %v, want %d", sid, got, want)
			}
		}
	}
	b, err := os.ReadFile(volShareStatePath())
	if err != nil {
		t.Fatal(err)
	}
	var onDisk map[string]map[string]volShareAtt
	if err := json.Unmarshal(b, &onDisk); err != nil {
		t.Fatal(err)
	}
	volSharesMu.Lock()
	n := len(volShares)
	volSharesMu.Unlock()
	if len(onDisk) != n || n != 1+16*13 {
		t.Fatalf("file holds %d sandboxes, registry %d", len(onDisk), n)
	}
}
