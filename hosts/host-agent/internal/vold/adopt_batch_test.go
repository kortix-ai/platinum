package vold

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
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
	if err := NewClient(sock).Adopt(context.Background(), "vm_x", 1, entries); err != nil {
		t.Fatal(err)
	}
	if got != len(entries) || biggest > adoptBatchBytes*2 {
		t.Fatalf("daemon got %d of %d records, biggest request %d bytes", got, len(entries), biggest)
	}
}

// Records that come in after their sender has given up are not taken: the hold
// they were sent under may be over, and a commit have settled the path.
// So is a report that the copies are in place.
func TestAdoptOfASenderThatGaveUpIsNotTaken(t *testing.T) {
	m, _, _ := newFastMount(t, 4*BlockSize, false)
	m.d.mounts[m.key()] = m
	send := func(verb, gaveUp string, req genReq, taken func() bool) {
		ctx, cancel := context.WithCancel(context.Background())
		if gaveUp == "before" {
			cancel()
		}
		req.Gen = m.st.Generation
		b, _ := json.Marshal(req)
		w, served := httptest.NewRecorder(), make(chan struct{})
		m.adoptMu.Lock() // another call is at the records
		go func() {
			defer close(served)
			NewServer(m.d, ServerHooks{}).ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/v1/mounts/"+m.st.MountID+"/"+verb, bytes.NewReader(b)).WithContext(ctx))
		}()
		if gaveUp == "while it waited" {
			time.Sleep(100 * time.Millisecond)
			cancel()
		}
		m.adoptMu.Unlock()
		<-served
		cancel()
		if took := taken(); took == (gaveUp != "never") || (w.Code == http.StatusOK) != took {
			t.Errorf("%s given up %s; taken: %v, answer %d %s", verb, gaveUp, took, w.Code, w.Body)
		}
	}
	a := []AdoptEntry{{Path: "a", Vid: "01J0000000000000000000000A", Size: 1}}
	for _, gaveUp := range []string{"before", "while it waited", "never"} {
		send("adopt", gaveUp, genReq{Adopt: a}, func() bool { return len(m.adoptSnapshot()) == 1 })
	}
	for _, gaveUp := range []string{"before", "while it waited", "never"} {
		send("placed", gaveUp, genReq{Placed: a}, func() bool { return m.adoptSnapshot()[0].PlacedAt != 0 })
	}
}
