package main

// A control plane that is DOWN cannot report itself.
//
// Every alerting path lives on the CP node: alert-cron is a timer there, and
// #584's cp_sampler_stale reads a table the CP writes. A wedged CP is covered;
// a node that is GONE takes its own alarm with it. On 2026-08-08 the CP was
// unreachable for thirteen minutes and a customer reported it first.
//
// A host is a different machine that discovers this every few seconds when its
// command poll fails, so reporting from here is genuinely off-box.

import (
	"errors"
	"os"
	"strings"
	"testing"
	"time"
)

func TestCPDownAlertSurvivesTheNoiseFilter(t *testing.T) {
	// THE TRAP. obsFilterNoise drops any exception containing "connection
	// refused" or "context deadline exceeded" — exactly what a poll against a
	// dead CP returns. Passing the raw error through would ship an alert that
	// looks wired up and never fires.
	raw := errors.New(`Post "https://api.platinum.dev/internal/hosts/h/commands/poll": dial tcp 1.2.3.4:443: connect: connection refused`)
	if !obsIsNoise(raw.Error()) {
		t.Fatal("precondition failed: the raw poll error is expected to be filtered as noise")
	}
	synth := "control plane unreachable from this host for 300s"
	if obsIsNoise(synth) {
		t.Fatalf("the synthesized message is ALSO filtered — the alert would never reach the backend: %q", synth)
	}
}

func TestCPDownFiresOnceAndRearmsOnRecovery(t *testing.T) {
	// A flapping CP must not page per poll (~every few seconds), and a genuine
	// recurrence must still be news.
	noteCPReachable() // reset
	err := errors.New("dial tcp: i/o timeout")
	noteCPUnreachable(err) // first failure only starts the clock
	cpDownMu.Lock()
	cpDownSince = time.Now().Add(-cpUnreachableAlertAfter - time.Second)
	cpDownMu.Unlock()
	noteCPUnreachable(err)
	cpDownMu.Lock()
	firedOnce := cpDownFired
	cpDownMu.Unlock()
	if !firedOnce {
		t.Fatal("did not fire after exceeding the threshold")
	}
	noteCPUnreachable(err) // still down — must NOT re-fire
	noteCPReachable()
	cpDownMu.Lock()
	rearmed := !cpDownFired && cpDownSince.IsZero()
	cpDownMu.Unlock()
	if !rearmed {
		t.Fatal("recovery did not re-arm — a second outage would be silent")
	}
}

func TestCPDownDoesNotFireOnADeployBlip(t *testing.T) {
	// A blue-green swap is seconds and a host roll ~33s. Paging on those is how
	// a channel gets muted — and this one carries the outage nothing else sees.
	noteCPReachable()
	err := errors.New("dial tcp: i/o timeout")
	noteCPUnreachable(err)
	cpDownMu.Lock()
	cpDownSince = time.Now().Add(-40 * time.Second) // longer than a roll
	cpDownMu.Unlock()
	noteCPUnreachable(err)
	cpDownMu.Lock()
	fired := cpDownFired
	cpDownMu.Unlock()
	if fired {
		t.Fatal("fired on a blip shorter than the threshold")
	}
	if cpUnreachableAlertAfter < 2*time.Minute {
		t.Fatalf("threshold %s is short enough to fire on ordinary deploys", cpUnreachableAlertAfter)
	}
	noteCPReachable()
}

func TestSourceGuardRawErrorIsNotReported(t *testing.T) {
	// The behavioural test above cannot see which error object is handed to
	// captureErr. Assert the synthesized one is used and the cause is a tag.
	raw, err := osReadFile("observability.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(raw)
	i := strings.Index(src, "cp.unreachable.from.host")
	if i < 0 {
		t.Fatal("alert site not found")
	}
	window := src[cpMax0(i-500):i]
	if !strings.Contains(window, "fmt.Errorf(\"control plane unreachable") {
		t.Fatal("the raw poll error is being reported again — obsFilterNoise will silently drop it")
	}
}

func cpMax0(i int) int {
	if i < 0 {
		return 0
	}
	return i
}

func osReadFile(p string) ([]byte, error) { return os.ReadFile(p) }
