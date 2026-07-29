package main

import (
	"errors"
	"testing"
)

// The reclaim rule is the entire safety argument for deleting a multi-GB staging
// tarball. On 2026-07-27, 30 stale tarballs (167 GB) were found on the prod
// hosts — and 16 of them were the ONLY surviving copy of a production sandbox
// (upload never finished, jaildir already removed). An age-based cleaner, or one
// that treated an S3 error as "absent", would have destroyed them.
//
// So: delete only on positive proof the bytes are safe elsewhere. Every unknown
// keeps the file.
func TestStagingReclaimReason(t *testing.T) {
	const sz = 4_000_000_000
	boom := errors.New("connection reset by peer")

	cases := []struct {
		name          string
		localSize     int64
		s3Size        int64
		s3Exists      bool
		s3Err         error
		jaildirExists bool
		wantDelete    bool
	}{
		// Safe: the upload finished.
		{"s3 has an identical copy", sz, sz, true, nil, false, true},
		{"s3 copy identical AND jaildir present", sz, sz, true, nil, true, true},

		// Safe: upload never landed, but the source survived (archive failed
		// before RemoveAll), so the tarball is a by-product.
		{"no s3 copy but jaildir intact", sz, 0, false, nil, true, true},

		// THE CASE THAT MATTERS — no copy anywhere. This is the shape of the 16
		// prod sandboxes rescued on 2026-07-27.
		{"no s3 copy and no jaildir — ONLY copy", sz, 0, false, nil, false, false},

		// A partial upload is not a copy. Size mismatch must never read as safe.
		{"s3 object smaller (interrupted upload)", sz, sz / 2, true, nil, false, false},
		{"s3 object larger (wrong object)", sz, sz * 2, true, nil, false, false},
		{"s3 size mismatch but jaildir intact", sz, sz / 2, true, nil, true, true},

		// Fail-closed on any error, even when a jaildir exists — we did not get a
		// truthful answer about S3, so we decline to act at all this cycle.
		{"s3 error, no jaildir", sz, 0, false, boom, false, false},
		{"s3 error, jaildir present", sz, 0, false, boom, true, false},
		{"s3 error but claims exists+match", sz, sz, true, boom, false, false},

		// Degenerate: a zero-byte tarball with a zero-byte S3 object is not proof.
		{"zero-length local and remote", 0, 0, true, nil, false, true},
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := stagingReclaimReason(c.localSize, c.s3Size, c.s3Exists, c.s3Err, c.jaildirExists)
			if (got != "") != c.wantDelete {
				t.Fatalf("delete=%v (reason %q), want delete=%v", got != "", got, c.wantDelete)
			}
		})
	}
}
