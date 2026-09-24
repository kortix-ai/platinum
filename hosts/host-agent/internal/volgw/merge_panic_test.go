package volgw

import (
	"context"
	"errors"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// panicStore trips a bug on every read of a commit file or index page, the
// way a crafted side commit can inside the parsers.
type panicStore struct{ *volimg.MemStore }

func (panicStore) GetFile(context.Context, string) ([]byte, error) { panic("crafted index") }
func (panicStore) GetMeta(context.Context, volimg.Kind, string, string) ([]byte, error) {
	panic("crafted index")
}

// Merge inputs load on goroutines outside every caller's recover: a panic
// there must fail that job (blamed, not retried as an outage), never the
// host-agent and every sandbox it serves.
func TestMergeLoadPanicFailsTheJob(t *testing.T) {
	g, err := New(Config{Store: panicStore{volimg.NewMemStore()}})
	if err != nil {
		t.Fatal(err)
	}
	ref := volimg.CommitRef{CommitID: "vc_x", ImageSha: volimg.Sum([]byte("i")).String(), IndexSha: volimg.Sum([]byte("x")).String(), SizeBytes: 1 << 30}
	jobs := []MergeJob{{JobID: "vj_1", Side: ref, Base: ref}, {JobID: "vj_2", Side: ref, Base: ref, SubPath: "data"}}
	ins := g.loadJobs(context.Background(), &session{g: g, org: "org", vol: "vol"}, jobs, []string{"", "data"})
	for i, in := range ins {
		var pe *volimg.PanicError
		if !errors.As(in.err, &pe) {
			t.Fatalf("job %d: err = %v, want a caught panic", i, in.err)
		}
		var ae *Error
		if !errors.As(jobFailed(jobs[i].JobID, in.err), &ae) || ae.Code != "merge_job_failed" || ae.Extra["failedJobId"] != jobs[i].JobID || ae.Extra["retryable"] != false {
			t.Fatalf("job %d: blame = %v", i, ae)
		}
	}
}
