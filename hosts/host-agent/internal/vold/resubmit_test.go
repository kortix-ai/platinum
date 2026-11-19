package vold

import (
	"context"
	"sync"
	"testing"
)

// resubmitCP records the commits a resubmission submits.
type resubmitCP struct {
	lostCP
	mu   sync.Mutex
	subs []CommitReq
}

func (c *resubmitCP) BeginIntent(context.Context, IntentReq) (Intent, error) {
	return Intent{IntentID: "vi_x"}, nil
}

func (c *resubmitCP) SubmitCommit(_ context.Context, r CommitReq) (CommitResp, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.subs = append(c.subs, r)
	return CommitResp{Outcome: "queued", MergeJobID: "vj_resub" + r.CommitID[len(r.CommitID)-4:]}, nil
}

// copyObjects serves the mount's base image and records what is written.
type copyObjects struct {
	ObjectStore
	image, index []byte
	puts         []string
}

func (o *copyObjects) GetRefFile(_ context.Context, _, _ string, _ CommitRef, name string) ([]byte, error) {
	if name == "image.json" {
		return o.image, nil
	}
	return o.index, nil
}

func (o *copyObjects) PutCommitFile(_ context.Context, _, _, commitID, name string, _ []byte) error {
	o.puts = append(o.puts, commitID+"/"+name)
	return nil
}

func resubmitMount(t *testing.T, baseID string) (*Mount, *resubmitCP, *copyObjects) {
	m := newTestMount(t, 4*BlockSize)
	img, idx := []byte(`{"v":1}`), []byte("PTVI index bytes of the side commit")
	objs := &copyObjects{image: img, index: idx}
	cp := &resubmitCP{}
	m.d.cfg.Objects, m.d.cfg.CP = objs, cp
	m.st.OrgID, m.st.VolumeID, m.st.MountID = "org", "vol_x", "vm_x"
	m.st.BaseRef = CommitRef{CommitID: baseID, ImageSha: sum(img).String(), IndexSha: sum(idx).String(), SizeBytes: 4 * BlockSize}
	return m, cp, objs
}

// A resubmission says which side commit it carries (stats.resubmit_of), the
// first one through every resubmission after it: its entries keep that
// commit's vids, and the control plane names the commits it carries to the
// merge, or every file of it reads as another commit's copy.
func TestResubmitNamesTheCommitItCarries(t *testing.T) {
	const side = "vc_01M61FCR0MPH0XEH45F3D175HB"
	m, cp, _ := resubmitMount(t, side)
	m.st.PendingJobs = []pendingJob{{JobID: "vj_1", CommitID: side, BaseID: "vc_01M61FBSE8J7FHTGTH310H6303"}}
	if _, err := m.resubmit(context.Background(), m.st.PendingJobs[0], "merge_job_failed"); err != nil {
		t.Fatal(err)
	}
	if len(cp.subs) != 1 || cp.subs[0].Stats.ResubmitOf != side || cp.subs[0].BaseCommitID != "vc_01M61FBSE8J7FHTGTH310H6303" {
		t.Fatalf("submitted %+v; want one commit naming %s, on the failed one's base", cp.subs, side)
	}
	jobs := m.pendingJobs()
	if len(jobs) != 1 || jobs[0].Origin != side {
		t.Fatalf("pending %+v; want the new job carrying %s", jobs, side)
	}
	// It fails again: the next resubmission still names the first.
	if _, err := m.resubmit(context.Background(), jobs[0], "merge_job_failed"); err != nil {
		t.Fatal(err)
	}
	if len(cp.subs) != 2 || cp.subs[1].Stats.ResubmitOf != side {
		t.Fatalf("second resubmission names %q, want %s", cp.subs[1].Stats.ResubmitOf, side)
	}
}

// A resubmission supersedes the parked job. One sent from an image older
// than the failed side commit (the mount was given it before that commit)
// holds none of that commit's changes, so it would replace the side commit
// with part of it: the job is left parked, whole, and nothing is sent.
func TestResubmitNeverSendsAnImageOlderThanTheSide(t *testing.T) {
	const side = "vc_01M61FCR0MPH0XEH45F3D175HB"
	m, cp, objs := resubmitMount(t, "vc_01M61FBSE8J7FHTGTH310H6303") // the head it opened at
	m.st.PendingJobs = []pendingJob{{JobID: "vj_1", CommitID: side, BaseID: "vc_01M61FBSE8J7FHTGTH310H6303"}}
	if _, err := m.resubmit(context.Background(), m.st.PendingJobs[0], "merge_job_failed"); err == nil {
		t.Fatal("resubmitted from an image that predates the side commit")
	}
	if len(cp.subs) != 0 || len(objs.puts) != 0 {
		t.Fatalf("sent %+v, wrote %v; want nothing", cp.subs, objs.puts)
	}
}
