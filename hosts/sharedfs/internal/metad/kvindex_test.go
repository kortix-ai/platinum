package metad

import (
	"fmt"
	"math/rand"
	"slices"
	"sort"
	"testing"
	"time"
)

// keyIndex against a sorted reference under random inserts, deletes, range
// cuts and seeks.
func TestKeyIndexMatchesSorted(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	key := func() string { return fmt.Sprintf("k%05d", rng.Intn(20000)) }
	var x keyIndex
	ref := map[string]bool{}
	check := func(step int) {
		var want []string
		for k := range ref {
			want = append(want, k)
		}
		sort.Strings(want)
		var got []string
		x.ascend("", "\xff", func(k string) bool { got = append(got, k); return true })
		if !slices.Equal(got, want) || x.n != len(want) {
			t.Fatalf("step %d: index has %d keys (n=%d), want %d", step, len(got), x.n, len(want))
		}
		for _, b := range x.blocks {
			if len(b) == 0 || len(b) > indexBlock {
				t.Fatalf("step %d: block of %d keys", step, len(b))
			}
		}
	}
	for step := 0; step < 60000; step++ {
		switch r := rng.Intn(100); {
		case r < 60:
			k := key()
			x.insert(k)
			ref[k] = true
		case r < 95:
			k := key()
			x.remove(k)
			delete(ref, k)
		case r < 97:
			b := key()
			e := b[:len(b)-2] + "99"
			got := x.cut(b, e)
			var want []string
			for k := range ref {
				if k >= b && k < e {
					want = append(want, k)
					delete(ref, k)
				}
			}
			sort.Strings(want)
			if !slices.Equal(got, want) {
				t.Fatalf("step %d: cut [%s,%s) = %d keys, want %d", step, b, e, len(got), len(want))
			}
		default:
			b := key()
			var got []string
			x.ascend(b, "\xff", func(k string) bool { got = append(got, k); return len(got) < 3 })
			var want []string
			for k := range ref {
				if k >= b {
					want = append(want, k)
				}
			}
			sort.Strings(want)
			want = want[:min(3, len(want))]
			if !slices.Equal(got, want) {
				t.Fatalf("step %d: seek %s = %v, want %v", step, b, got, want)
			}
		}
		if step%5000 == 0 {
			check(step)
		}
	}
	check(-1)
	x = buildIndex(slices.Sorted(func(yield func(string) bool) {
		for k := range ref {
			if !yield(k) {
				return
			}
		}
	}))
	check(-2)
}

// A write and a range read cost the same in a store holding 200k keys as in
// an empty one: a volume's retained history must not tax every later write.
// One sorted slice copied its tail per inserted key (O(n) per write).
func TestMemKVWriteCostIndependentOfSize(t *testing.T) {
	run := func(pre int) time.Duration {
		kv := NewMemKV()
		for i := 0; i < pre; i += 10000 {
			if _, _, _, err := kv.Update(func(tx Tx) (any, error) {
				for j := i; j < min(i+10000, pre); j++ {
					tx.Set([]byte(fmt.Sprintf("hist/%08d", j)), []byte{1})
				}
				return nil, nil
			}); err != nil {
				t.Fatal(err)
			}
		}
		best := time.Duration(1 << 62)
		for try := 0; try < 3; try++ {
			st := time.Now()
			for i := 0; i < 2000; i++ {
				// a new key near the front (the tail behind it is the whole store), then a read
				k := []byte(fmt.Sprintf("a/%d/%08d", try, i))
				kv.Update(func(tx Tx) (any, error) { tx.Set(k, []byte{1}); return nil, nil })
				kv.Read(func(tx Tx) (any, error) { return tx.GetRange([]byte("a/"), []byte("a0"), 1).Get() })
			}
			best = min(best, time.Since(st))
		}
		return best
	}
	small, big := run(0), run(200000)
	t.Logf("2000 write+read pairs: empty store %v, 200k keys %v", small, big)
	if big > 5*small+20*time.Millisecond {
		t.Fatalf("writes in a 200k-key store took %v, %0.1fx the empty store's %v", big, float64(big)/float64(small), small)
	}
}
