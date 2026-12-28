package vold

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
)

// A big tree's adoption records reach the daemon whole: in one request they
// passed its body limit and every sync of that tree failed.
func TestAdoptSendsABigTreeInBatches(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "v.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	got, biggest := 0, 0
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		biggest = max(biggest, len(b))
		var req genReq
		if len(b) > maxRequestBytes || json.Unmarshal(b, &req) != nil {
			w.WriteHeader(500)
			_, _ = w.Write([]byte(`{"error":"bad body"}`))
			return
		}
		got += len(req.Adopt)
		_, _ = w.Write([]byte(`{}`))
	})}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	var entries []AdoptEntry
	for i := 0; i < 30000; i++ {
		entries = append(entries, AdoptEntry{Path: fmt.Sprintf("big/%s/d%05d", strings.Repeat("x", 60), i), Vid: "01J0000000000000000000000A", Dir: true, Pending: true})
	}
	for i := 0; i < 500; i++ {
		entries = append(entries, AdoptEntry{Path: fmt.Sprintf("l%d", i), Vid: "01J0000000000000000000000A", Target: strings.Repeat("t", 4095), Pending: true})
	}
	if err := NewClient(sock).Adopt(context.Background(), "vm_x", 1, entries); err != nil {
		t.Fatal(err)
	}
	if got != len(entries) || biggest > adoptBatchBytes*2 {
		t.Fatalf("daemon got %d of %d records, biggest request %d bytes", got, len(entries), biggest)
	}
}

// The target of a link recorded ahead gets to the daemon, and outlasts it. One
// that is no text is there as the guest gets it.
func TestAdoptKeepsTheTargetOfALink(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	m.d.mounts[m.key()] = m
	sock := filepath.Join(t.TempDir(), "v.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: NewServer(m.d, ServerHooks{})}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()
	for target, want := range map[string]string{"a/b": "a/b", "\xff": "\ufffd"} {
		if err := NewClient(sock).Adopt(context.Background(), m.st.MountID, m.st.Generation, []AdoptEntry{{Path: "l", Vid: "01J0000000000000000000000A", Target: target, Pending: true}}); err != nil {
			t.Fatal(err)
		}
		for _, when := range []string{"sent", "after a restart"} {
			if all := m.adoptSnapshot(); len(all) != 1 || all[0].Target != want {
				t.Errorf("%s: %+v, want %q", when, all, want)
			}
			m.adoptMu.Lock()
			m.adopt = nil
			m.adoptMu.Unlock()
			adoptStash.Delete(m.adoptStashKey())
			m.takeAdoptStash()
		}
	}
}
