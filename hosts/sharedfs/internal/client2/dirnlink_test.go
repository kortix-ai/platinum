package client2

import (
	"fmt"
	"math/rand"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// The subdirectory count dirc keeps (dirNlink) matches a recount of its
// entries through any sequence of sets (new names, overwrites that change
// the type), deletes (present or not) and trash names.
func TestDircSubdirCount(t *testing.T) {
	recount := func(d *dirc) int {
		n := 0
		for name, e := range d.ents {
			if e.Type == "d" && !isTrashName(name) {
				n++
			}
		}
		return n
	}
	r := rand.New(rand.NewSource(1))
	d := &dirc{ents: map[string]wire2.Dirent{}, complete: true}
	types := []string{"d", "f", "l", "d"}
	for i := 0; i < 20000; i++ {
		name := fmt.Sprintf("n%d", r.Intn(64))
		if r.Intn(8) == 0 {
			name = trashPrefix + name
		}
		if r.Intn(3) == 0 {
			d.del(name)
		} else {
			d.set(name, wire2.Dirent{Name: name, Ino: uint64(i + 2), Type: types[r.Intn(len(types))]})
		}
		if got, want := d.subdirs, recount(d); got != want {
			t.Fatalf("op %d: subdirs %d, recount %d", i, got, want)
		}
	}
	c := &Client{dirs: map[uint64]*dirc{7: d}}
	if got, want := c.dirNlink(7), uint32(2+recount(d)); got != want {
		t.Fatalf("dirNlink %d, want %d", got, want)
	}
}
