package regionalcache

import (
	"bytes"
	"context"
	"net/http"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// A pinned write is acknowledged by its writer on the node's answer, so the
// node must not say stored while the file's directory is not on disk: a power
// cut could take the file. The try after a failed one is refused as well for
// as long as the directory does not sync, and stored once it does.
func TestAWriteWhoseDirectoryDoesNotSyncIsNotAcknowledged(t *testing.T) {
	store := newTestStore(t, 1<<20, 1<<10, nil)
	srv, err := NewServer(ServerConfig{Store: store, BearerToken: testCacheToken, MaxConcurrentData: 8, MaxConcurrentGets: 4, MaxConcurrentPuts: 4, LegacyStaticMode: true})
	if err != nil {
		t.Fatal(err)
	}
	real, syncs := store.syncDir, 0
	store.syncDir = func(string) error { syncs++; return syscall.EIO }
	body := []byte("a volume block")
	sha := storeTestSHA(body)
	for i := range 2 {
		if rr := pinnedPut(srv.Handler(), sha, "host_a", body); rr.Code < 500 {
			t.Fatalf("try %d without a synced directory answered %d", i+1, rr.Code)
		}
		if st := store.Stats(); st.Entries != 0 || st.UsedBytes != 0 || st.ReservedBytes != 0 || st.PhysicalReservedBytes != 0 {
			t.Fatalf("try %d left %+v", i+1, st)
		}
		if _, err := os.Stat(filepath.Join(store.root, sha[:2], sha)); !os.IsNotExist(err) {
			t.Fatalf("try %d left the file (%v)", i+1, err)
		}
	}

	// The same file, still there because it could not be removed either.
	path := filepath.Join(store.root, sha[:2], sha)
	if err := os.WriteFile(path, body, 0o600); err != nil {
		t.Fatal(err)
	}
	if rr := pinnedPut(srv.Handler(), sha, "host_a", body); rr.Code < 500 {
		t.Fatalf("a file found in a directory that does not sync answered %d", rr.Code)
	}

	store.syncDir = func(d string) error { syncs++; return real(d) }
	if rr := pinnedPut(srv.Handler(), sha, "host_a", body); rr.Code != http.StatusNoContent && rr.Code != http.StatusCreated {
		t.Fatalf("with a disk that syncs again: %d", rr.Code)
	}
	// Published once, a duplicate costs no sync, and a new object one.
	syncs = 0
	if rr := pinnedPut(srv.Handler(), sha, "host_a", body); rr.Code != http.StatusNoContent || syncs != 0 {
		t.Fatalf("a duplicate answered %d with %d directory syncs, want 204 and none", rr.Code, syncs)
	}
	plain := []byte("a template chunk")
	if created, _, err := store.Put(context.Background(), storeTestSHA(plain), bytes.NewReader(plain)); err != nil || !created || syncs != 1 {
		t.Fatalf("an ordinary write: created %v (%v) with %d directory syncs, want one", created, err, syncs)
	}
}

// A failed repair of a corrupt copy leaves neither copy behind.
func TestARepairWhoseDirectoryDoesNotSyncLeavesNoEntry(t *testing.T) {
	store := newTestStore(t, 1<<20, 1<<10, nil)
	body := []byte("a volume block")
	sha := storeTestSHA(body)
	if _, _, err := store.Put(context.Background(), sha, bytes.NewReader(body)); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(store.root, sha[:2], sha), []byte("a broken block"), 0o600); err != nil {
		t.Fatal(err)
	}
	store.syncDir = func(string) error { return syscall.EIO }
	if _, _, err := store.Put(context.Background(), sha, bytes.NewReader(body)); err == nil {
		t.Fatal("the repair was reported stored")
	}
	if st := store.Stats(); st.Entries != 0 || st.UsedBytes != 0 {
		t.Fatalf("the failed repair left %+v", st)
	}
}
