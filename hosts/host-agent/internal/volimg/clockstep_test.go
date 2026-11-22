package volimg

import (
	"net/http"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
)

// A step back of the host's wall clock used to stop hedges for the step on
// top of throttleQuiet. The quiet period is on monoclock. Stamps are put
// hours from time.Now() first, so a site that mixes the two reads hours
// wrong; Advance is time a site reading only time.Now() never sees.
func TestHedgeQuietAcrossAStepBack(t *testing.T) {
	defer monoclock.Advance(5 * time.Hour)()
	st, _ := newThrottlingStore(t)
	st.noteThrottle(minio.ErrorResponse{StatusCode: http.StatusServiceUnavailable, Code: "SlowDown"})
	if st.startHedge() {
		t.Fatal("hedge started during the quiet period")
	}
	defer monoclock.Advance(throttleQuiet + time.Millisecond)()
	defer monoclock.StepWall(-3 * time.Hour)()
	if !st.startHedge() {
		t.Fatal("hedges still off after the quiet period and a step back")
	}
	st.endHedge()
}
