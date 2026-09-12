//go:build linux

package cas

import (
	"testing"
	"unsafe"
)

// The ioctl argument is a raw struct handed to the kernel, so its layout and
// the request number ARE the API. Get either wrong and the kernel either
// rejects the call (silent fallback to copying — the feature quietly does
// nothing) or clones from the wrong offsets. Neither shows up as a test
// failure anywhere else, and this check needs no reflink filesystem, so it runs
// on every CI runner including the ext4 ones.
func TestFileCloneRangeABI(t *testing.T) {
	var a fileCloneRange

	if got := unsafe.Sizeof(a); got != 32 {
		t.Fatalf("sizeof(fileCloneRange)=%d, kernel struct file_clone_range is 32 bytes", got)
	}
	for _, f := range []struct {
		name string
		off  uintptr
		want uintptr
	}{
		{"srcFd", unsafe.Offsetof(a.srcFd), 0},
		{"srcOffset", unsafe.Offsetof(a.srcOffset), 8},
		{"srcLength", unsafe.Offsetof(a.srcLength), 16},
		{"destOffset", unsafe.Offsetof(a.destOffset), 24},
	} {
		if f.off != f.want {
			t.Errorf("field %s at offset %d, want %d — field order is passed straight to ioctl(2)", f.name, f.off, f.want)
		}
	}

	// FICLONERANGE = _IOW(0x94, 13, struct file_clone_range), recomputed from
	// the asm-generic macro rather than restating the literal.
	const iocWrite = 1
	want := uintptr(iocWrite)<<30 | unsafe.Sizeof(a)<<16 | 0x94<<8 | 13
	if uintptr(ficloneRange) != want {
		t.Fatalf("ficloneRange=%#x, _IOW(0x94, 13, file_clone_range)=%#x", ficloneRange, want)
	}
}
