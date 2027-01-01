package metad

import "testing"

func TestWriterAdmissionCap(t *testing.T) {
	old := MaxWritersPerVolume
	MaxWritersPerVolume = 2
	t.Cleanup(func() { MaxWritersPerVolume = old })
	var w writerAdmit
	if err := w.admit("v", "a"); err != nil {
		t.Fatal(err)
	}
	if err := w.admit("v", "a"); err != nil { // a second conn of one mount is the same writer
		t.Fatal(err)
	}
	if err := w.admit("v", "b"); err != nil {
		t.Fatal(err)
	}
	if err := w.admit("v", "c"); err == nil {
		t.Fatal("third writer admitted past a cap of 2")
	}
	if err := w.admit("w", "c"); err != nil { // other volumes are separate
		t.Fatal(err)
	}
	w.release("v", "b")
	if err := w.admit("v", "c"); err != nil {
		t.Fatalf("a freed slot was not reusable: %v", err)
	}
}
