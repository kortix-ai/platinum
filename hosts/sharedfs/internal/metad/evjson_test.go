package metad

import (
	"bytes"
	"math/rand"
	"reflect"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// The hand-built frame is byte-identical to encoding/json's.
func TestEventsFrameMatchesJSON(t *testing.T) {
	r := rand.New(rand.NewSource(3))
	strs := []string{"", "a", "file.txt", "q\"uo\\te", "<&>", "tab\tnl\n", "ünï", string([]byte{0xff, 0xfe, 'x'}), " ", "x\x00y"}
	pick := func() string { return strs[r.Intn(len(strs))] }
	for n := 0; n < 300; n++ {
		var evs []wire2.Event
		for i := r.Intn(5); i > 0; i-- {
			e := wire2.Event{Stamp: pick(), Kind: pick(), By: pick(), Epoch: pick(), Name: pick(), Name2: pick(), Overwrote: pick()}
			if r.Intn(2) == 0 {
				e.Parent, e.Parent2, e.Ino, e.Ino2, e.Flags, e.Prev, e.WallNs = r.Uint64(), uint64(r.Intn(3)), r.Uint64(), 0, uint32(r.Intn(3)), uint64(r.Intn(2)), r.Int63()-r.Int63()
			}
			if r.Intn(2) == 0 {
				in := &wire2.Inode{Ino: r.Uint64(), Type: pick(), Mode: r.Uint32(), Uid: r.Uint32(), Gid: 0, Size: -r.Int63(), Mtime: r.Int63(),
					Nlink: 1, Ver: 3, NChunks: r.Intn(3) - 1, Target: pick(), C1: pick(), Writer: "never on the wire"}
				if r.Intn(2) == 0 {
					in.Inline = make([]byte, r.Intn(40))
					r.Read(in.Inline)
				}
				e.Inode = in
			}
			evs = append(evs, e)
		}
		head := pick()
		var want bytes.Buffer
		wire.WriteFrame(&want, wire2.FEvents, wire2.Events{Events: evs, Head: head})
		if got := eventsFrame(evs, head); !bytes.Equal(got, want.Bytes()) {
			t.Fatalf("mismatch:\n got %q\nwant %q", got, want.Bytes())
		}
	}
}

// Every field of Event and Inode, set to a non-zero value by reflection,
// comes out exactly as encoding/json writes it: a field added to wire2 later
// that the hand encoder does not know fails here instead of vanishing from
// every event frame.
func TestEventsFrameCoversEveryField(t *testing.T) {
	fill := func(v reflect.Value) {
		for i := 0; i < v.NumField(); i++ {
			f := v.Field(i)
			if !f.CanSet() {
				continue
			}
			switch f.Kind() {
			case reflect.String:
				f.SetString("s" + v.Type().Field(i).Name)
			case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
				f.SetInt(int64(7 + i))
			case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
				f.SetUint(uint64(9 + i))
			case reflect.Bool:
				f.SetBool(true)
			case reflect.Slice:
				if f.Type().Elem().Kind() == reflect.Uint8 {
					f.SetBytes([]byte{1, 2, 3})
				}
			}
		}
	}
	in := &wire2.Inode{}
	fill(reflect.ValueOf(in).Elem())
	e := wire2.Event{}
	fill(reflect.ValueOf(&e).Elem())
	e.Inode = in
	var want bytes.Buffer
	wire.WriteFrame(&want, wire2.FEvents, wire2.Events{Events: []wire2.Event{e}, Head: "h"})
	if got := eventsFrame([]wire2.Event{e}, "h"); !bytes.Equal(got, want.Bytes()) {
		t.Fatalf("a wire2 field is not encoded by hand:\n got %q\nwant %q", got, want.Bytes())
	}
}
