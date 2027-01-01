//go:build linux

package main

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestFullWarmSequentialAdviceRetainsResidencyOnFailure(t *testing.T) {
	for _, sparse := range []bool{false, true} {
		for _, adviceErr := range []error{nil, unix.EINVAL, unix.ENOSYS} {
			t.Run(stringName(sparse, adviceErr), func(t *testing.T) {
				path := filepath.Join(t.TempDir(), "memory")
				off := int64(0)
				if sparse {
					off = 8 << 20
				}
				writeAt(t, path, off, 2<<20)
				dropCache(t, path)
				f, err := os.Open(path)
				if err != nil {
					t.Fatal(err)
				}
				defer f.Close()
				fi, _ := f.Stat()
				calls := 0
				n, ok := warmDataExtentsAdvised(f, fi.Size(), func(fd int, start, length int64, advice int) error {
					calls++
					if fd != int(f.Fd()) || start != 0 || length != fi.Size() || advice != unix.FADV_SEQUENTIAL {
						t.Fatalf("wrong advice: %d %d %d %d", fd, start, length, advice)
					}
					if adviceErr != nil {
						return adviceErr
					}
					return unix.Fadvise(fd, start, length, advice)
				})
				if !ok {
					t.Skip("SEEK_DATA not supported")
				}
				if calls != 1 || n != 2<<20 {
					t.Fatalf("calls=%d read=%d", calls, n)
				}
				if r := residentRange(t, path, off, 2<<20); r < 0.99 {
					t.Fatalf("resident=%f", r)
				}
			})
		}
	}
}

func stringName(sparse bool, err error) string {
	name := "dense"
	if sparse {
		name = "sparse"
	}
	if err != nil {
		name += "-" + err.Error()
	} else {
		name += "-supported"
	}
	return name
}

func TestFullWarmAllHoleNeedsNoAdvice(t *testing.T) {
	path := filepath.Join(t.TempDir(), "memory")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err = f.Truncate(16 << 20); err != nil {
		t.Fatal(err)
	}
	n, ok := warmDataExtentsAdvised(f, 16<<20, func(int, int64, int64, int) error { t.Fatal("advised empty data plan"); return nil })
	if ok && n != 0 {
		t.Fatalf("all-hole read=%d", n)
	}
}
