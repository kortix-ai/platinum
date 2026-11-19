package volimg

import (
	"context"
	"errors"
	"testing"
)

func TestMemFlushChainIsCreateOnly(t *testing.T) {
	m, ctx := NewMemStore(), context.Background()
	for _, s := range []int64{2, 1, 10} {
		if err := m.PutFlushLink(ctx, "org", "vol", "vm", 3, s, []byte{byte(s)}); err != nil {
			t.Fatal(err)
		}
	}
	if err := m.PutFlushLink(ctx, "org", "vol", "vm", 3, 2, []byte("again")); !errors.Is(err, ErrFlushLinkExists) {
		t.Fatalf("second create: %v", err)
	}
	seqs, _ := m.ListFlushLinks(ctx, "org", "vol", "vm", 3)
	if len(seqs) != 3 || seqs[0] != 1 || seqs[1] != 2 || seqs[2] != 10 {
		t.Fatalf("seqs %v", seqs)
	}
	if other, _ := m.ListFlushLinks(ctx, "org", "vol", "vm", 4); len(other) != 0 {
		t.Fatalf("another generation sees %v", other)
	}
	if b, err := m.GetFlushLink(ctx, "org", "vol", "vm", 3, 2); err != nil || len(b) != 1 || b[0] != 2 {
		t.Fatalf("get: %v %v", b, err)
	}
	if _, err := m.GetFlushLink(ctx, "org", "vol", "vm", 3, 5); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing link: %v", err)
	}
	if k := FlushLinkKey("org", "vol", "vm", 3, 7); k != "vol/org/vol/flushchain/vm/g3/00000000000000000007" {
		t.Fatalf("key %s", k)
	}
}

// A prune always keeps the chain's seal: one with nothing to keep is refused,
// so a chain can never be left open to its lost writer's next flush.
func TestMemPruneFlushChainNeverRemovesTheSeal(t *testing.T) {
	m, ctx := NewMemStore(), context.Background()
	for _, s := range []int64{1, 2} {
		if err := m.PutFlushLink(ctx, "org", "vol", "vm", 3, s, []byte{byte(s)}); err != nil {
			t.Fatal(err)
		}
	}
	if err := m.PruneFlushChain(ctx, "org", "vol", "vm", 3, 0); !errors.Is(err, ErrPruneWithoutSeal) {
		t.Fatalf("prune with no seal to keep: %v, want ErrPruneWithoutSeal", err)
	}
	if seqs, _ := m.ListFlushLinks(ctx, "org", "vol", "vm", 3); len(seqs) != 2 {
		t.Fatalf("a refused prune removed links: %v", seqs)
	}
	if err := m.PruneFlushChain(ctx, "org", "vol", "vm", 3, 2); err != nil {
		t.Fatal(err)
	}
	if seqs, _ := m.ListFlushLinks(ctx, "org", "vol", "vm", 3); len(seqs) != 1 || seqs[0] != 2 {
		t.Fatalf("after the prune: %v, want only the seal 2", seqs)
	}
	if err := m.DeleteFlushChain(ctx, "org", "vol", "vm", 3); err != nil {
		t.Fatal(err)
	}
	if seqs, _ := m.ListFlushLinks(ctx, "org", "vol", "vm", 3); len(seqs) != 0 {
		t.Fatalf("a settled generation's delete left %v", seqs)
	}
}
