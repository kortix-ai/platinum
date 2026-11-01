package main

import (
	"reflect"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A gc on the writer replaced its loose objects with a pack. A sync of
// another mount writes the pack before the refs and before every other
// file, and removes the loose objects only after the writes: a pass cut
// short never leaves the repo with refs and no objects.
func TestVolSyncGitOrder(t *testing.T) {
	dels := []volimg.Change{
		{Path: "repo/.git/objects/ac/d73a7bb471", Del: true},
		{Path: "w/rw0/f1.txt", Del: true},
		{Path: "repo/.git/refs/heads/main", Del: true},
		{Path: "repo/.git/objects/ac", Del: true},
		{Path: ".git/objects/pack/pack-old.pack", Del: true},
		{Path: "a.git/x", Del: true},
	}
	first, later := volSyncLateDels(dels, nil)
	if len(first) != 0 {
		t.Fatalf("removed first = %v, want none", volChangePaths(first))
	}
	if got, want := volChangePaths(later), volChangePaths(dels); !reflect.DeepEqual(got, want) {
		t.Fatalf("removed after the writes = %v, want %v (in their order)", got, want)
	}

	e := &volimg.Entry{}
	staged := []volStageItem{
		{path: "big/d1/f1", e: e},
		{path: "repo/.git/packed-refs", e: e},
		{path: "repo/src/a.txt", e: e},
		{path: "repo/.git/refs/heads/main", e: e},
		{path: "repo/.git/objects/pack/pack-new.pack", e: e},
		{path: "big/d1/f2", e: e},
		{path: "repo/.git/objects/pack/pack-new.idx", e: e},
	}
	volSyncStageOrder(staged)
	var got []string
	for _, it := range staged {
		got = append(got, it.path)
	}
	want := []string{
		"repo/.git/objects/pack/pack-new.pack", "repo/.git/objects/pack/pack-new.idx",
		"repo/.git/packed-refs", "repo/.git/refs/heads/main",
		"big/d1/f1", "repo/src/a.txt", "big/d1/f2",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("staged order = %v, want %v", got, want)
	}
}

func volChangePaths(chs []volimg.Change) []string {
	var out []string
	for _, ch := range chs {
		out = append(out, ch.Path)
	}
	return out
}
