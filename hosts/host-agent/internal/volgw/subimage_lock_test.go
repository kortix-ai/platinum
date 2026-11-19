package volgw

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// gateStore parks every read of the commit `held` until release closes, and
// says so on `arrived`; reads of its derived images miss, and everything else
// fails at once.
type gateStore struct {
	*volimg.MemStore
	held    string
	arrived chan string
	release chan struct{}
}

func (s gateStore) GetFile(ctx context.Context, key string) ([]byte, error) {
	if strings.Contains(key, "/sub/") {
		return nil, errors.New("not found")
	}
	if strings.Contains(key, "/commits/"+s.held+"/") {
		s.arrived <- key
		select {
		case <-s.release:
		case <-ctx.Done():
		}
		return nil, errors.New("released")
	}
	return nil, errors.New("not found")
}

func gateGateway(t *testing.T) (*Gateway, gateStore) {
	t.Helper()
	st := gateStore{MemStore: volimg.NewMemStore(), held: "vc_sub", arrived: make(chan string, 16), release: make(chan struct{})}
	g, err := New(Config{Store: st})
	if err != nil {
		t.Fatal(err)
	}
	return g, st
}

func subRef(id, salt string) volimg.CommitRef {
	return volimg.CommitRef{CommitID: id, ImageSha: volimg.Sum([]byte("i" + salt)).String(), IndexSha: volimg.Sum([]byte("x" + salt)).String(), SizeBytes: 1 << 30}
}

// A derivation reading its commit holds no lock a merge of the same volume
// needs: under the volume lock, a head move's 40 child derivations queued
// ahead of the next merge.
func TestSubImageDoesNotBlockAMergeOfItsVolume(t *testing.T) {
	g, st := gateGateway(t)
	done := make(chan error, 1)
	go func() {
		_, err := g.SubImage(context.Background(), SubImageReq{VolumeID: "vol", OrgID: "org", Commit: subRef("vc_sub", "a"), SubPath: "children/a"})
		done <- err
	}()
	select {
	case <-st.arrived:
	case <-time.After(5 * time.Second):
		t.Fatal("the derivation never read its commit")
	}
	merged := make(chan error, 1)
	go func() {
		_, err := g.Merge(context.Background(), MergeReq{VolumeID: "vol", OrgID: "org", Head: subRef("vc_head", "h"), NewCommitID: "vc_new",
			Jobs: []MergeJob{{JobID: "vj_1", Side: subRef("vc_side", "s"), Base: subRef("vc_head", "h")}}})
		merged <- err
	}()
	select {
	case <-merged: // it ran (and failed on the store), while the derivation still held its image
	case <-time.After(5 * time.Second):
		t.Fatal("the merge waited for a sub_path derivation of its volume")
	}
	close(st.release)
	if err := <-done; err == nil {
		t.Fatal("the derivation succeeded on a store that failed it")
	}
}

// Two subtrees of one commit derive side by side; two requests for the same
// one still run one at a time (the second finds the first's result).
func TestSubImagesOfDifferentSubPathsRunConcurrently(t *testing.T) {
	g, st := gateGateway(t)
	done := make(chan error, 3)
	for _, sub := range []string{"children/a", "children/b"} {
		go func() {
			_, err := g.SubImage(context.Background(), SubImageReq{VolumeID: "vol", OrgID: "org", Commit: subRef("vc_sub", sub), SubPath: sub})
			done <- err
		}()
	}
	for i := 0; i < 2; i++ {
		select {
		case <-st.arrived:
		case <-time.After(5 * time.Second):
			t.Fatalf("only %d of 2 derivations reached the store: they ran one after the other", i)
		}
	}
	// A second request for children/a waits for the first.
	go func() {
		_, err := g.SubImage(context.Background(), SubImageReq{VolumeID: "vol", OrgID: "org", Commit: subRef("vc_sub", "children/a"), SubPath: "children/a"})
		done <- err
	}()
	select {
	case k := <-st.arrived:
		t.Fatalf("a second build of the same image ran beside the first (%s)", k)
	case <-time.After(200 * time.Millisecond):
	}
	close(st.release)
	for i := 0; i < 3; i++ {
		<-done
	}
	g.subs.mu.Lock()
	defer g.subs.mu.Unlock()
	if len(g.subs.imgs) != 0 || len(g.subs.slots) != 0 {
		t.Fatalf("locks left behind: %d images, %d volumes", len(g.subs.imgs), len(g.subs.slots))
	}
}

// A volume's builds beyond its budget wait, and a waiter whose context ends
// leaves holding nothing.
func TestSubImageBuildsPerVolumeAreBounded(t *testing.T) {
	g, st := gateGateway(t)
	done := make(chan error, subBuildsPerVolume)
	for i := 0; i < subBuildsPerVolume; i++ {
		sub := "children/" + string(rune('a'+i))
		go func() {
			_, err := g.SubImage(context.Background(), SubImageReq{VolumeID: "vol", OrgID: "org", Commit: subRef("vc_sub", sub), SubPath: sub})
			done <- err
		}()
		<-st.arrived
	}
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	_, err := g.SubImage(ctx, SubImageReq{VolumeID: "vol", OrgID: "org", Commit: subRef("vc_sub", "z"), SubPath: "children/z"})
	if err == nil {
		t.Fatal("a build over the volume's budget ran")
	}
	select {
	case k := <-st.arrived:
		t.Fatalf("a build over the volume's budget reached the store (%s)", k)
	default:
	}
	close(st.release)
	for i := 0; i < subBuildsPerVolume; i++ {
		<-done
	}
}
