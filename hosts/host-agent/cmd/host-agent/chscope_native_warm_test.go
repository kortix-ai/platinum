package main

import (
	"bufio"
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/godbus/dbus/v5"
)

// fakePID1 answers the private-bus protocol the native admission speaks:
// EXTERNAL auth, Subscribe, and StartTransientUnit with its JobRemoved signal.
// While stallSetup is set, a connection it accepts is never answered: the
// prod observation of 2026-12-26 (chscope_native_warm.go), a connection set
// up inside the first burst after a restart got no answer within the 5 s
// admission deadline, while admissions on an open connection were served.
type fakePID1 struct {
	path       string
	ln         net.Listener
	stallSetup atomic.Bool
	accepted   atomic.Int32
	admitted   atomic.Int32
	mu         sync.Mutex
	conns      []*fakePID1Conn
}

type fakePID1Conn struct {
	c   net.Conn
	wmu sync.Mutex
}

func (c *fakePID1Conn) send(m *dbus.Message) error {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	return m.EncodeTo(c.c, binary.LittleEndian)
}

func newFakePID1(t *testing.T) *fakePID1 {
	t.Helper()
	f := &fakePID1{path: filepath.Join(t.TempDir(), "private")}
	ln, err := net.Listen("unix", f.path)
	if err != nil {
		t.Fatal(err)
	}
	f.ln = ln
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			f.accepted.Add(1)
			fc := &fakePID1Conn{c: c}
			f.mu.Lock()
			f.conns = append(f.conns, fc)
			f.mu.Unlock()
			go f.serve(fc, f.stallSetup.Load())
		}
	}()
	t.Cleanup(func() {
		ln.Close()
		f.dropAll()
	})
	return f
}

// dropAll closes every connection, as PID 1 does on a daemon-reexec.
func (f *fakePID1) dropAll() {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.conns {
		c.c.Close()
	}
	f.conns = nil
}

// signalAll sends n unit signals (not JobRemoved) to every connection: what PID 1
// sends every private connection whether or not an admission waits.
func (f *fakePID1) signalAll(t *testing.T, n int) {
	t.Helper()
	f.mu.Lock()
	conns := append([]*fakePID1Conn(nil), f.conns...)
	f.mu.Unlock()
	for _, c := range conns {
		for i := 0; i < n; i++ {
			if err := c.send(fakeSignal("UnitNew", []any{fmt.Sprintf("u%d.service", i), dbus.ObjectPath("/org/freedesktop/systemd1/unit/u")})); err != nil {
				t.Fatal(err)
			}
		}
	}
}

func fakeSignal(member string, body []any) *dbus.Message {
	return &dbus.Message{Type: dbus.TypeSignal, Headers: map[dbus.HeaderField]dbus.Variant{
		dbus.FieldPath:      dbus.MakeVariant(scopeManagerPath),
		dbus.FieldInterface: dbus.MakeVariant("org.freedesktop.systemd1.Manager"),
		dbus.FieldMember:    dbus.MakeVariant(member),
		dbus.FieldSignature: dbus.MakeVariant(dbus.SignatureOf(body...)),
	}, Body: body}
}

func (f *fakePID1) serve(c *fakePID1Conn, stall bool) {
	defer c.c.Close()
	r := bufio.NewReader(c.c)
	if stall {
		io.Copy(io.Discard, r) // accepted, never answered, until the client gives up
		return
	}
	if _, err := r.ReadByte(); err != nil {
		return
	}
	for begun := false; !begun; {
		line, err := r.ReadString('\n')
		if err != nil {
			return
		}
		switch {
		case line == "AUTH\r\n":
			io.WriteString(c.c, "REJECTED EXTERNAL\r\n")
		case strings.HasPrefix(line, "AUTH EXTERNAL"):
			io.WriteString(c.c, "DATA\r\n")
		case strings.HasPrefix(line, "DATA"):
			io.WriteString(c.c, "OK 0123456789abcdef0123456789abcdef\r\n")
		case strings.HasPrefix(line, "NEGOTIATE_UNIX_FD"):
			io.WriteString(c.c, "ERROR unsupported\r\n")
		case line == "BEGIN\r\n":
			begun = true
		default:
			return
		}
	}
	jobs := 0
	for {
		m, err := dbus.DecodeMessage(r)
		if err != nil {
			return
		}
		if m.Type != dbus.TypeMethodCall {
			continue
		}
		reply := &dbus.Message{Type: dbus.TypeMethodReply, Headers: map[dbus.HeaderField]dbus.Variant{
			dbus.FieldReplySerial: dbus.MakeVariant(m.Serial()),
		}}
		member, _ := m.Headers[dbus.FieldMember].Value().(string)
		switch member {
		case "Subscribe":
			if c.send(reply) != nil {
				return
			}
		case "StartTransientUnit":
			unit, _ := m.Body[0].(string)
			jobs++
			job := dbus.ObjectPath(fmt.Sprintf("/org/freedesktop/systemd1/job/%d", jobs))
			reply.Body = []any{job}
			reply.Headers[dbus.FieldSignature] = dbus.MakeVariant(dbus.SignatureOf(job))
			if c.send(reply) != nil || c.send(fakeSignal("JobRemoved", []any{uint32(jobs), job, unit, "done"})) != nil {
				return
			}
			f.admitted.Add(1)
		default:
			return
		}
	}
}

// fakeScopeClient is a nativeScopeClient on f, its pids taken as contained.
func fakeScopeClient(f *fakePID1) *nativeScopeClient {
	c := newNativeScopeClient()
	c.dial = func(ctx context.Context) (*nativeScopeConnection, error) { return dialCreateScopeBus(ctx, f.path) }
	c.verify = func(int, string) error { return nil }
	return c
}

// withNativeAdmissionHost sets the host state prewarmScopeBus reads: the flag,
// prelaunch on (PT_CH_PRELAUNCH unset) and pt-vms.slice loaded.
func withNativeAdmissionHost(t *testing.T, prewarm string) {
	t.Helper()
	t.Setenv("PT_SCOPE_BUS_PREWARM", prewarm)
	t.Setenv("PT_CH_PRELAUNCH", "")
	was := useSystemdRunV.Load()
	useSystemdRunV.Store(true)
	t.Cleanup(func() { useSystemdRunV.Store(was) })
}

// firstBurst is the first burst after a restart: n admissions at once, each
// bounded by deadline (startNativeCreateGate's 5 s at test scale), while
// setup of a new connection goes unanswered. It returns the failures.
func firstBurst(f *fakePID1, client *nativeScopeClient, n int, deadline time.Duration) []error {
	f.stallSetup.Store(true)
	defer f.stallSetup.Store(false)
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(context.Background(), deadline)
			defer cancel()
			errs[i] = client.admit(ctx, fmt.Sprintf("pt-vm-sbx_%02d-1.scope", i), os.Getpid(), 1, 1, 512)
		}(i)
	}
	wg.Wait()
	var failed []error
	for _, err := range errs {
		if err != nil {
			failed = append(failed, err)
		}
	}
	return failed
}

// The incident, end to end: an agent that starts with PT_SCOPE_BUS_PREWARM=1
// opens its PID 1 connection before it reports ready, so the first burst of 25
// admissions finds it open and none waits on a setup PID 1 does not answer.
func TestScopeBusPrewarmFirstBurstAfterRestartNeverWaitsOnSetup(t *testing.T) {
	withNativeAdmissionHost(t, "1")
	f := newFakePID1(t)
	client := fakeScopeClient(f)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	prewarmScopeBus(ctx, client) // main.go, before POST /state ready
	if got := f.accepted.Load(); got != 1 {
		t.Fatalf("connections opened before ready = %d, want 1: the agent must open its PID 1 connection at start", got)
	}
	failed := firstBurst(f, client, 25, 400*time.Millisecond)
	if len(failed) > 0 {
		t.Fatalf("%d of 25 admissions of the first burst failed (first: %v): each would fall back to systemd-run after its whole deadline",
			len(failed), failed[0])
	}
	if got := f.admitted.Load(); got != 25 {
		t.Fatalf("PID 1 admitted %d scopes, want 25", got)
	}
	if got := f.accepted.Load(); got != 1 {
		t.Fatalf("connections opened = %d, want 1: the burst must not set one up", got)
	}
}

// What 2026-12-26 looked like, and what an agent without the flag still does:
// the first admission sets the connection up inside the burst, every admission
// queued behind its token runs out of time with it, none is admitted natively.
func TestScopeBusWithoutPrewarmTheFirstBurstWaitsOutItsDeadline(t *testing.T) {
	withNativeAdmissionHost(t, "")
	f := newFakePID1(t)
	client := fakeScopeClient(f)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	prewarmScopeBus(ctx, client)
	if got := f.accepted.Load(); got != 0 {
		t.Fatalf("PT_SCOPE_BUS_PREWARM unset opened %d connections at start: it is off by default", got)
	}
	start := time.Now()
	failed := firstBurst(f, client, 25, 300*time.Millisecond)
	if len(failed) != 25 {
		t.Fatalf("%d of 25 admissions failed, want all 25 behind the unanswered setup", len(failed))
	}
	if el := time.Since(start); el < 300*time.Millisecond || el > 3*time.Second {
		t.Fatalf("the burst ended after %s, want its whole 300 ms deadline and no more than a few", el)
	}
	if got := f.admitted.Load(); got != 0 {
		t.Fatalf("PID 1 admitted %d scopes, want 0", got)
	}
}

// A host with no native admission (PT_CH_PRELAUNCH=0, or no pt-vms.slice)
// opens nothing, the flag notwithstanding.
func TestScopeBusPrewarmSkipsAHostWithoutNativeAdmission(t *testing.T) {
	f := newFakePID1(t)
	for _, tc := range []struct {
		name      string
		prelaunch string
		slice     bool
	}{{"prelaunch off", "0", true}, {"no vm slice", "", false}} {
		t.Run(tc.name, func(t *testing.T) {
			withNativeAdmissionHost(t, "1")
			t.Setenv("PT_CH_PRELAUNCH", tc.prelaunch)
			useSystemdRunV.Store(tc.slice)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			prewarmScopeBus(ctx, fakeScopeClient(f))
			if got := f.accepted.Load(); got != 0 {
				t.Fatalf("opened %d connections on a host that admits nothing natively", got)
			}
		})
	}
}

// PID 1 that never answers costs the start at most attempts x timeout, leaves
// no half-open connection, and the token is free for the first admission.
func TestScopeBusPrewarmIsBoundedWhenPID1DoesNotAnswer(t *testing.T) {
	f := newFakePID1(t)
	f.stallSetup.Store(true)
	client := fakeScopeClient(f)
	start := time.Now()
	err := openScopeBusAtStart(client, 2, 60*time.Millisecond)
	el := time.Since(start)
	if err == nil {
		t.Fatal("an unanswered setup reported the connection open")
	}
	if el > time.Second {
		t.Fatalf("2 attempts of 60 ms took %s", el)
	}
	if got := f.accepted.Load(); got != 2 {
		t.Fatalf("attempts = %d, want 2", got)
	}
	if client.bus != nil {
		t.Fatal("a failed setup left a connection in the client")
	}
	select {
	case <-client.token:
		client.token <- struct{}{}
	default:
		t.Fatal("the token was not returned")
	}
	f.stallSetup.Store(false)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := client.admit(ctx, "pt-vm-sbx_after-1.scope", os.Getpid(), 1, 1, 512); err != nil {
		t.Fatalf("the first admission after a failed prewarm: %v", err)
	}
}

// The keeper empties what PID 1 sent an idle connection (no goroutine left per
// signal past the channel's 128), reopens a dropped connection, and never
// touches the bus while an admission holds the token.
func TestScopeBusKeeperDrainsIdleSignalsAndReopensADroppedConnection(t *testing.T) {
	f := newFakePID1(t)
	client := fakeScopeClient(f)
	if err := openScopeBusAtStart(client, 1, time.Second); err != nil {
		t.Fatal(err)
	}
	base := runtime.NumGoroutine()
	f.signalAll(t, 600)
	waitScopeBus(t, func() bool { return runtime.NumGoroutine() > base+400 }, "the idle connection to park its overflow signals")
	busy, reopened, err := client.tend(time.Second)
	if busy || reopened || err != nil {
		t.Fatalf("tend on an open idle connection = busy %v reopened %v err %v", busy, reopened, err)
	}
	waitScopeBus(t, func() bool {
		client.tend(time.Second)
		return runtime.NumGoroutine() < base+50 // 472 parked before the drain
	}, "the parked signals to be drained")

	f.dropAll() // PID 1 re-executed: every private connection closed
	waitScopeBus(t, func() bool { return !client.bus.conn.Connected() }, "the client to see the drop")
	busy, reopened, err = client.tend(time.Second)
	if busy || !reopened || err != nil {
		t.Fatalf("tend on a dropped connection = busy %v reopened %v err %v, want reopened", busy, reopened, err)
	}
	if got := f.accepted.Load(); got != 2 {
		t.Fatalf("connections = %d, want 2 (the reopen)", got)
	}

	<-client.token // an admission in flight
	busy, _, _ = client.tend(time.Second)
	client.token <- struct{}{}
	if !busy {
		t.Fatal("the keeper took the bus while an admission held the token")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := client.admit(ctx, "pt-vm-sbx_kept-1.scope", os.Getpid(), 1, 1, 512); err != nil {
		t.Fatalf("admission on the kept connection: %v", err)
	}
}

func TestScopeBusKeeperStopsWithItsContext(t *testing.T) {
	f := newFakePID1(t)
	client := fakeScopeClient(f)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { keepScopeBus(ctx, client, 5*time.Millisecond, 50*time.Millisecond); close(done) }()
	waitScopeBus(t, func() bool { return f.accepted.Load() >= 1 }, "the keeper to open the connection")
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("the keeper outlived its context")
	}
	<-client.token
	open := client.bus != nil && client.bus.conn.Connected()
	client.token <- struct{}{}
	if !open {
		t.Fatal("the keeper did not leave its connection open")
	}
}

func waitScopeBus(t *testing.T, ok func() bool, what string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// main opens the bus before it reports ready, so the scheduler's first burst
// after a restart finds it open.
func TestScopeBusPrewarmRunsBeforeTheAgentReportsReady(t *testing.T) {
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(b)
	warm := strings.Index(s, "\tprewarmScopeBus(ctx, createScopeBus)\n")
	ready := strings.Index(s, "\tif err := runSelfTestAndMarkReady(); err != nil {")
	poll := strings.Index(s, "\tpollLoop(ctx)\n")
	if warm < 0 || ready < 0 || poll < 0 || !(warm < ready && ready < poll) {
		t.Fatalf("main must call prewarmScopeBus before runSelfTestAndMarkReady and the poll loop (offsets %d, %d, %d)", warm, ready, poll)
	}
}
