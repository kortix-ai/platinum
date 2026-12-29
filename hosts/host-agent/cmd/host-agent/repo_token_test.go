package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// A git build's command to git's own request: the token that git signs in with is the one
// the control plane gives for this command, or the one that came with it.
func TestRepoTokenReachesGit(t *testing.T) {
	oldURL, oldHost, oldRoot := cpURL, hostID, dataRoot
	t.Cleanup(func() { cpURL, hostID, dataRoot = oldURL, oldHost, oldRoot })
	hostID, dataRoot = "host_t", t.TempDir()
	t.Setenv("PT_BUILD_ROOTLESS", "0")
	withBuildCacheDirs(t)
	t.Setenv("HOME", t.TempDir())
	slice := useBuildSliceV.Swap(false)
	t.Cleanup(func() { useBuildSliceV.Store(slice) })
	bin := t.TempDir()
	for _, name := range []string{"podman", "sudo"} { // the prune after a build stays off this machine
		if err := os.WriteFile(filepath.Join(bin, name), []byte("#!/bin/sh\n"), 0755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))

	var mu sync.Mutex
	var signedIn []string // what git sent to the repository's server
	git := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := base64.StdEncoding.DecodeString(strings.TrimPrefix(r.Header.Get("Authorization"), "Basic "))
		mu.Lock()
		signedIn = append(signedIn, string(b))
		mu.Unlock()
		http.Error(w, "no", http.StatusNotFound)
	}))
	defer git.Close()
	var asked []any
	status, answer := 200, ""
	completions := make(chan map[string]any, 8)
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if strings.HasSuffix(r.URL.Path, "/commands/complete") {
			completions <- body
		}
		if r.URL.Path == "/internal/hosts/host_t/build-login" {
			asked = append(asked, body["commandId"])
			w.WriteHeader(status)
			_, _ = w.Write([]byte(answer))
			return
		}
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer cp.Close()
	cpURL = cp.URL
	initWithCapture(t)

	const cloneFailed, notAsked = "git clone failed", "the token of the repository could not be asked for"
	for _, c := range []struct {
		name, token string
		sealed      any
		status      int
		answer      string
		asks        bool
		signs, says string
	}{
		{"asked for", "", map[string]string{"n": "x", "c": "y"}, 200, `{"token":"made-up-asked"}`, true, "x-access-token:made-up-asked", cloneFailed},
		{"with the command, from an older control plane", "made-up-given", nil, 200, "", false, "x-access-token:made-up-given", cloneFailed},
		{"a public repository", "", nil, 200, "", false, "", cloneFailed},
		{"not given", "", map[string]string{"n": "x", "c": "y"}, 404, `{"error":"no such build"}`, true, "nothing", notAsked},
		{"an answer without one", "", map[string]string{"n": "x", "c": "y"}, 200, `{}`, true, "nothing", notAsked},
	} {
		t.Run(c.name, func(t *testing.T) {
			signedIn, asked, status, answer = nil, nil, c.status, c.answer
			payload := map[string]any{"templateId": "tpl_t", "repo": git.URL + "/a/b", "token": c.token}
			if c.sealed != nil {
				payload["tokenSealed"] = c.sealed
			}
			raw, _ := json.Marshal(payload)
			handle(context.Background(), hostCommand{ID: "cmd_1", Op: "template.build_from_git", Payload: raw})
			var done map[string]any
			select {
			case done = <-completions:
			case <-time.After(10 * time.Second):
				t.Fatal("the command did not end")
			}
			if says, _ := done["errorMessage"].(string); !strings.HasPrefix(says, c.says) {
				t.Errorf("it says %q", says)
			}
			if c.asks != (len(asked) == 1 && asked[0] == "cmd_1") || (!c.asks && len(asked) > 0) {
				t.Errorf("asked %v", asked)
			}
			mu.Lock()
			defer mu.Unlock()
			if c.signs == "nothing" {
				if len(signedIn) > 0 {
					t.Errorf("git ran without the token: %q", signedIn)
				}
			} else if len(signedIn) == 0 || signedIn[0] != c.signs {
				t.Errorf("git signed in as %q", signedIn)
			}
			if b, _ := json.Marshal(done); strings.Contains(string(b), "made-up-") {
				t.Errorf("the answer has the token: %s", b)
			}
		})
	}
}
