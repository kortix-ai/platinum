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

// Exercise the real dispatch -> git subprocess -> alert -> completion boundary.
// A missing ref and a missing repo both exit 128; neither is a fixed verdict.
func TestGitFailureReasonAtCommandBoundary(t *testing.T) {
	oldURL, oldHost, oldRoot := cpURL, hostID, dataRoot
	t.Cleanup(func() { cpURL, hostID, dataRoot = oldURL, oldHost, oldRoot })
	dataRoot = t.TempDir()
	t.Setenv("PT_BUILD_ROOTLESS", "0")
	withBuildCacheDirs(t)
	t.Setenv("HOME", t.TempDir())
	previousSlice := useBuildSliceV.Swap(false)
	t.Cleanup(func() { useBuildSliceV.Store(previousSlice) })
	// The handler prunes after a build: never touch the machine's Podman store,
	// through either the root or sudo path. Git and nice/ionice remain real.
	bin, pruneLog := t.TempDir(), filepath.Join(t.TempDir(), "prunes")
	for _, name := range []string{"podman", "sudo"} {
		script := "#!/bin/sh\nprintf '%s\\n' \"$*\" >> '" + pruneLog + "'\n"
		if err := os.WriteFile(filepath.Join(bin, name), []byte(script), 0755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	repo := filepath.Join(t.TempDir(), "source")
	if out, err := exec.Command("git", "init", repo).CombinedOutput(); err != nil {
		t.Fatalf("git init: %v %s", err, out)
	}
	completions := make(chan map[string]any, 8)
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/commands/complete") {
			var completed map[string]any
			if err := json.NewDecoder(r.Body).Decode(&completed); err != nil {
				t.Errorf("decode completion: %v", err)
			}
			completions <- completed
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer cp.Close()
	cpURL, hostID = cp.URL, "host_synthetic"
	tr := initWithCapture(t)
	on, off := true, false
	for _, c := range []struct {
		name, repo, ref, want string
		enabled               *bool
	}{
		{"enabled missing ref", repo, "pdev-missing-ref", "ref_missing", &on},
		{"enabled missing repo", filepath.Join(t.TempDir(), "absent"), "", "repository_missing_or_denied", &on},
		{"disabled", repo, "pdev-missing-ref", "", &off},
		{"old payload", repo, "pdev-missing-ref", "", nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			payload := map[string]any{"templateId": "tpl_pdev_git_reason", "repo": c.repo, "ref": c.ref}
			if c.enabled != nil {
				payload["gitCloneFailureReason"] = *c.enabled
			}
			raw, err := json.Marshal(payload)
			if err != nil {
				t.Fatal(err)
			}
			before := len(tr.events)
			handle(context.Background(), hostCommand{ID: "cmd_pdev_git_reason", Op: "template.build_from_git", Payload: raw})
			if len(tr.events) != before+1 {
				t.Fatalf("want one unchanged page, got %d", len(tr.events)-before)
			}
			var completion map[string]any
			select {
			case completion = <-completions:
			case <-time.After(2 * time.Second):
				t.Fatal("command did not complete")
			}
			if completion["status"] != "failed" {
				t.Fatalf("clone failure lost: %v", completion["status"])
			}
			if got, _ := completion["errorMessage"].(string); !strings.HasSuffix(got, ": exit status 128") {
				t.Fatalf("exit lost: %s", got)
			}
			result, _ := completion["result"].(map[string]any)
			if logs, _ := result["buildLogs"].(string); !strings.Contains(logs, "fatal:") {
				t.Fatal("authoritative Git output lost")
			}
			ev := tr.events[before]
			if got := ev.Tags["gitFailureReason"]; got != c.want {
				t.Fatalf("got reason %q, want %q", got, c.want)
			}
			if len(ev.Extra) != 0 {
				t.Fatal("raw build output must not leave the host")
			}
		})
	}
	prunes, err := os.ReadFile(pruneLog)
	if err != nil {
		t.Fatal("cleanup never reached its isolated subprocess: ", err)
	}
	lines := strings.Split(strings.TrimSpace(string(prunes)), "\n")
	if len(lines) != 4 {
		t.Fatalf("want 4 isolated prunes, got %d", len(lines))
	}
	for _, line := range lines {
		if line != "image prune -f" && line != "podman image prune -f" {
			t.Fatalf("unexpected isolated cleanup: %q", line)
		}
	}
}

func TestGitFailureReasonVocabularyAndScope(t *testing.T) {
	on := json.RawMessage(`{"gitCloneFailureReason":true}`)
	const msg = "git clone failed (private repo without/with a bad token, or ref missing): exit status 128"
	for _, c := range []struct{ logs, want string }{
		{"fatal: unable to access 'https://private.invalid/a': Could not resolve host: private.invalid", "dns"},
		{"fatal: unable to access 'https://private.invalid/a': Failed to connect to private.invalid port 443", "connect"},
		{"fatal: unable to access 'https://private.invalid/a': SSL certificate problem: expired", "tls"},
		{"fatal: could not create work tree dir 'private': No space left on device", "disk_full"},
		{"fatal: could not read Username for 'https://private.invalid': terminal prompts disabled", "authentication"},
		{"fatal: Authentication failed for 'https://example.invalid/private'", "authentication"},
		{"fatal: unknown diagnosis private-value", "unrecognized"},
		{"---- git clone (https://example.invalid/no space left on device) ----\n", "unrecognized"},
		{"", "no_output"},
	} {
		got := gitCloneFailureReason("template.build_from_git", on, msg, res(c.logs))
		if got != c.want {
			t.Errorf("got %q want %q", got, c.want)
		}
	}
	for _, op := range []string{"template.build_from_context", "template.build_from_image", "sandbox.create"} {
		if got := gitCloneFailureReason(op, on, msg, res("fatal: No space left on device")); got != "" {
			t.Fatalf("sibling op %s tagged: %s", op, got)
		}
	}
	if got := gitCloneFailureReason("template.build_from_git", on, "podman build: exit status 1", res("fatal: No space left on device")); got != "" {
		t.Fatal("post-clone failure tagged")
	}
	for _, bad := range []json.RawMessage{nil, json.RawMessage(`{`), json.RawMessage(`{"gitCloneFailureReason":"true"}`)} {
		if got := gitCloneFailureReason("template.build_from_git", bad, msg, res("fatal: Authentication failed")); got != "" {
			t.Fatal("invalid switch enabled")
		}
	}
}
