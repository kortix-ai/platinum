package main

// PT_SCOPE_BUS_PREWARM=1: the agent opens its PID 1 connection (chscope_native.go)
// before it reports ready, instead of inside the first burst that needs it.
//
// Every native admission (a create's gate, and a restore's under
// PT_RESTORE_PRELAUNCH) goes through ONE /run/systemd/private connection, one
// job at a time behind client.token, each bounded by 5 s
// (startNativeCreateGate). A new agent has no connection: the first admission
// dials, authenticates and subscribes while the others queue on the token.
//
// Prod us-east OVH host (WPFYQHQA), 2026-12-26 06:24:31Z and 06:30:15Z, the
// first bench burst after an agent restart: 9 restores arrived in the same
// millisecond and the connection was not set up when the first admission's 5 s
// ran out. No native scope was started; every admission queued behind the token
// ran out with it, and all 25 (then 24) fell back to systemd-run at 5.0 s
// ("native RESTORE scope unavailable, using systemd-run: context deadline
// exceeded" and the read/dial i/o timeouts of the same deadline): restoreClone
// launch=5033-5079 ms, 5771 ms p50 per sandbox on that host against 703 ms on
// the other host of the same burst. PID 1 started each fallback's scope ~30 ms
// after it asked. The third restart's burst (06:35:58) differed only in its
// first restore arriving 110 ms before the rest: the connection was set up in
// 24 ms and all 26 were admitted natively, as were the 103 restores of the
// four bursts in between, each on an already open connection (0 fallbacks).
//
// So with the flag the agent opens and subscribes the connection while it is
// idle, before POST /state ready (main.go), each attempt bounded by
// scopeBusOpenTimeout. A keeper then tends it every scopeBusKeepEvery, only
// when no admission holds the token: it drops the unit signals PID 1 sends
// every private connection (an idle subscribed connection otherwise parks one
// goroutine per signal past the channel's 128 until the next admission), and
// reopens a connection PID 1 dropped (a daemon-reexec), so no burst pays the
// setup. A failed open changes nothing else: an admission opens the connection
// itself, as without the flag, and systemd-run stays the fallback.

import (
	"context"
	"log"
	"os"
	"time"
)

const (
	scopeBusOpenTimeout  = 2 * time.Second
	scopeBusOpenAttempts = 2
	scopeBusKeepEvery    = 30 * time.Second
)

// scopeBusPrewarmEnabled: PT_SCOPE_BUS_PREWARM=1 in host.env. Off by default.
func scopeBusPrewarmEnabled() bool { return os.Getenv("PT_SCOPE_BUS_PREWARM") == "1" }

// prewarmScopeBus is main's step before the agent reports ready: with the flag,
// and on a host whose launches are admitted natively at all, open client (main:
// createScopeBus) now, at most scopeBusOpenAttempts x scopeBusOpenTimeout, and
// keep it open until ctx ends.
func prewarmScopeBus(ctx context.Context, client *nativeScopeClient) {
	if !scopeBusPrewarmEnabled() {
		return
	}
	if !chPrelaunchEnabled() || !useSystemdRun() {
		log.Printf("[host-agent] native scope bus: not opened at start (PT_SCOPE_BUS_PREWARM=1, but no native admission here: prelaunch=%v pt-vms.slice=%v)",
			chPrelaunchEnabled(), useSystemdRun())
		return
	}
	_ = openScopeBusAtStart(client, scopeBusOpenAttempts, scopeBusOpenTimeout)
	go func() {
		defer guard("scopeBusKeeper")
		keepScopeBus(ctx, client, scopeBusKeepEvery, scopeBusOpenTimeout)
	}()
}

// openScopeBusAtStart opens client's connection, retrying up to attempts times,
// each bounded by timeout.
func openScopeBusAtStart(client *nativeScopeClient, attempts int, timeout time.Duration) error {
	var err error
	for i := 1; i <= attempts; i++ {
		start := time.Now()
		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		err = client.open(ctx)
		cancel()
		if err == nil {
			log.Printf("[host-agent] native scope bus: opened before ready in %dms (attempt %d, PT_SCOPE_BUS_PREWARM)", time.Since(start).Milliseconds(), i)
			return nil
		}
		log.Printf("[host-agent] native scope bus: open attempt %d of %d failed after %dms: %v", i, attempts, time.Since(start).Milliseconds(), err)
	}
	log.Printf("[host-agent] native scope bus: not open at start; the first admission opens it (systemd-run stays the fallback)")
	return err
}

// open takes the token, opens the connection unless a live one is held, and
// drops queued signals.
func (client *nativeScopeClient) open(ctx context.Context) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-client.token:
	}
	defer func() { client.token <- struct{}{} }()
	if _, err := client.connectLocked(ctx); err != nil {
		return err
	}
	client.drainLocked()
	return nil
}

// tend is one keeper pass, taken only when no admission holds the token
// (busy=true otherwise): drop queued signals, reopen a dropped connection
// within timeout. reopened says it dialed and succeeded.
func (client *nativeScopeClient) tend(timeout time.Duration) (busy, reopened bool, err error) {
	select {
	case <-client.token:
	default:
		return true, false, nil
	}
	defer func() { client.token <- struct{}{} }()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	dialed, err := client.connectLocked(ctx)
	if err != nil {
		return false, false, err
	}
	client.drainLocked()
	return false, dialed, nil
}

// keepScopeBus tends client every `every` until ctx ends.
func keepScopeBus(ctx context.Context, client *nativeScopeClient, every, timeout time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	failing := false
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		busy, reopened, err := client.tend(timeout)
		switch {
		case busy: // an admission holds the bus; it opens a dead one itself
		case err != nil && !failing:
			failing = true
			log.Printf("[host-agent] native scope bus: reopen failed: %v (retried every %s; an admission opens it itself, systemd-run stays the fallback)", err, every)
		case err == nil && reopened:
			failing = false
			log.Printf("[host-agent] native scope bus: reopened by the keeper")
		case err == nil:
			failing = false
		}
	}
}
