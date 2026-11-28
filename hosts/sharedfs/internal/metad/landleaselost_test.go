package metad

import (
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A land whose lease is lost between staging and flip (broken by a writer
// after it expired) answers EBUSY ("nothing visible changed; re-run"), not
// EIO: the caller's re-run loop retries EBUSY.
func TestLandLeaseLostIsEBUSY(t *testing.T) {
	e := newEnv(t, nil)
	p := e.dial("lll", "P", false, "")
	p.fork("lll-a", "")
	a := e.dial("lll-a", "A", false, "")
	a.ok(create(root, "f"))
	k, err := volKeys(e.kv, e.prefix, "lll", false)
	if err != nil {
		t.Fatal(err)
	}
	testLandAfterStage = func() error {
		// the land's root lease is gone (broken by another client)
		_, _, _, err := e.kv.Update(func(tx Tx) (any, error) {
			tx.Clear(k.lease(wire2.RootIno))
			return nil, nil
		})
		return err
	}
	defer func() { testLandAfterStage = nil }()
	ap := p.landOp("lll-a", wire2.LandApply, "")
	if ap.Errno != wire2.EBUSY {
		t.Fatalf("land after its lease was lost: errno %d %q, want EBUSY", ap.Errno, ap.Detail)
	}
	testLandAfterStage = nil
	if ap := p.landOp("lll-a", wire2.LandApply, ""); ap.Errno != 0 {
		t.Fatalf("re-run: %d %s", ap.Errno, ap.Detail)
	}
}
