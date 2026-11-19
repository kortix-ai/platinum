package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// fakeVoldCommit serves a daemon's mount and commit routes: the commit
// answers with res, and the opts each commit asked with are kept.
func fakeVoldCommit(t *testing.T, res vold.CommitResult) *[]json.RawMessage {
	t.Helper()
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	var opts []json.RawMessage
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/mounts/"):
			var mi vold.MountInfo
			mi.MountID, mi.Generation = "vm_cmd", 4
			_ = json.NewEncoder(w).Encode(mi)
		case strings.HasSuffix(r.URL.Path, "/commit"):
			var req struct {
				Gen  int             `json:"gen"`
				Opts json.RawMessage `json:"opts"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			opts = append(opts, req.Opts)
			_ = json.NewEncoder(w).Encode(res)
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	volClientMu.Lock()
	prev := volClientV
	volClientV = vold.NewClient(sock)
	volClientMu.Unlock()
	t.Cleanup(func() {
		volClientMu.Lock()
		volClientV = prev
		volClientMu.Unlock()
	})
	return &opts
}

// volume.commit hands its command id to the daemon with the commit, and
// completes with the daemon's result minus what is only the agent's (the
// ref, which commands the control plane already finished): for a finished
// command, exactly the result the control plane recorded at the head CAS.
func TestVolumeCommitSendsItsCommandID(t *testing.T) {
	recorded := vold.CommitResult{CommitID: "vc_1", Outcome: "fast", HeadCommitID: "vc_1", Overwritten: []vold.Overwrite{}, Skipped: []vold.Overwrite{}, DurationMs: 37}
	for _, c := range []struct {
		name     string
		finished []string
	}{{"control plane finished it", []string{"cmd_vc"}}, {"old control plane or daemon", nil}} {
		t.Run(c.name, func(t *testing.T) {
			res := recorded
			res.Ref = &vold.CommitRef{CommitID: "vc_1"}
			res.Finished = c.finished
			opts := fakeVoldCommit(t, res)
			payload, _ := json.Marshal(map[string]any{"sandboxId": "sbx_cmd", "mountId": "vm_cmd", "reason": "api"})
			out, msg, ok := handleVolCommand(context.Background(), hostCommand{ID: "cmd_vc", Op: "volume.commit", Payload: payload})
			if !ok || msg != "" {
				t.Fatalf("handled=%v msg=%q", ok, msg)
			}
			if len(*opts) != 1 {
				t.Fatalf("%d commits", len(*opts))
			}
			var o vold.CommitOpts
			if err := json.Unmarshal((*opts)[0], &o); err != nil || o.CommandID != "cmd_vc" || o.Reason != "api" || !o.WaitMerge {
				t.Fatalf("commit opts %s: %+v %v", (*opts)[0], o, err)
			}
			got, _ := json.Marshal(out)
			want, _ := json.Marshal(recorded)
			if string(got) != string(want) {
				t.Fatalf("completes with %s, want %s", got, want)
			}
		})
	}
}
