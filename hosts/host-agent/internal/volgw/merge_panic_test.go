package volgw

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
	"syscall"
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

// dnsDownStore fails every read the way the object store client does when
// the host's resolver is broken.
type dnsDownStore struct{ *volimg.MemStore }

func (dnsDownStore) GetFile(context.Context, string) ([]byte, error) {
	return nil, &url.Error{Op: "Get", URL: "https://s3.example/k", Err: &net.OpError{Op: "dial", Net: "tcp",
		Err: &net.DNSError{Err: "server misbehaving", Name: "s3.example", Server: "[fd7a::53]:53"}}}
}

// A merge whose head cannot be read for an outage names it as one: the CP
// charges nobody, instead of parking a lone job for the resolver's fault.
func TestMergeHeadOutageIsRetryable(t *testing.T) {
	g, err := New(Config{Store: dnsDownStore{volimg.NewMemStore()}})
	if err != nil {
		t.Fatal(err)
	}
	ref := volimg.CommitRef{CommitID: "vc_x", ImageSha: volimg.Sum([]byte("i")).String(), IndexSha: volimg.Sum([]byte("x")).String(), SizeBytes: 1 << 30}
	_, err = g.Merge(context.Background(), MergeReq{VolumeID: "vol", OrgID: "org", Head: ref, NewCommitID: "vc_new",
		Jobs: []MergeJob{{JobID: "vj_1", Side: ref, Base: ref}}})
	r, ok := ErrorResult(err)
	if !ok || r["code"] != "unavailable" || r["retryable"] != true || r["failedJobId"] != nil {
		t.Fatalf("result = %v (err %v), want a retryable outage that blames no job", r, err)
	}
}

// A read that fails because the store is unreachable answers 503, which
// clients retry, not a 500.
func TestStoreOutageIsUnavailable(t *testing.T) {
	_, err := dnsDownStore{volimg.NewMemStore()}.GetFile(context.Background(), "k")
	if st := statusOf(fmt.Errorf("volimg: load x/index.bin: %w", err)); st != 503 {
		t.Fatalf("status = %d, want 503", st)
	}
}

// An error from the image (a name taken, a bad checksum) is the job's own:
// read as an outage it was never charged, and the job held its volume's FIFO
// for hours. The network failing is still an outage.
func TestImageErrorsAreTheJobsNotAnOutage(t *testing.T) {
	img := fmt.Errorf("move x: %w", &volimg.VolfsError{Errno: syscall.EEXIST, Op: "rename", Msg: "Ext2 file already exists"})
	for _, tc := range []struct {
		name string
		err  error
		want bool
	}{
		{"pt-volfs EEXIST", img, false},
		{"bare EIO", fmt.Errorf("read: %w", syscall.EIO), false},
		{"connection reset", &net.OpError{Op: "read", Err: syscall.ECONNRESET}, true},
		{"bare ECONNREFUSED", fmt.Errorf("dial: %w", syscall.ECONNREFUSED), true},
		{"deadline", context.DeadlineExceeded, true},
	} {
		if got := transientErr(tc.err); got != tc.want {
			t.Errorf("%s: transientErr = %v, want %v", tc.name, got, tc.want)
		}
	}
	var ae *Error
	if err := jobFailed("vj_1", img); !errors.As(err, &ae) || ae.Code != "merge_job_failed" {
		t.Fatalf("jobFailed(image error) = %v, want merge_job_failed blaming the job", err)
	}
}
