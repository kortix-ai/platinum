package metad

import "testing"

// grantSize: what was asked for near the quota, a share of the room below
// bigGrantPct far from it, never more than the room, nothing for nothing.
func TestQuotaGrantSize(t *testing.T) {
	const mib, gib = int64(1 << 20), int64(1 << 30)
	for _, c := range []struct {
		max, avail, want int64
		others           int
		g                int64
	}{
		{100 * mib, 100 * mib, mib, 0, 40 * mib},      // empty: half the room below 80 MiB
		{100 * mib, 100 * mib, 90 * mib, 0, 90 * mib}, // asked for more: that
		{100 * mib, 100 * mib, mib, 3, 16 * mib},      // 80 MiB over 3 others, this one and one more
		{100 * mib, 25 * mib, mib, 0, 5 * mib / 2},    // 75% used: room 5 MiB, half of it
		{100 * mib, 15 * mib, mib, 0, mib},            // 85% used: what was asked
		{100 * mib, 15 * mib, 20 * mib, 0, 15 * mib},  // never past the room
		{100 * mib, 0, mib, 0, 0},
		{100 * mib, 100 * mib, 0, 0, 0}, // an idle renewal hands back
		{1 << 50, 1 << 50, mib, 0, gib}, // at most grantCap
	} {
		g := grantSize(c.max, c.avail, c.want, c.others)
		if g != c.g {
			t.Errorf("grantSize(%d, %d, %d, %d) = %d, want %d", c.max, c.avail, c.want, c.others, g, c.g)
		}
	}
}
