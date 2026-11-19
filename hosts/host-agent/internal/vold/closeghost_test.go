//go:build linux

package vold

import (
	"context"
	"errors"
	"net"
	"net/http"
	"path/filepath"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold/ublk"
)

// serveTestMount serves m's daemon on a unix socket, as the host-agent reaches it.
func serveTestMount(t *testing.T, m *Mount) *Client {
	t.Helper()
	m.d.mounts[m.key()] = m
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: NewServer(m.d, ServerHooks{})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	return NewClient(sock)
}

// Prod 2026-10-29 (vm_01M644B02ZZ2BB5TNJZ88JYGGG and two more): a stop's
// close timed out in the host-agent while the device took over a minute to
// stop under a wedged VM. The daemon finished the close and retired the
// clean mount, but its answer had no one left to read it: the host-agent had
// already reported the mount unflushed, nothing ever reported it unmounted,
// and the row refused every new writer of the volume (volume_flushing). The
// daemon now tells the control plane itself; a caller that is still there
// gets the answer and reports it, so the daemon does not.
func TestCloseWhoseCallerGaveUpReportsTheMountsEnd(t *testing.T) {
	prev := stopDevice
	stopDevice = func(*ublk.Device) error { time.Sleep(400 * time.Millisecond); return nil }
	t.Cleanup(func() { stopDevice = prev })

	for _, gaveUp := range []bool{true, false} {
		m, _, _ := newFastMount(t, 4*BlockSize, false)
		cp := &stateCP{fastCP: *newFastCP()}
		m.d.cfg.CP = cp
		m.startLoop()
		m.dev = &ublk.Device{}
		c := serveTestMount(t, m)

		wait := 5 * time.Second
		if gaveUp {
			wait = 50 * time.Millisecond
		}
		ctx, cancel := context.WithTimeout(context.Background(), wait)
		cr, err := c.CloseFull(ctx, m.st.MountID, m.st.Generation, false, false, true)
		cancel()
		if gaveUp != (err != nil) {
			t.Fatalf("gaveUp=%v: close: %+v %v", gaveUp, cr, err)
		}
		// Past the device stop: the daemon no longer holds the mount.
		deadline := time.Now().Add(3 * time.Second)
		for {
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			_, err := c.Mount(ctx, m.st.MountID, m.st.Generation)
			cancel()
			if errors.Is(err, ErrNotFound) {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("gaveUp=%v: the closed clean mount was never retired: %v", gaveUp, err)
			}
			time.Sleep(20 * time.Millisecond)
		}
		if !gaveUp {
			if !cr.Flushed {
				t.Fatalf("close answered %+v, want flushed", cr)
			}
			time.Sleep(200 * time.Millisecond)
			cp.rmu.Lock()
			n := len(cp.got)
			cp.rmu.Unlock()
			if n != 0 {
				t.Fatalf("the daemon reported a close whose caller got the answer (%d reports): the caller reports it", n)
			}
			continue
		}
		got := cp.wait(t, 1)
		if len(got) != 1 || got[0].State != "unmounted" || got[0].Generation != 1 || got[0].DirtyBytes != 0 {
			t.Fatalf("reports after a close whose caller gave up = %+v, want one unmounted at generation 1", got)
		}
	}
}

// A closed mount whose volume was deleted while its commit retried: its data
// is dropped and the mount retired. The control plane is told it ended, and
// that the data did not land (failed, volume_deleted), never unmounted.
func TestClosedMountDroppedForADeletedVolumeReportsFailed(t *testing.T) {
	m, _, _ := newFastMount(t, 4*BlockSize, false)
	cp := &deletedVolumeCP{fastCP: *newFastCP()}
	m.d.cfg.CP = cp
	m.d.cfg.Alert = func(error, map[string]string) {}
	m.st.OrgID, m.st.VolumeID = "org", "vol_deleted"
	m.st.Policy.BackgroundMs = 20
	m.d.mounts[m.key()] = m
	if err := m.writeAt(context.Background(), []byte("never saved"), 5*UnitSize); err != nil {
		t.Fatal(err)
	}
	m.closed.Store(true)
	m.st.Closed = true
	m.startLoop()
	deadline := time.Now().Add(5 * time.Second)
	for {
		cp.mu.Lock()
		reports := append([]MountReport(nil), cp.reports...)
		cp.mu.Unlock()
		if len(reports) > 0 {
			last := reports[len(reports)-1]
			if last.State != "failed" || last.Code != VolumeDeletedCode || last.Error == "" {
				t.Fatalf("end report of a dropped mount = %+v, want failed/volume_deleted with why", last)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("a closed mount dropped for its deleted volume was retired without a report (%d submits)", cp.submits.Load())
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, ok := m.d.GetGen(m.st.MountID, m.st.Generation); ok {
		t.Fatal("the dropped mount is still held")
	}
}
