package main

// Tests for the host-agent error-tracking layer. Runs on linux (the whole
// cmd/host-agent package only compiles there — it uses linux-only syscalls).
// A capturing sentry Transport lets us assert exactly which events would leave
// the process without touching the network.

import (
	"context"
	"errors"
	"testing"
	"time"

	sentry "github.com/getsentry/sentry-go"
)

// captureTransport records every event the SDK decides to send (i.e. after
// BeforeSend has run), so a test can assert on what survived the noise filter.
type captureTransport struct{ events []*sentry.Event }

func (t *captureTransport) Configure(_ sentry.ClientOptions)        {}
func (t *captureTransport) SendEvent(e *sentry.Event)               { t.events = append(t.events, e) }
func (t *captureTransport) Flush(_ time.Duration) bool              { return true }
func (t *captureTransport) FlushWithContext(_ context.Context) bool { return true }
func (t *captureTransport) Close()                                  {}

// initWithCapture wires the real client options we ship (BeforeSend filter,
// tags) but swaps in the capturing transport. Returns the recorder.
func initWithCapture(t *testing.T) *captureTransport {
	t.Helper()
	tr := &captureTransport{}
	if err := sentry.Init(sentry.ClientOptions{
		Dsn:        "http://test@127.0.0.1/1",
		Release:    "host-agent@test",
		BeforeSend: obsFilterNoise,
		Transport:  tr,
	}); err != nil {
		t.Fatalf("sentry init: %v", err)
	}
	obsEnabled = true
	t.Cleanup(func() { obsEnabled = false })
	return tr
}

func TestObsIsNoise(t *testing.T) {
	noise := []string{
		"read tcp 1.2.3.4: connection refused",
		"context canceled",
		"context deadline exceeded",
		"write: broken pipe",
		"dial tcp: i/o timeout",
		"unexpected EOF",
		"lookup cp.internal: no such host",
		"use of closed network connection",
		"net/http: TLS handshake timeout",
		"read: connection reset by peer",
	}
	for _, s := range noise {
		if !obsIsNoise(s) {
			t.Errorf("expected %q to be classified as noise", s)
		}
	}
	real := []string{
		"nil pointer dereference",
		"cloud-hypervisor exited with status 1",
		"restore failed: snapshot shape mismatch",
		"",
	}
	for _, s := range real {
		if obsIsNoise(s) {
			t.Errorf("expected %q NOT to be noise", s)
		}
	}
}

func TestFilterDropsNoiseKeepsReal(t *testing.T) {
	tr := initWithCapture(t)

	captureErr(errors.New("dial 100.64.0.1:3000: connection refused"), "poll", nil)
	if got := len(tr.events); got != 0 {
		t.Fatalf("noise error should have been dropped, got %d events", got)
	}

	captureErr(errors.New("cloud-hypervisor start: exec format error"), "spawn", map[string]string{"sandbox": "sbx_1"})
	if got := len(tr.events); got != 1 {
		t.Fatalf("real error should have shipped, got %d events", got)
	}
	ev := tr.events[0]
	if ev.Tags["where"] != "spawn" || ev.Tags["sandbox"] != "sbx_1" {
		t.Errorf("expected where/sandbox tags, got %#v", ev.Tags)
	}
}

func TestCaptureErrIsNoopWhenDisabled(t *testing.T) {
	obsEnabled = false
	// Must not panic or ship anything when the layer is off.
	captureErr(errors.New("boom"), "x", nil)
	captureErr(nil, "x", nil) // nil error is always a no-op
}

func TestGuardReportsThenRepanics(t *testing.T) {
	tr := initWithCapture(t)

	repanicked := func() (rec any) {
		defer func() { rec = recover() }()
		func() {
			defer guard("test-goroutine")
			panic("kaboom in a goroutine")
		}()
		return nil
	}()

	if repanicked == nil {
		t.Fatal("guard must RE-PANIC to preserve crash semantics, but it swallowed the panic")
	}
	if len(tr.events) != 1 {
		t.Fatalf("guard should have reported exactly one event, got %d", len(tr.events))
	}
	ev := tr.events[0]
	if ev.Tags["goroutine"] != "test-goroutine" {
		t.Errorf("expected goroutine tag, got %#v", ev.Tags)
	}
	if ev.Level != sentry.LevelFatal {
		t.Errorf("expected fatal level, got %v", ev.Level)
	}
}

func TestGuardNoPanicIsClean(t *testing.T) {
	initWithCapture(t)
	// A deferred guard on a function that returns normally must do nothing.
	func() { defer guard("clean") }()
}
