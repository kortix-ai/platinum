package s3

import (
	"testing"
	"time"
)

// The upload budget is half of a cross-language contract: apps/api's
// backupVisibilityTimeoutS sizes the CP's reaper deadline from the same model
// and must stay strictly above it. A budget that drifts above the CP's deadline
// does not fail loudly — the CP reaps a command the host is still working on,
// re-enqueues it, and the duplicate blocks on the per-sandbox staging lock while
// the original keeps uploading. Prod has paid for that shape once already (31
// consecutive restore_clone commands, 2026-08-09 → 08-12).

// TestUploadBudgetHonoursSizeAboveTheFloor is the regression that started this.
//
// The previous formula was size/(1024*1024*1024)*60 in INTEGER arithmetic, so a
// 9.07 GiB object scored 9 → 540 s, was raised to the 10-minute floor, and ended
// up with exactly the budget a 1 GiB object got. Three consecutive 9 GiB backups
// of sbx_01M2GRH45MTSYNQ389XG40D1GW died on it on 2026-09-15 while the fleet's
// 19.8 GiB backups, whose size term survived truncation, went through fine.
func TestUploadBudgetHonoursSizeAboveTheFloor(t *testing.T) {
	const giB = int64(1) << 30

	small := UploadBudget(giB)
	if small != UploadBudgetMin {
		t.Fatalf("1 GiB budget = %v, want the %v floor", small, UploadBudgetMin)
	}

	// 9.07 GiB — the object that failed in prod. At 10 MiB/s this is ~15.5 min,
	// and the point of the test is that it is strictly MORE than a small object
	// gets, which is precisely what integer truncation destroyed.
	nine := UploadBudget(9736955620)
	if nine <= small {
		t.Fatalf("9.07 GiB budget = %v, no more than the 1 GiB budget %v — the size term is being swallowed again", nine, small)
	}
	if nine < 15*time.Minute {
		t.Fatalf("9.07 GiB budget = %v, want >= 15m (10 MiB/s); prod measured this object uploading in ~4.5 min", nine)
	}
}

// The cap is not cosmetic: a backup holds one of archiveGate's two host-wide
// slots for its whole duration, so an unbounded budget takes half a host's
// backup capacity out of service for longer than the backup interval itself.
func TestUploadBudgetIsBounded(t *testing.T) {
	const giB = int64(1) << 30

	if got := UploadBudget(0); got != UploadBudgetMin {
		t.Fatalf("empty object budget = %v, want the %v floor", got, UploadBudgetMin)
	}
	if got := UploadBudget(-1); got != UploadBudgetMin {
		t.Fatalf("negative size budget = %v, want the %v floor", got, UploadBudgetMin)
	}
	// 1 TiB is far past anything the fleet stores, and is the case where an
	// uncapped rate would mint a multi-hour deadline.
	if got := UploadBudget(1024 * giB); got != UploadBudgetMax {
		t.Fatalf("1 TiB budget = %v, want the %v cap", got, UploadBudgetMax)
	}
	// The largest object measured on prod over 14 days (19.8 GiB) must still be
	// inside the cap, or the cap is the thing failing uploads.
	if got := UploadBudget(19814 * 1048576); got >= UploadBudgetMax {
		t.Fatalf("19.8 GiB budget = %v, at or past the %v cap — the largest real object must fit under it", got, UploadBudgetMax)
	}
}

// Monotonic: a bigger object must never be given less time than a smaller one.
func TestUploadBudgetIsMonotonic(t *testing.T) {
	var prev time.Duration
	for mib := int64(1); mib <= 64*1024; mib *= 2 {
		got := UploadBudget(mib * 1048576)
		if got < prev {
			t.Fatalf("%d MiB got %v, less than the %v a smaller object got", mib, got, prev)
		}
		prev = got
	}
}
