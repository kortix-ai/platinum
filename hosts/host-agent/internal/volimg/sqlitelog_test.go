package volimg

import (
	"context"
	"fmt"
	"slices"
	"testing"
)

func TestIsSQLiteLog(t *testing.T) {
	for name, c := range map[string]struct {
		data string
		want bool
	}{
		"a -wal":                       {"\x37\x7f\x06\x82\x00\x2d\xe2\x18rest", true},
		"a -wal of the other kind":     {"\x37\x7f\x06\x83\x00\x2d\xe2\x18rest", true},
		"a hot -journal":               {"\xd9\xd5\x05\xf9\x20\xa1\x63\xd7rest", true},
		"a -journal that is done with": {"\x00\x00\x00\x00\x00\x00\x00\x00rest", false},
		"a database":                   {sqliteMagic + "rest", false},
		"a text":                       {"write-ahead", false},
		"empty":                        {"", false},
		"cut short":                    {"\x37\x7f\x06\x82", false},
	} {
		if got, err := IsSQLiteLog(&BytesFile{Data: []byte(c.data)}); err != nil || got != c.want {
			t.Errorf("%s: %v, %v", name, got, err)
		}
	}
}

// A database can itself have the name of another's -wal. It is decided whole
// then, with its own -wal. A real -wal has none, whatever lies beside it, and
// goes with its database.
func TestDriveOnlyADatabaseHasALog(t *testing.T) {
	const cp, newer = " (conflict 1970-02-19 1702)", 1 << 62
	base, other, side := at(1, "base"), at(6, "other"), at(9, "side")
	f := func(vid string, mtime, size int) string { return fmt.Sprintf("f:%s@%d:%d", vid, mtime, size) }
	// A size from 50 to 59 is that of a database, and any other that of a log.
	for _, c := range []struct {
		name    string
		H, B, M spec
		want    []string
	}{
		{"both have changed the database", spec{"x-wal": f(other, newer, 52), "x-wal-wal": f(other, 6, 62)}, spec{"x-wal": f(base, 1, 51), "x-wal-wal": f(base, 1, 61)}, spec{"x-wal": f(side, 7, 53), "x-wal-wal": f(side, 7, 63)},
			[]string{"x-wal=52", "x-wal-wal=62", "x-wal" + cp + "=53", "x-wal" + cp + "-wal=63"}},
		{"only the job has the database", spec{"x-wal-wal": f(other, newer, 62)}, spec{}, spec{"x-wal": f(side, 7, 53), "x-wal-wal": f(side, 7, 63)},
			[]string{"x-wal-wal=62", "x-wal" + cp + "=53", "x-wal" + cp + "-wal=63"}},
		{"only head has the database", spec{"x-wal": f(other, 6, 52), "x-wal-wal": f(other, 6, 62)}, spec{}, spec{"x-wal-wal": f(side, 7, 63)},
			[]string{"x-wal-wal=63", "x-wal" + cp + "=52", "x-wal" + cp + "-wal=62"}},
		{"it is a log, and head's has grown", spec{"x": f(base, 1, 50), "x-wal": f(other, newer, 62)}, spec{"x": f(base, 1, 50), "x-wal": f(base, 1, 61)}, spec{"x": f(base, 1, 50), "x-wal": f(base, 1, 61), "x-wal-wal": f(side, 7, 73)},
			[]string{"x=50", "x-wal=62", "x-wal-wal=73"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			ctx, st := context.Background(), NewMemStore()
			h, b, m := NewHeadView(buildIndex(t, st, c.H)), buildIndex(t, st, c.B), buildIndex(t, st, c.M)
			changes, err := Diff(ctx, b, m)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := PlanJobOpts(ctx, h, b, m, changes, "", PlanOpts{KeepBoth: true, SideVid: vidOf(side), BaseVid: vidOf(base),
				IsLog: func(_ context.Context, f FileRef) (bool, error) { return f.E.Size/10 != 5, nil }}); err != nil {
				t.Fatal(err)
			}
			var got []string
			for p := range flatten(t, h) {
				e, _, _ := h.Lookup(ctx, p)
				got = append(got, fmt.Sprintf("%s=%d", p, e.Size))
			}
			if slices.Sort(got); !slices.Equal(got, slices.Sorted(slices.Values(c.want))) {
				t.Errorf("head has %v, want %v", got, c.want)
			}
		})
	}
}
