//go:build fdb

package metad

import (
	"os"
	"strings"
	"testing"
)

// With SFS_FDB_CLIENTS=N > 1, metad holds N database handles, each on its
// own client thread (one loaded copy of the client library per thread), and
// a write through one handle is read through every other.
func TestFDBClientThreads(t *testing.T) {
	if os.Getenv("SFS_FDB") == "" || fdbClients < 2 {
		t.Skip("needs FoundationDB and SFS_FDB_CLIENTS >= 2: SFS_FDB=1 SFS_FDB_CLIENTS=4 go test -tags fdb")
	}
	kv, err := OpenKV("fdb", os.Getenv("SFS_FDB_CLUSTER"))
	if err != nil {
		t.Fatal(err)
	}
	k := kv.(*fdbKV)
	if fdbThreads != fdbClients || len(k.dbs) != fdbClients {
		t.Fatalf("SFS_FDB_CLIENTS=%d: %d client threads, %d handles", fdbClients, fdbThreads, len(k.dbs))
	}
	maps, _ := os.ReadFile("/proc/self/maps")
	copies := map[string]bool{}
	for _, ln := range strings.Split(string(maps), "\n") {
		if i := strings.IndexByte(ln, '/'); i >= 0 && strings.Contains(ln[i:], "libfdb_c") {
			copies[ln[i:]] = true
		}
	}
	if len(copies) < fdbClients+1 { // the library itself + one copy per thread
		t.Fatalf("%d libfdb_c images mapped, want %d: %v", len(copies), fdbClients+1, copies)
	}
	key := []byte("sfstest-threads/" + t.Name())
	defer kv.Update(func(tx Tx) (any, error) { tx.Clear(key); return nil, nil })
	for i := 0; i < 4*fdbClients; i++ {
		val := []byte{byte(i)}
		if _, _, _, err := kv.Update(func(tx Tx) (any, error) { tx.Set(key, val); return nil, nil }); err != nil {
			t.Fatal(err)
		}
		got, err := kv.Read(func(tx Tx) (any, error) { return tx.Get(key).Get() })
		if err != nil {
			t.Fatal(err)
		}
		if g := got.([]byte); len(g) != 1 || g[0] != byte(i) {
			t.Fatalf("write %d through one handle, read %v through the next", i, g)
		}
	}
}
