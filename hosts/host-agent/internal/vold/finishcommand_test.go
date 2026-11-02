//go:build linux

package vold

import (
	"context"
	"encoding/json"
	"slices"
	"testing"
	"time"
)

// finishCP finishes the commands a commit carries when it lands on the
// head, as the control plane does (apps/api vol/commits.ts finish), or,
// old, ignores the field as a control plane without it does.
type finishCP struct {
	fastCP
	old bool
}

func (c *finishCP) SubmitCommit(ctx context.Context, r CommitReq) (CommitResp, error) {
	resp, err := c.fastCP.SubmitCommit(ctx, r)
	if err == nil && !c.old && r.Command != nil {
		resp.CommandsFinished = append([]string(nil), r.Command.IDs...)
	}
	return resp, err
}

func newFinishMount(t *testing.T, old bool) (*Mount, *finishCP) {
	t.Helper()
	m, _, _ := newFastMount(t, 4*BlockSize, false)
	cp := &finishCP{fastCP: *newFastCP(), old: old}
	m.d.cfg.CP = cp
	m.d.cfg.Guest = &fakeGuest{caps: []string{GuestCap}}
	m.d.mounts[m.key()] = m
	m.startLoop()
	return m, cp
}

func wire(t *testing.T, r CommitResult) string {
	t.Helper()
	r.Ref, r.HeadRef, r.Finished = nil, nil, nil
	b, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// An explicit commit names its command with the submit, and the result it
// plans for a fast-forward. A control plane that finished the command with
// it is answered with exactly that result: what host-agent then completes
// the command with is what the control plane recorded.
func TestCommitSendsItsCommandAndAnswersWithTheRecordedResult(t *testing.T) {
	m, cp := newFinishMount(t, false)
	if err := m.writeAt(context.Background(), []byte("saved by the api"), 3*UnitSize); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	res, err := m.Commit(ctx, m.d.cfg.Guest, CommitOpts{Reason: "api", WaitMerge: true, CommandID: "cmd_one"})
	if err != nil {
		t.Fatal(err)
	}
	cp.mu.Lock()
	reqs := append([]CommitReq(nil), cp.reqs...)
	cp.mu.Unlock()
	if len(reqs) != 1 || reqs[0].Command == nil {
		t.Fatalf("submits %+v: want one carrying its command", reqs)
	}
	c := reqs[0].Command
	if !slices.Equal(c.IDs, []string{"cmd_one"}) {
		t.Fatalf("command ids %v", c.IDs)
	}
	if c.Result.CommitID != reqs[0].CommitID || c.Result.Outcome != "fast" || c.Result.HeadCommitID != reqs[0].CommitID || c.Result.MergeJobID != "" ||
		c.Result.Ref != nil || c.Result.Finished != nil {
		t.Fatalf("planned result %+v for commit %s", c.Result, reqs[0].CommitID)
	}
	if !slices.Equal(res.Finished, []string{"cmd_one"}) {
		t.Fatalf("finished %v, want the command", res.Finished)
	}
	if got, want := wire(t, res), wire(t, c.Result); got != want {
		t.Fatalf("answer %s, recorded %s", got, want)
	}
	if res.Ref == nil || res.Ref.CommitID != reqs[0].CommitID {
		t.Fatalf("ref %+v", res.Ref)
	}
}

// A control plane that does not know the field finishes nothing: the
// result is the commit's own, and host-agent completes the command.
func TestOldControlPlaneLeavesTheCommandToTheHost(t *testing.T) {
	m, cp := newFinishMount(t, true)
	if err := m.writeAt(context.Background(), []byte("saved by the api"), 3*UnitSize); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	res, err := m.Commit(ctx, m.d.cfg.Guest, CommitOpts{Reason: "api", WaitMerge: true, CommandID: "cmd_old"})
	if err != nil {
		t.Fatal(err)
	}
	if res.Outcome != "fast" || res.Finished != nil || res.CommitID == "" || res.HeadCommitID != res.CommitID {
		t.Fatalf("result %+v", res)
	}
	cp.mu.Lock()
	n := len(cp.reqs)
	cp.mu.Unlock()
	if n != 1 {
		t.Fatalf("%d submits", n)
	}
}

// A commit no command asked for (a background commit, an old host-agent's
// API commit) sends none.
func TestCommitWithoutACommandSendsNone(t *testing.T) {
	m, cp := newFinishMount(t, false)
	if err := m.writeAt(context.Background(), []byte("saved"), 3*UnitSize); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	res, err := m.Commit(ctx, m.d.cfg.Guest, CommitOpts{Reason: "api", WaitMerge: true})
	if err != nil {
		t.Fatal(err)
	}
	cp.mu.Lock()
	defer cp.mu.Unlock()
	if len(cp.reqs) != 1 || cp.reqs[0].Command != nil || res.Finished != nil {
		t.Fatalf("submits %+v, result %+v", cp.reqs, res)
	}
}

// Only a fast-forward finishes a command, and only the ids that were sent.
func TestFinishedOfTakesOnlyAFastForwardOfSentIDs(t *testing.T) {
	fin := &commitFinish{ids: []string{"cmd_a", "cmd_b"}}
	for _, c := range []struct {
		name string
		fin  *commitFinish
		resp CommitResp
		want []string
	}{
		{"fast", fin, CommitResp{Outcome: "fast", CommandsFinished: []string{"cmd_b", "cmd_a"}}, []string{"cmd_b", "cmd_a"}},
		{"queued", fin, CommitResp{Outcome: "queued", CommandsFinished: []string{"cmd_a"}}, nil},
		{"noop", fin, CommitResp{Outcome: "noop", CommandsFinished: []string{"cmd_a"}}, nil},
		{"unsent and repeated", fin, CommitResp{Outcome: "fast", CommandsFinished: []string{"cmd_x", "cmd_a", "cmd_a"}}, []string{"cmd_a"}},
		{"none sent", nil, CommitResp{Outcome: "fast", CommandsFinished: []string{"cmd_a"}}, nil},
		{"old control plane", fin, CommitResp{Outcome: "fast"}, nil},
	} {
		if got := finishedOf(c.fin, c.resp); !slices.Equal(got, c.want) {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}

// The request a new host-agent sends decodes in a daemon that predates the
// field (the agent can restart onto a daemon of the old build), and the
// result a new daemon returns decodes in an old agent.
func TestCommandFieldsAreIgnoredAcrossVersions(t *testing.T) {
	b, _ := json.Marshal(genReq{Gen: 2, Opts: CommitOpts{Reason: "api", WaitMerge: true, CommandID: "cmd_1"}})
	var old struct {
		Gen  int `json:"gen"`
		Opts struct {
			Reason    string
			WaitMerge bool
		} `json:"opts"`
	}
	if err := json.Unmarshal(b, &old); err != nil || old.Gen != 2 || old.Opts.Reason != "api" || !old.Opts.WaitMerge {
		t.Fatalf("old daemon decoded %s as %+v: %v", b, old, err)
	}
	var opts CommitOpts
	if err := json.Unmarshal([]byte(`{"Reason":"api","WaitMerge":true}`), &opts); err != nil || opts.CommandID != "" {
		t.Fatalf("an old agent's opts: %+v %v", opts, err)
	}
}

// Two commands answered by one try: the submit names both, each is told of
// its own command only, and a waiter without one is told of none.
func TestOneTryFinishesEveryCommandItAnswers(t *testing.T) {
	m, cp := newFinishMount(t, false)
	if err := m.writeAt(context.Background(), []byte("saved by two callers"), 3*UnitSize); err != nil {
		t.Fatal(err)
	}
	m.Hold(time.Minute) // the waiters gather behind the hold
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	type out struct {
		id  string
		res CommitResult
		err error
	}
	outs := make(chan out, 3)
	for _, id := range []string{"cmd_a", "cmd_b", ""} {
		go func() {
			r, err := m.Commit(ctx, m.d.cfg.Guest, CommitOpts{Reason: "api", WaitMerge: true, CommandID: id})
			outs <- out{id, r, err}
		}()
	}
	time.Sleep(300 * time.Millisecond)
	m.ReleaseHolds()
	var commitID string
	for range 3 {
		o := <-outs
		if o.err != nil {
			t.Fatalf("%q: %v", o.id, o.err)
		}
		if commitID == "" {
			commitID = o.res.CommitID
		}
		if o.res.CommitID != commitID {
			t.Fatalf("answered by two commits: %s and %s", commitID, o.res.CommitID)
		}
		want := []string{o.id}
		if o.id == "" {
			want = nil
		}
		if !slices.Equal(o.res.Finished, want) {
			t.Fatalf("%q told of %v", o.id, o.res.Finished)
		}
	}
	cp.mu.Lock()
	defer cp.mu.Unlock()
	if len(cp.reqs) != 1 || cp.reqs[0].Command == nil {
		t.Fatalf("submits %+v", cp.reqs)
	}
	ids := slices.Clone(cp.reqs[0].Command.IDs)
	slices.Sort(ids)
	if !slices.Equal(ids, []string{"cmd_a", "cmd_b"}) {
		t.Fatalf("submit named %v", ids)
	}
}
