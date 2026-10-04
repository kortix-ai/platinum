package main

import (
	"errors"
	"fmt"
	"reflect"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// Only a placed file or link copy the delta did not decide is looked up in
// the image: absent, it is a removed copy; present, the base already holds
// it. Both are settled. A lookup error fails the commit (it retries).
func TestVolRemovedCopies(t *testing.T) {
	const v = "01J00000000000000000000000"
	adopt := []vold.AdoptEntry{
		{Path: "gone", Vid: v, PlacedAt: 1},
		{Path: "here", Vid: v, PlacedAt: 1},
		{Path: "decided", Vid: v, PlacedAt: 1},
		{Path: "unplaced", Vid: v},
		{Path: "dir", Vid: v, PlacedAt: 1, Dir: true},
		{Path: "del", Vid: v, PlacedAt: 1, Gone: true},
		{Path: "pending", Vid: v, PlacedAt: 1, Pending: true},
		{Path: "badvid", Vid: "x", PlacedAt: 1},
		{Path: "../up", Vid: v, PlacedAt: 1},
	}
	var asked []string
	exists := func(p string) (bool, error) {
		asked = append(asked, p)
		return p == "here", nil
	}
	removed, settled, err := volRemovedCopies(adopt, []string{"decided"}, exists)
	if err != nil {
		t.Fatal(err)
	}
	if want := []vold.RemovedCopy{{Path: "gone", Vid: v}}; !reflect.DeepEqual(removed, want) {
		t.Fatalf("removed %v, want %v", removed, want)
	}
	if want := []string{"gone", "here"}; !reflect.DeepEqual(settled, want) || !reflect.DeepEqual(asked, want) {
		t.Fatalf("settled %v asked %v, want %v", settled, asked, want)
	}
	if _, _, err := volRemovedCopies(adopt, nil, func(string) (bool, error) { return false, errors.New("io") }); err == nil {
		t.Fatal("a lookup error must fail the commit")
	}
	// Past the bound the rest stay recorded (not settled) for the next commit.
	var many []vold.AdoptEntry
	for i := 0; i < volRemovedMax+3; i++ {
		many = append(many, vold.AdoptEntry{Path: fmt.Sprintf("f%d", i), Vid: v, PlacedAt: 1})
	}
	removed, settled, _ = volRemovedCopies(many, nil, func(string) (bool, error) { return false, nil })
	if len(removed) != volRemovedMax || len(settled) != volRemovedMax {
		t.Fatalf("removed %d settled %d, want %d", len(removed), len(settled), volRemovedMax)
	}
}
