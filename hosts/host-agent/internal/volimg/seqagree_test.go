package volimg

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"testing"
)

// The sequencer stream (docs/internal/volume-node-share-plan.md, P3) serves
// a change only where the merge would apply it to the log's head without
// deciding anything (apps/api/src/vol/seqStream.test.ts checks that against
// the reference model, vol/mergeModel.ts, over random multi-replica
// histories). The merge that ships is this planner, so it is held to the
// model on the same ops: testdata/seqagree.json is every case the model
// produced there (a head, one replica's view of the op's path and folder,
// that view changed by the op), with the head and the reports the model
// says. The TypeScript test fails when the fixture is not what the model
// says now; this one fails when the planner does not agree with it.
func TestPlannerAgreesWithTheModelOnStreamOps(t *testing.T) {
	raw, err := os.ReadFile("testdata/seqagree.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		H, B, M, Want      spec
		Overwrote, Skipped []string
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases) < 100 {
		t.Fatalf("only %d cases in the fixture", len(cases))
	}
	ctx := context.Background()
	for i, tc := range cases {
		t.Run(fmt.Sprint(i), func(t *testing.T) {
			st := NewMemStore()
			h := NewHeadView(buildIndex(t, st, tc.H))
			b := buildIndex(t, st, tc.B)
			m := buildIndex(t, st, tc.M)
			changes, err := Diff(ctx, b, m)
			if err != nil {
				t.Fatal(err)
			}
			plan, err := PlanJob(ctx, h, b, m, changes, "")
			if err != nil {
				t.Fatal(err)
			}
			if tc.Want == nil {
				tc.Want = spec{}
			}
			if got := flatten(t, h); !reflect.DeepEqual(got, tc.Want) {
				t.Fatalf("H %v B %v M %v: head\n got %v\nwant %v", tc.H, tc.B, tc.M, got, tc.Want)
			}
			if g, w := reports(plan.Overwritten), tc.Overwrote; fmt.Sprint(g) != fmt.Sprint(w) {
				t.Fatalf("H %v B %v M %v: overwritten got %v want %v", tc.H, tc.B, tc.M, g, w)
			}
			if g, w := reports(plan.Skipped), tc.Skipped; fmt.Sprint(g) != fmt.Sprint(w) {
				t.Fatalf("H %v B %v M %v: skipped got %v want %v", tc.H, tc.B, tc.M, g, w)
			}
		})
	}
}
