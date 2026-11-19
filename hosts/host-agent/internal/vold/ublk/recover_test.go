//go:build linux

package ublk

import (
	"errors"
	"strings"
	"testing"
	"time"
)

// infoSeq answers GetInfo with each state in turn, then the last one forever.
func infoSeq(states ...uint16) func(int) (DevInfo, error) {
	i := 0
	return func(int) (DevInfo, error) {
		s := states[i]
		if i < len(states)-1 {
			i++
		}
		return DevInfo{State: s, SrvPid: 4242}, nil
	}
}

func fastPoll(t *testing.T) {
	t.Helper()
	p, l := recoverPoll, recoverLogEvery
	recoverPoll, recoverLogEvery = time.Millisecond, 5*time.Millisecond
	t.Cleanup(func() { recoverPoll, recoverLogEvery = p, l })
}

// A device still LIVE because its previous server is still exiting is waited
// for, past the 10 s the recovery used to give it, until the kernel quiesces
// it.
func TestAwaitQuiescedWaitsForTheExitingServer(t *testing.T) {
	fastPoll(t)
	live := make([]uint16, 200)
	for i := range live {
		live[i] = StateLive
	}
	get := infoSeq(append(live, StateQuiesced)...)
	exiting := true
	alive := func(int32) bool { return exiting }
	info, err := awaitQuiesced(9, get, alive, time.Now().Add(time.Minute))
	if err != nil || info.State != StateQuiesced {
		t.Fatalf("awaitQuiesced = %+v, %v; want quiesced", info, err)
	}
}

// When the wait runs out the error says the device is not quiesced and
// whether its previous server is still there.
func TestAwaitQuiescedGivesUpAtTheDeadline(t *testing.T) {
	fastPoll(t)
	start := time.Now()
	_, err := awaitQuiesced(9, infoSeq(StateLive), func(int32) bool { return true }, time.Now().Add(30*time.Millisecond))
	if !errors.Is(err, ErrNotQuiesced) {
		t.Fatalf("err = %v, want ErrNotQuiesced", err)
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Fatalf("gave up after %v", took)
	}
	if want := "pid 4242 still running"; !strings.Contains(err.Error(), want) {
		t.Fatalf("err = %q, want it to name %q", err, want)
	}
}

// A dead device cannot be recovered; that is not a wait.
func TestAwaitQuiescedStopsOnADeadDevice(t *testing.T) {
	fastPoll(t)
	_, err := awaitQuiesced(9, infoSeq(StateLive, StateDead), func(int32) bool { return false }, time.Now().Add(time.Minute))
	if !errors.Is(err, ErrDeviceDead) {
		t.Fatalf("err = %v, want ErrDeviceDead", err)
	}
}

func TestAwaitQuiescedPassesGetInfoErrors(t *testing.T) {
	_, err := awaitQuiesced(9, func(int) (DevInfo, error) { return DevInfo{}, ErrNoDevice }, func(int32) bool { return false }, time.Now().Add(time.Minute))
	if !errors.Is(err, ErrNoDevice) {
		t.Fatalf("err = %v, want ErrNoDevice", err)
	}
}
