//go:build linux

package main

// A host command acts on exactly the host and the sandbox it was addressed to
// (security review, host-agent defence in depth).
//
// The control plane addresses every host_commands row twice: the row's own
// host_id and sandbox_id, and the sandboxId inside its payload. sandbox.delete
// already refused a payload that disagreed with its row or was not one
// identifier. sandbox.exec and sandbox.delete_dir trusted the payload alone,
// and handle() never looked at host_id. Each test below was RED on that code:
//
//   - an exec whose row names one sandbox ran in another's guest, and a
//     payload id of "sbx_x/../sbx_victim" walked into the victim's jail;
//   - a delete_dir with an empty id removed <dataRoot>/vms, every sandbox on
//     the host, and ".." removed the data root itself;
//   - a row addressed to another host ran here.

import (
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestSandboxExecRunsOnlyInTheSandboxItsRowNames(t *testing.T) {
	var mu sync.Mutex
	var reached []string
	fakeGuest(t, "sbx_victim", func(req map[string]json.RawMessage, c net.Conn) {
		mu.Lock()
		reached = append(reached, string(req["cmd"]))
		mu.Unlock()
		_ = writeJSON(c, guestResp{OK: true, Stdout: "ran"})
	})
	completions := handlerTestCP(t)
	victim, caller := "sbx_victim", "sbx_caller"
	for _, tc := range []struct {
		name     string
		envelope *string
		payload  string
	}{
		{"payload names another sandbox", &caller, `{"sandboxId":"sbx_victim","cmd":["id"]}`},
		{"payload walks out of its own jail", nil, `{"sandboxId":"sbx_x/../sbx_victim","cmd":["id"]}`},
		{"payload walks out of the row's jail", &caller, `{"sandboxId":"sbx_caller/../sbx_victim","cmd":["id"]}`},
		{"no payload id", &victim, `{"cmd":["id"]}`},
	} {
		before := len(completions())
		runHandlerWithin(t, 15*time.Second, hostCommand{ID: "cmd_exec_" + tc.name, SandboxID: tc.envelope, Op: "sandbox.exec", Payload: json.RawMessage(tc.payload)})
		mu.Lock()
		n := len(reached)
		mu.Unlock()
		if n != 0 {
			t.Fatalf("%s: the command ran in sbx_victim's guest", tc.name)
		}
		got := completions()
		if len(got) != before+1 || got[before]["status"] == "done" || got[before]["errorMessage"] != "sandbox.exec invalid target identity" {
			t.Fatalf("%s: want a refusal, got %#v", tc.name, got[before:])
		}
	}
	// The command the control plane actually sends still runs.
	runHandlerWithin(t, 15*time.Second, hostCommand{ID: "cmd_exec_ok", SandboxID: &victim, Op: "sandbox.exec",
		Payload: json.RawMessage(`{"sandboxId":"sbx_victim","vsockCid":7,"cmd":["id"],"timeoutMs":5000}`)})
	mu.Lock()
	defer mu.Unlock()
	if len(reached) != 1 {
		t.Fatalf("a well-addressed exec did not reach its guest: %v", reached)
	}
	if got := completions(); got[len(got)-1]["status"] != "done" {
		t.Fatalf("a well-addressed exec failed: %#v", got[len(got)-1])
	}
}

// A queued exec holds the guest to what one reply carries, and a command that
// printed more is a finished command whose result says so, not a failed one.
func TestSandboxExecCapsWhatTheGuestKeeps(t *testing.T) {
	limits, answers := make(chan string, 1), make(chan bool, 1)
	fakeGuest(t, "sbx_loud", func(req map[string]json.RawMessage, c net.Conn) {
		limits <- string(req["max_output_bytes"])
		tooLarge := <-answers
		_ = writeJSON(c, guestResp{OK: !tooLarge, Stdout: "ran", OutputTooLarge: tooLarge})
	})
	completions := handlerTestCP(t)
	id := "sbx_loud"
	for _, tooLarge := range []bool{false, true} {
		answers <- tooLarge
		runHandlerWithin(t, 15*time.Second, hostCommand{ID: "cmd_loud", SandboxID: &id, Op: "sandbox.exec",
			Payload: json.RawMessage(`{"sandboxId":"sbx_loud","cmd":["yes"],"timeoutMs":5000}`)})
		limit, all := <-limits, completions()
		got := all[len(all)-1]
		result, _ := got["result"].(map[string]any)
		if said, _ := result["output_too_large"].(bool); limit != "16777216" || got["status"] != "done" || said != tooLarge {
			t.Fatalf("too large %v: the guest was given %q, and the completion is %#v", tooLarge, limit, got)
		}
	}
}

// deleteDirFixture lays out a host data root with one migrated-away sandbox
// whose cleanup is due, a second sandbox, and a template.
func deleteDirFixture(t *testing.T) (root, gone, kept, tpl string) {
	t.Helper()
	root = withSweepTestDataRoot(t)
	past := time.Now().Add(-time.Hour)
	for _, id := range []string{"sbx_migrated", "sbx_kept"} {
		jail := sweepTestJail(t, id)
		rootfs := filepath.Join(jail, "rootfs.ext4")
		if err := os.WriteFile(rootfs, []byte(id), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(rootfs, past, past); err != nil {
			t.Fatal(err)
		}
	}
	tpl = filepath.Join(root, "templates", "tpl_x")
	if err := os.MkdirAll(tpl, 0o755); err != nil {
		t.Fatal(err)
	}
	return root, filepath.Join(root, "vms", "sbx_migrated"), filepath.Join(root, "vms", "sbx_kept"), tpl
}

func TestDeleteDirRemovesOnlyTheOneSandboxDirItWasSentFor(t *testing.T) {
	notAfter := jsonInt(time.Now().UnixMilli())
	migrated := "sbx_migrated"
	for _, tc := range []struct {
		name     string
		envelope *string
		id       string
	}{
		{"empty id (was: every sandbox on the host)", nil, ""},
		{"empty id under a row", &migrated, ""},
		{"parent (was: the whole data root)", nil, ".."},
		{"walks into the templates", nil, "../templates"},
		{"walks out of a sandbox dir", nil, "sbx_migrated/.."},
		{"another sandbox than the row's", &migrated, "sbx_kept"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root, gone, kept, tpl := deleteDirFixture(t)
			completions := handlerTestCP(t)
			payload := `{"sandboxId":` + jsonString(tc.id) + `,"notAfterMs":` + notAfter + `}`
			runHandlerWithin(t, 10*time.Second, hostCommand{ID: "cmd_delete_dir_bad", SandboxID: tc.envelope, Op: "sandbox.delete_dir", Payload: json.RawMessage(payload)})
			for _, p := range []string{root, gone, kept, tpl} {
				assertSweepTestExists(t, p, true)
			}
			got := completions()
			if len(got) != 1 || got[0]["status"] == "done" || got[0]["errorMessage"] != "sandbox.delete_dir invalid target identity" {
				t.Fatalf("want a refusal, got %#v", got)
			}
		})
	}
	// The cleanup migration.ts actually enqueues still removes its one dir.
	_, gone, kept, tpl := deleteDirFixture(t)
	handlerTestCP(t)
	runHandlerWithin(t, 10*time.Second, hostCommand{ID: "cmd_delete_dir_ok", SandboxID: &migrated, Op: "sandbox.delete_dir",
		Payload: json.RawMessage(`{"sandboxId":"sbx_migrated","notAfterMs":` + notAfter + `,"expectedCaptureToken":""}`)})
	assertSweepTestExists(t, gone, false)
	assertSweepTestExists(t, kept, true)
	assertSweepTestExists(t, tpl, true)
}

func TestACommandAddressedToAnotherHostDoesNotRunHere(t *testing.T) {
	_, gone, _, _ := deleteDirFixture(t)
	completions := handlerTestCP(t) // this agent is host_snapshot_handlers
	migrated := "sbx_migrated"
	cmd := hostCommand{ID: "cmd_elsewhere", HostID: "host_somewhere_else", SandboxID: &migrated, Op: "sandbox.delete_dir",
		Payload: json.RawMessage(`{"sandboxId":"sbx_migrated","notAfterMs":` + jsonInt(time.Now().UnixMilli()) + `}`)}
	runHandlerWithin(t, 10*time.Second, cmd)
	assertSweepTestExists(t, gone, true)
	for _, c := range completions() {
		if c["status"] == "done" {
			t.Fatalf("a command for another host completed here: %#v", c)
		}
	}
	// Addressed here, it runs. A row without host_id (no control plane sends
	// one: host_id is NOT NULL and the claim returns every column) is not
	// refused either, so nothing legitimate can be turned away by this check.
	cmd.HostID = hostID
	runHandlerWithin(t, 10*time.Second, cmd)
	assertSweepTestExists(t, gone, false)
	_, gone, _, _ = deleteDirFixture(t)
	handlerTestCP(t)
	cmd.HostID = ""
	runHandlerWithin(t, 10*time.Second, cmd)
	assertSweepTestExists(t, gone, false)
}

func jsonString(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
