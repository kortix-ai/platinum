package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A repository's build that fails, through the real handler: what the control
// plane, the journal and the alert are each told. Only podman is stood in for.
func TestFailedBuildReport(t *testing.T) {
	oldURL, oldHost, oldRoot := cpURL, hostID, dataRoot
	t.Cleanup(func() { cpURL, hostID, dataRoot = oldURL, oldHost, oldRoot })
	dataRoot = t.TempDir()
	registriesOnce.Do(func() {}) // it would write to this machine's /etc
	t.Setenv("PT_BUILD_ROOTLESS", "0")
	withBuildCacheDirs(t)
	t.Setenv("HOME", t.TempDir())
	previousSlice := useBuildSliceV.Swap(false)
	t.Cleanup(func() { useBuildSliceV.Store(previousSlice) })
	bin, says := t.TempDir(), filepath.Join(t.TempDir(), "says") // a build does not get this process's environment
	for name, script := range map[string]string{
		"podman": "[ \"$1\" = build ] || exit 0\ncat '" + says + "'\nexit 125\n",
		"sudo":   "exec \"$@\"\n",
	} {
		if err := os.WriteFile(filepath.Join(bin, name), []byte("#!/bin/sh\n"+script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	repo := filepath.Join(t.TempDir(), "source")
	for _, args := range [][]string{{"init", "-q", repo}, {"-C", repo, "add", "."}, {"-C", repo, "-c", "user.name=t", "-c", "user.email=t@t.test", "commit", "-qm", "x"}} {
		if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
		if args[0] == "init" {
			if err := os.WriteFile(filepath.Join(repo, "Dockerfile"), []byte("FROM scratch\nRUN make\n"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	completions := make(chan map[string]any, 1)
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/commands/complete") {
			var completed map[string]any
			_ = json.NewDecoder(r.Body).Decode(&completed)
			completions <- completed
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer cp.Close()
	cpURL, hostID = cp.URL, "host_synthetic"
	tr := initWithCapture(t)

	const step = "podman build: exit status 125"
	vars := map[string]string{"KEY": "alpha-diagnostics-777"}
	for _, c := range []struct {
		name, says string
		env        map[string]string
		reported   string
		paged      bool
	}{
		{"with variables", "ERROR: got alpha-diagnostics-777", vars, step, true},
		{"with variables, a full disk", "alpha-diagnostics-777: No space left on device", vars, step + " (disk full)", true},
		{"with variables, a failure that never pages", "ERROR: alpha-diagnostics-777: connection refused", vars, step, false},
		{"without variables", "ERROR: got alpha-diagnostics-777", nil, step + " — ERROR: got alpha-diagnostics-777", true},
		{"without variables, a full disk", "x: No space left on device", nil, step + " — x: No space left on device", true},
		{"without variables, a failure that never pages", "ERROR: x: connection refused", nil, step + " — ERROR: x: connection refused", false},
	} {
		t.Run(c.name, func(t *testing.T) {
			if err := os.WriteFile(says, []byte(c.says+"\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			raw, err := json.Marshal(map[string]any{"templateId": "tpl_report", "templateName": "report", "repo": repo, "buildEnv": c.env, "buildEnvKey": strings.Repeat("a", 32)})
			if err != nil {
				t.Fatal(err)
			}
			tr.events = nil
			journal := captureAlertLog(t, func() {
				handle(context.Background(), hostCommand{ID: "cmd_report", Op: "template.build_from_git", Payload: raw})
			})
			var completion map[string]any
			select {
			case completion = <-completions:
			case <-time.After(2 * time.Second):
				t.Fatal("command did not complete")
			}
			// The control plane gets the whole error and the output, always.
			if got, want := completion["errorMessage"], step+" — "+c.says; got != want {
				t.Fatalf("completion error %q, want %q", got, want)
			}
			result, _ := completion["result"].(map[string]any)
			if logs, _ := result["buildLogs"].(string); !strings.Contains(logs, c.says) {
				t.Fatalf("completion lost the build's output: %q", logs)
			}
			said := "host-command template.build_from_git failed: " + c.reported
			if !strings.Contains(journal, "err="+said+" commandId=cmd_report") {
				t.Fatalf("journal does not say %q:\n%s", said, journal)
			}
			if c.env != nil && strings.Contains(journal, "alpha") {
				t.Fatalf("a line of the output is in the journal:\n%s", journal)
			}
			if got := len(tr.events) == 1; got != c.paged {
				t.Fatalf("%d events, paged should be %v", len(tr.events), c.paged)
			}
			if c.paged && tr.events[0].Exception[0].Value != said {
				t.Fatalf("alert says %q, want %q", tr.events[0].Exception[0].Value, said)
			}
		})
	}
}
