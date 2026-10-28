package vold

import (
	"context"
	"errors"
	"net"
	"net/http"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// deletedVolumeCP answers every commit the way the control plane does once
// the mount's volume was deleted (commits.ts: 404 volume_not_found).
type deletedVolumeCP struct {
	fastCP
	submits atomic.Int32
	reports []MountReport
}

func (c *deletedVolumeCP) SubmitCommit(context.Context, CommitReq) (CommitResp, error) {
	c.submits.Add(1)
	return CommitResp{}, errors.New(`submit commit: status=404 body={"error":"volume was deleted","code":"volume_not_found"}`)
}

func (c *deletedVolumeCP) ReportMount(_ context.Context, _ string, r MountReport) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.reports = append(c.reports, r)
	return nil
}

// A sandbox created while its volume was being deleted kept a live mount
// whose every commit the control plane refused volume_not_found. Only a
// closed mount treated that as final, and the device stays open while the VM
// runs: it retried every 30 s and paged every hour for as long as the sandbox
// lived (vm_01M61CWYXWN2NS69C39EY1GHZP, 40+ minutes). Now the first refusal
// is final: one alert, no more commits, every waiter answered, a report, and
// the mount is retired once its device closes.
func TestOpenMountOfADeletedVolumeStopsCommitting(t *testing.T) {
	m, _, _ := newFastMount(t, 4*BlockSize, false)
	cp := &deletedVolumeCP{fastCP: *newFastCP()}
	m.d.cfg.CP = cp
	m.d.cfg.Guest = &fakeGuest{caps: []string{GuestCap}}
	m.st.OrgID, m.st.VolumeID = "org", "vol_deleted"
	m.st.Policy.BackgroundMs = 20
	m.d.mounts[m.key()] = m
	var mu sync.Mutex
	var alerts []string
	m.d.cfg.Alert = func(_ error, tags map[string]string) {
		mu.Lock()
		alerts = append(alerts, tags["where"])
		mu.Unlock()
	}
	deleted := func() int {
		mu.Lock()
		defer mu.Unlock()
		n := 0
		for _, a := range alerts {
			if a == "vold.mount_volume_deleted" {
				n++
			}
		}
		return n
	}
	if err := m.writeAt(context.Background(), []byte("written into a deleted volume"), 5*UnitSize); err != nil {
		t.Fatal(err)
	}
	m.startLoop()
	deadline := time.Now().Add(5 * time.Second)
	for deleted() == 0 {
		if time.Now().After(deadline) {
			t.Fatalf("an open mount of a deleted volume never stopped (%d submits, alerts %v)", cp.submits.Load(), alerts)
		}
		time.Sleep(10 * time.Millisecond)
	}
	n := cp.submits.Load()
	// More guest writes and an explicit commit: nothing is sent, the caller is told why.
	if err := m.writeAt(context.Background(), []byte("more"), 9*UnitSize); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	_, err := m.Commit(ctx, m.d.cfg.Guest, CommitOpts{Reason: "api"})
	cancel()
	var ce *CodedError
	if !errors.As(err, &ce) || ce.Code != "volume_not_found" {
		t.Fatalf("explicit commit of a mount whose volume was deleted: %v, want volume_not_found", err)
	}
	time.Sleep(2500 * time.Millisecond) // past the 1 s and 2 s backoffs
	if got := cp.submits.Load(); got != n {
		t.Fatalf("an open mount of a deleted volume kept committing: %d -> %d submits", n, got)
	}
	if got := deleted(); got != 1 {
		t.Fatalf("%d vold.mount_volume_deleted alerts, want exactly one", got)
	}
	// The control plane's row ends (failed, volume_deleted): reported
	// unflushed, it counted as data stranded on this host for as long as the
	// sandbox lived, and nothing could ever drain it.
	waitReport := time.Now().Add(3 * time.Second)
	for {
		cp.mu.Lock()
		var last MountReport
		if len(cp.reports) > 0 {
			last = cp.reports[len(cp.reports)-1]
		}
		cp.mu.Unlock()
		if last.State == "failed" && last.Code == VolumeDeletedCode && last.Error != "" {
			break
		}
		if time.Now().After(waitReport) {
			t.Fatalf("the control plane was not told the mount ended: %+v", cp.reports)
		}
		time.Sleep(10 * time.Millisecond)
	}
	// Nor does the heartbeat list it as unflushed.
	if s := m.Stats(); !s.VolumeDeleted {
		t.Fatalf("stats of a mount whose volume was deleted: %+v, want VolumeDeleted", s)
	}
	// The close (over the daemon's RPC, as the host-agent calls it) answers
	// dropped with the code, so the stop, delete and detach end the row too.
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: NewServer(m.d, ServerHooks{})}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()
	cr, err := NewClient(sock).CloseFull(context.Background(), m.st.MountID, m.st.Generation, false, false, true)
	if err != nil {
		t.Fatal(err)
	}
	if cr.Dropped == "" || cr.Code != VolumeDeletedCode {
		t.Fatalf("close of a mount whose volume was deleted answered %+v, want dropped with code %s", cr, VolumeDeletedCode)
	}
	if r := cr.DroppedReport(m.st.Generation); r.State != "failed" || r.Code != VolumeDeletedCode {
		t.Fatalf("the close's report is %+v, want failed/%s", r, VolumeDeletedCode)
	}
	select {
	case <-m.loopDone:
	case <-time.After(3 * time.Second):
		t.Fatal("a closed mount of a deleted volume was not retired")
	}
	m.d.mu.Lock()
	_, ok := m.d.mounts[m.key()]
	m.d.mu.Unlock()
	if ok {
		t.Fatal("the retired mount is still registered")
	}
}

// Only the answers that say the volume itself is gone stop a live mount for
// good; the other volume_not_found replies (no head, a pinned commit gone)
// do not mean it was deleted.
func TestVolumeDeletedIsTheDeletedAnswerOnly(t *testing.T) {
	for msg, want := range map[string]bool{
		`submit commit: status=404 body={"error":"volume was deleted","code":"volume_not_found"}`:       true,
		`begin intent: status=404 body={"error":"volume not found","code":"volume_not_found"}`:          true,
		`status=404 body={"error":"volume has no head","code":"volume_not_found"}`:                      false,
		`status=404 body={"error":"the pinned commit of this mount is gone","code":"volume_not_found"}`: false,
		`status=409 body={"error":"stale","code":"mount_fenced"}`:                                       false,
	} {
		if got := volumeDeleted(errors.New(msg)); got != want {
			t.Errorf("volumeDeleted(%s) = %v, want %v", msg, got, want)
		}
	}
}
