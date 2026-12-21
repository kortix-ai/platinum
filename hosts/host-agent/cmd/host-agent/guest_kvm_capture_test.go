package main

import (
	"errors"
	"strings"
	"testing"
	"time"
)

// With flags.guest_kvm a template capture loads the guest's kvm module and waits for it, so every restore of the
// capture has /dev/kvm when it starts. The step is the baseline's own, run with no fake root; with the flag off
// nothing is asked of the guest, and a step that fails never fails the capture.
func TestTemplateCaptureLoadsTheKVMModuleFirst(t *testing.T) {
	prevFlag, prevExec := guestKVM.Load(), templateCaptureKVMExec
	t.Cleanup(func() { guestKVM.Store(prevFlag); templateCaptureKVMExec = prevExec })
	var calls [][]string
	var gotTimeout time.Duration
	templateCaptureKVMExec = func(id string, cmd []string, timeout time.Duration) (any, error) {
		if id != "sbx_builder" {
			t.Fatalf("ran in %s, want the builder", id)
		}
		calls = append(calls, cmd)
		gotTimeout = timeout
		return map[string]any{"stdout": "kvm on: kvm_amd\n", "exit_code": 0}, nil
	}

	guestKVM.Store(false)
	templateCaptureKVM("sbx_builder", "stateful-tpl_x-vcpu8-ram16384")
	if len(calls) != 0 {
		t.Fatalf("flag off: the guest was asked %v", calls)
	}

	guestKVM.Store(true)
	templateCaptureKVM("sbx_builder", "stateful-tpl_x-vcpu8-ram16384")
	if len(calls) != 1 || len(calls[0]) != 3 || calls[0][0] != "sh" || calls[0][1] != "-c" {
		t.Fatalf("flag on: want one sh -c step, got %v", calls)
	}
	script := calls[0][2]
	if !strings.HasPrefix(script, "R=\n") || !strings.Contains(script, guestKVMScript()) || !strings.HasSuffix(script, "exit 0\n") {
		t.Fatalf("the capture must run the baseline's kvm step on the guest's own root:\n%s", script)
	}
	if gotTimeout != templateCaptureKVMTimeout {
		t.Fatalf("timeout %v, want %v", gotTimeout, templateCaptureKVMTimeout)
	}

	// A guest that does not answer is captured anyway.
	templateCaptureKVMExec = func(string, []string, time.Duration) (any, error) { return nil, errors.New("dial: no guest") }
	templateCaptureKVM("sbx_builder", "stateful-tpl_x")
}

// The step runs inside snapshotTemplate, before the template dir is cleared and before the guest is frozen and
// paused and its memory written: the builder's own baseline (markBootReady, in the background) can lose that race.
func TestSnapshotTemplateLoadsKVMBeforeTheCapture(t *testing.T) {
	body := funcBody(t, readSource(t, "snapshot.go"), "func snapshotTemplate(")
	kvm := strings.Index(body, "templateCaptureKVM(sandboxID, templateName)")
	for _, later := range []string{"os.RemoveAll(snapDir)", "prepTemplateGuest(sandboxID, keepPageCache)", "templateCaptureQuiesce(", `"pause"`, `"snapshot", "file://"+snapDir`} {
		at := strings.Index(body, later)
		if kvm < 0 || at < 0 || kvm > at {
			t.Fatalf("templateCaptureKVM (at %d) must come before %s (at %d)", kvm, later, at)
		}
	}
}
