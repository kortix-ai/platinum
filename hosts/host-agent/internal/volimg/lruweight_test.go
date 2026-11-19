package volimg

import "testing"

// A weighted cache holds what its weights add up to, and keeps the newest
// item however heavy.
func TestWeightedLRU(t *testing.T) {
	c := newWeightedLRU(10, func(n int) int { return n })
	for i := 1; i <= 4; i++ {
		c.put(string(rune('a'+i)), 2) // 8 of 10
	}
	for _, k := range []string{"b", "c", "d", "e"} {
		if _, ok := c.get(k); !ok {
			t.Fatalf("%s evicted with room left", k)
		}
	}
	c.put("heavy", 7) // 15: evicts from the back until it fits
	if _, ok := c.get("heavy"); !ok {
		t.Fatal("the newest item was evicted")
	}
	if c.used > 10 {
		t.Fatalf("holds %d of 10", c.used)
	}
	c.put("huge", 50) // alone it is over, and stays
	if _, ok := c.get("huge"); !ok || c.ll.Len() != 1 || c.used != 50 {
		t.Fatalf("huge item: %d items, %d used", c.ll.Len(), c.used)
	}
	c.del("huge")
	if c.used != 0 || c.ll.Len() != 0 {
		t.Fatalf("after delete: %d items, %d used", c.ll.Len(), c.used)
	}
	// Unweighted, it counts items.
	u := newCountLRU[int](3)
	for i := 0; i < 5; i++ {
		u.put(string(rune('a'+i)), i)
	}
	if u.ll.Len() != 3 {
		t.Fatalf("%d items, want 3", u.ll.Len())
	}
}
