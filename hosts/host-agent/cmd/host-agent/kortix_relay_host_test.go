//go:build !relayisolated

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"sync/atomic"
	"testing"
	"time"
)

// Uses the existing hot-pause hypervisor fixture, but real relay sockets and HTTP.
func TestKortixRelayHotPauseAndUntrackRevoke(t *testing.T) {
	rig := newHotRig(t)
	cancelled := make(chan struct{})
	id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		w.Write([]byte("sentinel"))
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		close(cancelled)
	})
	vmFixture := rig.vm(id)
	vmFixture.kortixRelayAdopted = true
	vmFixture.chState = "Running"
	if _, err := relayActivateRecovered(id); err != nil {
		t.Fatal(err)
	}
	resp, _ := relayPost(t, id, "/relay", "", "")
	if _, err := io.ReadFull(resp.Body, make([]byte, len("sentinel"))); err != nil {
		t.Fatal(err)
	}
	if err := hotPauseVM(id, "cmd_relay_hot", 30*time.Second, false, noRefusal); err != nil {
		t.Fatal(err)
	}
	if _, err := resp.Body.Read(make([]byte, 1)); err == nil {
		t.Fatal("hot pause left active relay open")
	}
	select {
	case <-cancelled:
	case <-time.After(3 * time.Second):
		t.Fatal("hot pause did not cancel upstream")
	}
	if _, err := kortixRelayBinding(id); err == nil {
		t.Fatal("hot pause verified as running")
	}
	if _, err := relayActivateRecovered(id); err == nil {
		t.Fatal("hot pause reactivated listener")
	}
	// A read-only binding command must not spill this hot pause.
	_, msg := kortixRelayBindingCommand(hostCommand{SandboxID: &id, Payload: []byte(`{"sandboxId":"sbx_A","activate":false}`)})
	if msg == "" || !isHotPaused(id) {
		t.Fatal("binding verification ended hot pause")
	}
	endHotEntryForRelayTest(id)
	_, fence := kortixRelayDispatch("sandbox.start", id, []byte(`{"sandboxId":"sbx_A"}`))
	vmsMu.Lock()
	vm := vms[id]
	vmsMu.Unlock()
	kortixRelayRunning(id, fence, vm)
	if _, err := kortixRelayBinding(id); err != nil {
		t.Fatal(err)
	}
	vmsMu.Lock()
	untrackVM(id)
	vmsMu.Unlock() // production lock order, not a shim
	if _, err := kortixRelayBinding(id); err == nil {
		t.Fatal("untracked VM retained binding")
	}
}

func endHotEntryForRelayTest(id string) {
	hotMu.Lock()
	if e := hotEntries[id]; e != nil && e.timer != nil {
		e.timer.Stop()
	}
	delete(hotEntries, id)
	hotMu.Unlock()
}

func TestKortixRelayRestoreNestedTeardownKeepsLatestOwner(t *testing.T) {
	id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) {})
	before, err := relayActivateRecovered(id)
	if err != nil {
		t.Fatal(err)
	}
	_, owner := kortixRelayDispatch("sandbox.restore", id, []byte(`{"sandboxId":"sbx_A"}`))
	// restoreVM begins with stopVM, including an actual untrack under vmsMu.
	// Empty device/process fields keep this synthetic VM's real teardown local.
	teardownVM(id, true)
	dir := jailDirFor(id)
	replacement := &vmEntry{jailDir: dir, epoch: bootEpochCounter.Add(1)}
	trackVM(id, replacement)
	kortixRelayRunning(id, owner, replacement)
	after, err := kortixRelayBinding(id)
	if err != nil {
		t.Fatalf("latest restore permanently locked out after nested teardown: %v", err)
	}
	if after.Generation == before.Generation {
		t.Fatal("restore reused authorization generation")
	}
}

func TestKortixRelayIndependentHotPauseCancelsLifecycleOwner(t *testing.T) {
	rig := newHotRig(t)
	id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) {})
	vm := rig.vm(id)
	_, owner := kortixRelayDispatch("sandbox.start", id, []byte(`{"sandboxId":"sbx_A"}`))
	if err := hotPauseVM(id, "cmd_independent_pause", 30*time.Second, false, noRefusal); err != nil {
		t.Fatal(err)
	}
	endHotEntryForRelayTest(id) // even after pause ends, the older start has no authority
	kortixRelayRunning(id, owner, vm)
	if _, err := kortixRelayBinding(id); err == nil {
		t.Fatal("stale start reenabled after independent hot pause")
	}
}

func TestKortixRelayHotSpillOwnership(t *testing.T) {
	for _, command := range []bool{false, true} {
		name := "autonomous_pause"
		if command {
			name = "restore_prerequisite"
		}
		t.Run(name, func(t *testing.T) {
			rig := newHotRig(t)
			id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) {})
			t.Cleanup(hotSendersWG.Wait) // finish report readers before relayFixture changes dataRoot
			rig.vm(id)
			if err := hotPauseVM(id, "cmd_kept_pause", 30*time.Second, false, noRefusal); err != nil {
				t.Fatal(err)
			}
			_, owner := kortixRelayDispatch("sandbox.restore", id, []byte(`{"sandboxId":"sbx_A"}`))
			oldStop := hotStop
			hotStop = func(sandbox, token string, keep bool) error {
				// Real nested untrack, exactly as pauseAndSave's stopVMKeepDisk does.
				vmsMu.Lock()
				untrackVM(sandbox)
				vmsMu.Unlock()
				return oldStop(sandbox, token, keep)
			}
			if command {
				if err := hotBeforeCommand("sandbox.restore", id, "cmd_restore"); err != nil {
					t.Fatal(err)
				}
			} else {
				if err := hotSpill(id, "independent pause timer"); err != nil {
					t.Fatal(err)
				}
			}
			replacement := &vmEntry{jailDir: jailDirFor(id), epoch: bootEpochCounter.Add(1)}
			trackVM(id, replacement)
			kortixRelayRunning(id, owner, replacement)
			_, err := kortixRelayBinding(id)
			if command && err != nil {
				t.Fatalf("prerequisite spill cancelled its restore: %v", err)
			}
			if !command && err == nil {
				t.Fatal("independent pause did not supersede pending restore")
			}
		})
	}
}

func TestKortixRelayCompletionConsumedAndDeathStaysRevoked(t *testing.T) {
	id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) {})
	_, owner := kortixRelayDispatch("sandbox.start", id, []byte(`{"sandboxId":"sbx_A"}`))
	vmsMu.Lock()
	vm := vms[id]
	vmsMu.Unlock()
	kortixRelayRunning(id, owner, vm)
	if _, err := kortixRelayBinding(id); err != nil {
		t.Fatal(err)
	}
	vmsMu.Lock()
	untrackVM(id)
	vmsMu.Unlock()
	trackVM(id, vm)
	kortixRelayRunning(id, owner, vm)
	if _, err := kortixRelayBinding(id); err == nil {
		t.Fatal("consumed completion resurrected a dead binding")
	}
}

func TestKortixRelayRunningAutomaticallyActivatesBeforeBindingRead(t *testing.T) {
	for _, hot := range []bool{false, true} {
		name := "cold_like"
		if hot {
			name = "hot_resume"
		}
		t.Run(name, func(t *testing.T) {
			rig := newHotRig(t)
			id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ready")) })
			vm := rig.vm(id)
			if hot {
				if err := hotPauseVM(id, "cmd_pause", 30*time.Second, false, noRefusal); err != nil {
					t.Fatal(err)
				}
			}
			_, owner := kortixRelayDispatch("sandbox.start", id, []byte(`{"sandboxId":"sbx_A"}`))
			markSandboxBusy(id)
			defer clearSandboxBusy(id)
			if hot {
				if _, ok, err := hotResume(id, nil); err != nil || !ok {
					t.Fatalf("hotResume: %v %v", ok, err)
				}
			}
			kortixRelayRunning(id, owner, vm)
			result, msg := kortixRelayBindingCommand(hostCommand{SandboxID: &id, Payload: []byte(`{"sandboxId":"sbx_A"}`)})
			if msg != "" || result == nil {
				t.Fatalf("successful running completion did not activate relay before read: %s", msg)
			}
			r, _ := relayPost(t, id, "/probe", "", "")
			body, err := io.ReadAll(r.Body)
			if err != nil || string(body) != "ready" {
				t.Fatalf("listener not ready: %q %v", body, err)
			}
		})
	}
}

func TestKortixRelayCPReadCannotActivate(t *testing.T) {
	id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) {})
	for _, payload := range []string{`{"sandboxId":"sbx_A"}`, `{"sandboxId":"sbx_A","activate":true}`} {
		if _, msg := kortixRelayBindingCommand(hostCommand{SandboxID: &id, Payload: []byte(payload)}); msg == "" {
			t.Fatal("CP read activated unknown binding")
		}
		kortixRelaysMu.Lock()
		_, exists := kortixRelays[id]
		kortixRelaysMu.Unlock()
		if exists {
			t.Fatal("CP read created relay state")
		}
	}
}

func TestKortixRelayRecoveryReconcileCannotReviveRevoked(t *testing.T) {
	rig := newHotRig(t)
	id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) {})
	vmsMu.Lock()
	vms["sbx_B"].kortixRelayAdopted = false
	vmsMu.Unlock()
	markSandboxBusy(id)
	kortixRelayReconcile()
	if _, err := kortixRelayBinding(id); err == nil {
		t.Fatal("busy recovered VM activated")
	}
	clearSandboxBusy(id)
	kortixRelayReconcile()
	b, err := kortixRelayBinding(id)
	if err != nil {
		t.Fatal(err)
	}
	if b.AgentInstanceID != agentInstanceID {
		t.Fatal("recovery reused another process identity")
	}
	kortixRelayRevoke(id)
	kortixRelayReconcile()
	if _, err := kortixRelayBinding(id); err == nil {
		t.Fatal("reconcile revived revoked listener")
	}
	// A tracked VM not adopted by recovery must wait for its lifecycle completion.
	vmsMu.Lock()
	vms["sbx_B"].kortixRelayAdopted = false
	vmsMu.Unlock()
	kortixRelayReconcile()
	if _, err := kortixRelayBinding("sbx_B"); err == nil {
		t.Fatal("reconcile activated uncompleted cold boot")
	}
	// Adopted hot-paused VMs cannot get listeners either.
	vm := rig.vm("sbx_B")
	vm.kortixRelayAdopted = true
	vm.chState = "Running"
	if err := hotPauseVM("sbx_B", "cmd_hot_recovery", 30*time.Second, false, noRefusal); err != nil {
		t.Fatal(err)
	}
	kortixRelayReconcile()
	if _, err := kortixRelayBinding("sbx_B"); err == nil {
		t.Fatal("reconcile activated hot pause")
	}
}

func TestKortixRelayRunningListenerFailureRemainsUnavailable(t *testing.T) {
	id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) {})
	vmsMu.Lock()
	vm := vms[id]
	vmsMu.Unlock()
	_, owner := kortixRelayDispatch("sandbox.start", id, []byte(`{"sandboxId":"sbx_A"}`))
	oldListen := kortixRelayListen
	kortixRelayListen = func(string, string) (net.Listener, error) { return nil, errors.New("synthetic listener failure") }
	defer func() { kortixRelayListen = oldListen }()
	markSandboxBusy(id)
	kortixRelayRunning(id, owner, vm) // no guest error/result is returned or mutated
	clearSandboxBusy(id)
	if _, err := kortixRelayBinding(id); err == nil {
		t.Fatal("failed listener reported capability ready")
	}
	kortixRelayListen = oldListen
	kortixRelayReconcile()
	kortixRelayRunning(id, owner, vm)
	if _, err := kortixRelayBinding(id); err == nil {
		t.Fatal("consumed completion or reconcile recreated failed lifecycle listener")
	}
}

func TestKortixRelayRunningActivationRechecksNewerOwner(t *testing.T) {
	id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) {})
	vmsMu.Lock()
	vm := vms[id]
	vmsMu.Unlock()
	_, owner := kortixRelayDispatch("sandbox.start", id, []byte(`{"sandboxId":"sbx_A"}`))
	oldListen := kortixRelayListen
	entered, release := make(chan struct{}), make(chan struct{})
	kortixRelayListen = func(network, path string) (net.Listener, error) {
		close(entered)
		<-release
		return net.Listen(network, path)
	}
	defer func() { kortixRelayListen = oldListen }()
	done := make(chan struct{})
	markSandboxBusy(id)
	go func() { kortixRelayRunning(id, owner, vm); close(done) }()
	<-entered
	kortixRelayDispatch("sandbox.stop", id, []byte(`{"sandboxId":"sbx_A"}`))
	close(release)
	<-done
	kortixRelayListen = oldListen
	clearSandboxBusy(id)
	if _, err := kortixRelayBinding(id); err == nil {
		t.Fatal("newer stop lost to late activation")
	}
	kortixRelayReconcile()
	if _, err := kortixRelayBinding(id); err == nil {
		t.Fatal("reconcile cleared newer owner revoke")
	}
}

func TestKortixRelayHotResumeHandlerReportsRunningAfterListenerSetup(t *testing.T) {
	for _, fail := range []bool{false, true} {
		name := "ready"
		if fail {
			name = "relay_unavailable_guest_running"
		}
		t.Run(name, func(t *testing.T) {
			rig := newHotRig(t)
			observed := make(chan error, 1)
			id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) {
				var c struct {
					Status string         `json:"status"`
					State  map[string]any `json:"sandboxStateUpdate"`
				}
				err := json.NewDecoder(r.Body).Decode(&c)
				if err == nil && (c.Status != "done" || c.State["state"] != "running") {
					err = fmt.Errorf("guest completion changed: %+v", c)
				}
				_, bindingErr := kortixRelayBinding("sbx_A")
				if err == nil && ((fail && bindingErr == nil) || (!fail && bindingErr != nil)) {
					err = fmt.Errorf("binding readiness at running completion: %v", bindingErr)
				}
				observed <- err
				w.Write([]byte(`{}`))
			})
			rig.vm(id)
			if err := hotPauseVM(id, "cmd_held", 30*time.Second, false, noRefusal); err != nil {
				t.Fatal(err)
			}
			capsDone := make(chan struct{})
			oldCaps := volBootCapsFn
			volBootCapsFn = func(string) ([]string, error) { defer close(capsDone); return nil, errors.New("synthetic no caps") }
			defer func() { <-capsDone; volBootCapsFn = oldCaps }()
			oldListen := kortixRelayListen
			entered, release := make(chan struct{}), make(chan struct{})
			kortixRelayListen = func(network, path string) (net.Listener, error) {
				close(entered)
				<-release
				if fail {
					return nil, errors.New("synthetic setup failure")
				}
				return net.Listen(network, path)
			}
			defer func() { kortixRelayListen = oldListen }()
			done := make(chan struct{})
			go func() {
				handle(context.Background(), hostCommand{ID: "cmd_relay_resume", Op: "sandbox.start", SandboxID: &id, Payload: []byte(`{"sandboxId":"sbx_A"}`)})
				close(done)
			}()
			<-entered
			select {
			case <-observed:
				t.Fatal("running completion posted before listener setup finished")
			case <-time.After(20 * time.Millisecond):
			}
			close(release)
			select {
			case <-done:
			case <-time.After(3 * time.Second):
				t.Fatal("handle did not complete")
			}
			if err := <-observed; err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestKortixRelayLatestCompletionWaitsForOldRecoveryActivation(t *testing.T) {
	id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) {})
	vmsMu.Lock()
	vm := vms[id]
	vmsMu.Unlock()
	oldListen := kortixRelayListen
	entered, release := make(chan struct{}), make(chan struct{})
	var listens atomic.Int32
	kortixRelayListen = func(network, path string) (net.Listener, error) {
		if listens.Add(1) == 1 {
			close(entered)
			<-release
		}
		return net.Listen(network, path)
	}
	defer func() { kortixRelayListen = oldListen }()
	recoveryDone := make(chan error, 1)
	go func() { _, err := kortixRelayActivate(id, 0, vm); recoveryDone <- err }()
	<-entered
	_, owner := kortixRelayDispatch("sandbox.start", id, []byte(`{"sandboxId":"sbx_A"}`))
	markSandboxBusy(id)
	defer clearSandboxBusy(id)
	runningDone := make(chan struct{})
	go func() { kortixRelayRunning(id, owner, vm); close(runningDone) }()
	select {
	case <-runningDone:
		t.Fatal("latest running completion did not wait for stale setup")
	case <-time.After(20 * time.Millisecond):
	}
	close(release)
	if err := <-recoveryDone; err == nil {
		t.Fatal("stale recovery activation survived newer dispatch")
	}
	select {
	case <-runningDone:
	case <-time.After(3 * time.Second):
		t.Fatal("latest lifecycle activation never finished")
	}
	if _, err := kortixRelayBinding(id); err != nil {
		t.Fatalf("latest listener missing: %v", err)
	}
	if listens.Load() != 2 {
		t.Fatalf("listen attempts=%d", listens.Load())
	}
}
