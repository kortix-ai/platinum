package checker

import (
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// An op metad's admission control shed (EBUSY "...shed...") did nothing, so
// Check skips it as a no-op. That is only sound if Check still FLAGS a shed
// op whose effect shows up: here a committed create (and, separately, a
// create of a client that then went silent) is relabelled as shed, so the
// history claims "nothing done" while metad's streams and final tree show it.
func TestShedOpWithAnEffectIsFlagged(t *testing.T) {
	ops, subs, final := runShort(t)
	if r := Check(ops, subs, final); len(r.Anomalies) != 0 {
		t.Fatalf("clean history has anomalies: %v", r.Anomalies[:min(3, len(r.Anomalies))])
	}
	start := ""
	for _, s := range subs {
		start = max(start, s.Start)
	}
	var victim *Op // a create the subscribers saw (after they started)
	for _, o := range ops {
		if o.Resp != nil && o.Resp.Stamp > start && o.Req.Op == wire2.OCreate {
			victim = o
			break
		}
	}
	saved := *victim.Resp
	victim.Resp.Errno, victim.Resp.Stamp, victim.Resp.Detail = wire2.EBUSY, "", "metad overloaded: shared op shed, retry"
	r := Check(ops, subs, final)
	if r.Shed != 1 {
		t.Fatalf("shed ops counted %d, want 1", r.Shed)
	}
	named := false
	for _, a := range r.Anomalies {
		named = named || strings.Contains(a, "shed")
	}
	if len(r.Anomalies) == 0 || !named {
		t.Fatalf("a shed op whose create committed: anomalies %v (want one naming the shed op)", r.Anomalies)
	}
	// the same with no stream evidence (no subscriber saw its event): the
	// final tree still has the file the history says was never made
	if r := Check(ops, nil, final); len(r.Anomalies) == 0 {
		t.Fatal("a shed op whose create committed (final tree only): no anomaly")
	}
	// a client epoch that also has an op of unknown outcome must not get
	// the shed op's event attributed to that op
	ghost := &Op{Client: victim.Client, Epoch: victim.Epoch, Req: wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlink, Parent: victim.Req.Parent, Name: "no-such-name"}},
		Inv: victim.Cmp + 1}
	r = Check(append(ops, ghost), subs, final)
	named = false
	for _, a := range r.Anomalies {
		named = named || strings.Contains(a, "shed")
	}
	if !named {
		t.Fatalf("shed op's event absorbed by an unknown op: anomalies %v", r.Anomalies)
	}
	*victim.Resp = saved
	if r := Check(ops, subs, final); len(r.Anomalies) != 0 {
		t.Fatalf("restored history has anomalies: %v", r.Anomalies)
	}
}
