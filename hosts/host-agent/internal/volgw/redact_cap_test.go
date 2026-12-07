package volgw

import (
	"errors"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A content match that would read more distinct block bytes than the cap is
// refused before any block is read: 422 redaction_too_large.
func TestRedactRefusesAScanPastTheCap(t *testing.T) {
	r := newRedactRig(t)
	defer func(v int64) { MaxRedactScanBytes = v }(MaxRedactScanBytes)
	MaxRedactScanBytes = volimg.BlockSize
	_, err := r.g.Redact(r.ctx, RedactReq{OrgID: r.org, VolumeID: r.vol, Apply: true,
		Redact: []RedactCommit{{Commit: r.c1, Base: r.g0}}, Holders: []volimg.CommitRef{r.g0, r.c2, r.c3}})
	var ae *Error
	if !errors.As(err, &ae) || ae.Code != "redaction_too_large" || ae.Status != 422 {
		t.Fatalf("err %v, want 422 redaction_too_large", err)
	}
}

// The plan's cost on a 1 GiB volume with 20 versions (PT_REDACT_BENCH=1).
func TestRedactPlanTime1GiB20Versions(t *testing.T) {
	if os.Getenv("PT_REDACT_BENCH") == "" {
		t.Skip("PT_REDACT_BENCH is not set")
	}
	r := &redactRig{subRig: newSubRig(t, 0)}
	r.g0 = r.genesis(1<<30, func(fs *volimg.Volfs, img *volimg.Layered) {
		mkdirT(r.mergeRig, fs, "data")
		for i := 0; i < 96; i++ {
			writeBench(r.mergeRig, fs, img, fmt.Sprintf("data/f%02d", i), benchBytes(100+i, 8<<20))
		}
	})
	vs := []volimg.CommitRef{r.g0}
	for i := 1; i < 20; i++ {
		data := benchBytes(1000+i, 4<<20)
		if i == 10 {
			data = append(redactSecret(), data...)
		}
		vs = append(vs, r.write(vs[i-1], fmt.Sprintf("v%02d.bin", i), data))
	}
	var holders []volimg.CommitRef
	for i, v := range vs {
		if i != 10 {
			holders = append(holders, v)
		}
	}
	start := time.Now()
	res, err := r.g.Redact(r.ctx, RedactReq{OrgID: r.org, VolumeID: r.vol, Redact: []RedactCommit{{Commit: vs[10], Base: vs[9]}}, Holders: holders})
	r.must(err)
	t.Logf("plan of 1 version against %d holders on a 1 GiB volume with %d MiB of data: %v (host %d ms), units %d, scanned %d MiB, %d holders hold",
		len(holders), 96*8+19*4, time.Since(start).Round(time.Millisecond), res.ElapsedMs, res.Units, res.ScannedBytes>>20, len(res.Holders))
}
