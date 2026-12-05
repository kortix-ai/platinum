package metad

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
)

// An org store replicates to, and reads back from, the peer's store for the
// same org (?o=), not the peer's base store. A chunk replicated before the
// org was carried is still found in the peer's base store.
func TestPeerReplicationCarriesOrg(t *testing.T) {
	b := []byte("org chunk on the peer")
	sha := shaHex(b)
	var mu sync.Mutex
	var puts, gets []string
	peer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch r.Method {
		case http.MethodPut:
			io.Copy(io.Discard, r.Body)
			puts = append(puts, r.URL.RawQuery)
		case http.MethodGet:
			gets = append(gets, r.URL.RawQuery)
			if r.URL.Query().Get("o") != "" { // the peer's org store lacks it: a legacy replica
				http.NotFound(w, r)
				return
			}
			w.Write(b)
		}
	}))
	defer peer.Close()

	cs, err := NewChunkStore(t.TempDir(), false, peer.URL)
	if err != nil {
		t.Fatal(err)
	}
	roomy(cs)
	cs.org = "org_a"
	if err := cs.putReplicated(sha, b); err != nil {
		t.Fatal(err)
	}
	got, err := cs.peerGet(sha)
	if err != nil || !bytes.Equal(got, b) {
		t.Fatalf("peer get: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(puts) != 1 || puts[0] != "o=org_a" {
		t.Fatalf("replica puts %q, want one to o=org_a", puts)
	}
	if len(gets) != 2 || gets[0] != "local=1&o=org_a" || gets[1] != "local=1" {
		t.Fatalf("peer gets %q, want the org store first, then the base store", gets)
	}
}
