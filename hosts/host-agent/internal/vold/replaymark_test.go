//go:build linux

package vold

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"sync/atomic"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// markStub is a journal replay with marks: each call rewrites what its
// script says and answers with its outcome.
type markStub struct {
	froms []*volimg.JournalMark
	steps []markStep
}

type markStep struct {
	writes map[int64]string
	out    *volimg.ReplayOutcome
}

func (r *markStub) Replay(ctx context.Context, into *Scratch, h string) error {
	_, err := r.ReplayFrom(ctx, into, h, nil)
	return err
}

func (r *markStub) ReplayFrom(ctx context.Context, into *Scratch, _ string, from *volimg.JournalMark) (*volimg.ReplayOutcome, error) {
	r.froms = append(r.froms, from)
	s := r.steps[0]
	r.steps = r.steps[1:]
	for u, v := range s.writes {
		if err := into.WriteAt(ctx, unitOf(v), u*UnitSize); err != nil {
			return nil, err
		}
	}
	return s.out, nil
}

type markFailCP struct {
	*fastCP
	fail atomic.Bool
}

func (c *markFailCP) SubmitCommit(ctx context.Context, r CommitReq) (CommitResp, error) {
	if c.fail.Load() {
		return CommitResp{}, errors.New("control plane away")
	}
	return c.fastCP.SubmitCommit(ctx, r)
}

// A crash cut replays from the mark of the image it is cut over, lays each
// carried block the whole log would still replay back from that image (the
// guest's device holds the shield's copy there), and its own mark is saved
// with its image only once its commit lands: a cut whose commit fails leaves
// the older mark, which still names the base.
func TestReplayMarkFollowsTheLandedImage(t *testing.T) {
	m, cp := liveSetup(t)
	fcp := &markFailCP{fastCP: cp}
	m.d.cfg.CP = fcp
	ctx := context.Background()
	mark1 := &volimg.JournalMark{UUID: [16]byte{7}, Seq: 10, Block: 3, Carry: []volimg.JournalCarry{{Block: uHome, Seq: 9}}}
	mark2 := &volimg.JournalMark{UUID: [16]byte{7}, Seq: 12, Block: 30, Carry: []volimg.JournalCarry{{Block: uHome, Seq: 9}, {Block: uSuper, Seq: 11}}}
	mark3 := &volimg.JournalMark{UUID: [16]byte{7}, Seq: 14, Block: 50}
	js := &markStub{steps: []markStep{
		{writes: map[int64]string{uSuper: "sb: clean", uJournal: "jsb: empty", uHome: "home: replayed"},
			out: &volimg.ReplayOutcome{Next: mark1}},
		// From mark1: the log no longer rewrites uHome; its version is
		// still in the log (eligible).
		{writes: map[int64]string{uSuper: "sb: clean 2", uJournal: "jsb: empty"},
			out: &volimg.ReplayOutcome{FromMark: true, Eligible: []uint64{uHome}, Next: mark2}},
		{writes: map[int64]string{uJournal: "jsb: empty"},
			out: &volimg.ReplayOutcome{FromMark: true, Next: mark3}},
	}}
	m.d.cfg.Journal = js
	cut := func(data string) (*epoch, error) {
		t.Helper()
		if err := m.writeAt(ctx, unitOf(data), 2*unitsPerBlock*UnitSize); err != nil {
			t.Fatal(err)
		}
		e, err := m.switchEpochAs(true, true)
		if err != nil || e == nil {
			t.Fatalf("switch: %v", err)
		}
		_, err = m.commitEpoch(ctx, e)
		return e, err
	}
	if _, err := cut("data 1"); err != nil {
		t.Fatal(err)
	}
	img1 := m.st.BaseRef.ImageSha
	if got := m.loadReplayMark(img1); !reflect.DeepEqual(got, mark1) {
		t.Fatalf("after the first landing the mark is %+v, want %+v", got, mark1)
	}
	if got := m.loadReplayMark("another image"); got != nil {
		t.Fatalf("a mark of another image was used: %+v", got)
	}

	if _, err := cut("data 2"); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(js.froms[1], mark1) {
		t.Fatalf("the second cut replayed from %+v, want the first cut's mark", js.froms[1])
	}
	base := &layerSet{base: m.ls.Load().base}
	for u, want := range map[int64]string{uHome: "home: replayed", uSuper: "sb: clean 2", uJournal: "jsb: empty"} {
		if got := readUnit(t, m, base, u); got != want {
			t.Fatalf("committed unit %d = %q, want %q", u, got, want)
		}
	}
	for u, want := range map[int64]string{uHome: "home: old", uSuper: "sb: needs recovery", uJournal: "jsb: start=17"} {
		if got := readUnit(t, m, nil, u); got != want {
			t.Fatalf("device unit %d = %q, want %q (what the guest wrote)", u, got, want)
		}
	}
	img2 := m.st.BaseRef.ImageSha
	if got := m.loadReplayMark(img2); !reflect.DeepEqual(got, mark2) {
		t.Fatalf("after the second landing the mark is %+v, want %+v", got, mark2)
	}

	// The third cut replays, then its commit fails: the mark on disk is
	// still the second cut's, for the base the next replay is cut over.
	fcp.fail.Store(true)
	if _, err := cut("data 3"); err == nil {
		t.Fatal("the commit landed with the control plane away")
	}
	if !reflect.DeepEqual(js.froms[2], mark2) {
		t.Fatalf("the third cut replayed from %+v, want the second cut's mark", js.froms[2])
	}
	if m.st.BaseRef.ImageSha != img2 {
		t.Fatal("the base moved under a failed commit")
	}
	if got := m.loadReplayMark(img2); !reflect.DeepEqual(got, mark2) {
		t.Fatalf("after a failed commit the mark is %+v, want the landed one %+v", got, mark2)
	}

	// A damaged mark is no mark.
	path := filepath.Join(m.dir, replayMarkFile)
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	b[len(b)/2] ^= 0xff
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatal(err)
	}
	if got := m.loadReplayMark(img2); got != nil {
		t.Fatalf("a damaged mark was used: %+v", got)
	}
}

func TestReplayMarkEncoding(t *testing.T) {
	mk := &volimg.JournalMark{UUID: [16]byte{1, 2, 3}, Seq: 1 << 31, Block: 77, Carry: []volimg.JournalCarry{{Block: 1 << 40, Seq: 5}, {Block: 0, Seq: 6}}}
	sha, got, err := decodeReplayMark(encodeReplayMark("abc", mk))
	if err != nil || sha != "abc" || !reflect.DeepEqual(got, mk) {
		t.Fatalf("round trip: %q %+v %v", sha, got, err)
	}
	b := encodeReplayMark("abc", mk)
	for _, n := range []int{0, 5, len(b) - 1} {
		if _, _, err := decodeReplayMark(b[:n]); err == nil {
			t.Fatalf("a mark cut at %d bytes decoded", n)
		}
	}
}
