package client2

import (
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
)

// A client's chunk store starts on the metad its ops connection starts on.
func TestStoreStartsOnOwnMetad(t *testing.T) {
	addrs := []string{"http://a:7601", "http://b:7601", "http://c:7601"}
	seen := map[string]bool{}
	for _, id := range []string{"h1/v", "h2/v", "h3/v", "h4/v", "h5/v", "h6/v", "h7/v", "h8/v"} {
		s := newStore("a:7601,b:7601,c:7601", "v", "", id)
		i := wire.StartIndex(id, 3)
		o := s.order()
		if s.bases[o[0]] != addrs[i] {
			t.Fatalf("%s: base %s, want %s", id, s.bases[o[0]], addrs[i])
		}
		if len(o) != 3 || s.bases[o[1]] != addrs[(i+1)%3] || s.bases[o[2]] != addrs[(i+2)%3] {
			t.Fatalf("%s: order %v", id, o)
		}
		seen[s.bases[o[0]]] = true
	}
	if len(seen) < 2 {
		t.Fatalf("8 clients all start on %v", seen)
	}
	if s := newStore("a:7601", "v", "", "x"); len(s.bases) != 1 || s.bases[0] != "http://a:7601" {
		t.Fatalf("one metad: %v", s.bases)
	}
}
