//go:build linux

package client2

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// lateMounts: two mounts, and the file that makes every save of the first fail
// while it is there.
func lateMounts(t *testing.T) (ms []string, fault string) {
	ms = fuseMountsX(t, 2, "pubfault")
	var n int
	fmt.Sscanf(filepath.Base(filepath.Dir(ms[0])), "%d", &n) // the mount's cache folder is the next one
	return ms, filepath.Join(filepath.Dir(filepath.Dir(ms[0])), fmt.Sprintf("%03d", n+1), "pubfault")
}

func putFile(t *testing.T, p string, b []byte) {
	t.Helper()
	if err := os.WriteFile(p, b, 0o644); err != nil {
		t.Fatal(err)
	}
}

func getFile(t *testing.T, p string) []byte {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// writeAt is a program that writes data at off, and what its close said.
func writeAt(t *testing.T, p, data string, off int64) error {
	t.Helper()
	f, err := os.OpenFile(p, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteAt([]byte(data), off); err != nil {
		t.Fatal(err)
	}
	return f.Close()
}

// Through the kernel: a program whose close fails ends, and what it wrote is saved
// with what the next program here writes. If the other mount has saved the file
// since, it is not, and what a program here reads is the other's, also from pages
// the kernel had of ours.
func TestFUSEAFileWhoseLastCloseFailed(t *testing.T) {
	ms, fault := lateMounts(t)
	for _, size := range []int{5000, 2<<20 + 5000} {
		for _, theirs := range []bool{false, true} {
			t.Run(fmt.Sprintf("%d bytes, the other mount saves it too: %v", size, theirs), func(t *testing.T) {
				name := fmt.Sprintf("f%d%v", size, theirs)
				here, there := filepath.Join(ms[0], name), filepath.Join(ms[1], name)
				old := bytes.Repeat([]byte("."), size)
				ours := append([]byte("ours"), old[4:]...)
				putFile(t, there, old)
				both := func(want []byte) {
					t.Helper()
					inTime(t, func() bool { return bytes.Equal(getFile(t, here), want) && bytes.Equal(getFile(t, there), want) })
				}
				both(old)
				putFile(t, fault, nil)
				if writeAt(t, here, "ours", 0) == nil {
					t.Fatal("the close says that it has saved")
				}
				if !bytes.Equal(getFile(t, here), ours) || !bytes.Equal(getFile(t, there), old) {
					t.Fatal("unsaved bytes are not where they belong")
				}
				want := ours
				if theirs {
					want = append([]byte("them"), old[4:]...)
					putFile(t, there, want)
				}
				os.Remove(fault)
				if theirs {
					both(want)
				}
				if err := writeAt(t, here, "next", 10); err != nil {
					t.Fatal(err)
				}
				copy(want[10:], "next")
				both(want)
			})
		}
	}
}

// A truncate by the file's path has no close. One that cannot be saved goes along
// with the next, and does not bring back what the other mount has saved over.
func TestFUSEATruncateOfAFileThatCannotBeSaved(t *testing.T) {
	ms, fault := lateMounts(t)
	here, there := filepath.Join(ms[0], "f"), filepath.Join(ms[1], "f")
	both := func(want string) {
		t.Helper()
		inTime(t, func() bool { return string(getFile(t, here)) == want && string(getFile(t, there)) == want })
	}
	putFile(t, there, []byte("before...."))
	both("before....")
	putFile(t, fault, nil)
	if err := os.Truncate(here, 6); err == nil {
		t.Fatal("the truncate says that it has saved")
	}
	if got := getFile(t, there); string(got) != "before...." {
		t.Fatalf("the other mount reads %q", got)
	}
	os.Remove(fault)
	if err := os.Truncate(here, 7); err != nil {
		t.Fatal(err)
	}
	both("before\x00")

	putFile(t, fault, nil)
	if err := os.Truncate(here, 3); err == nil {
		t.Fatal("the truncate says that it has saved")
	}
	putFile(t, there, []byte("their longer one"))
	os.Remove(fault)
	if err := writeAt(t, here, "next", 6); err != nil {
		t.Fatal(err)
	}
	both("their nexter one")

	putFile(t, fault, nil)
	if writeAt(t, here, "ours", 0) == nil {
		t.Fatal("the close says that it has saved")
	}
	putFile(t, there, []byte("theirs"))
	os.Remove(fault)
	if err := os.Truncate(here, 5); err != nil {
		t.Fatal(err)
	}
	both("their")
}

// A save had no answer, and its program has ended. The other mount saves the file. A
// program here that has the file open all the while reads the other's bytes as soon
// as it is known that ours are not saved, and not ours from the kernel's pages.
func TestFUSEAReaderOfAFileWhoseSaveHadNoAnswer(t *testing.T) {
	var way *door
	ms, _ := fuseClients(t, 2, func(c *Config) {
		c.NoLeases = true
		if way == nil {
			way = newDoor(t, c.Metad)
			c.Metad, c.ReqTimeout = way.addr, time.Second
		}
	})
	here, there := filepath.Join(ms[0], "f"), filepath.Join(ms[1], "f")
	putFile(t, there, []byte("before...."))
	inTime(t, func() bool { b, _ := os.ReadFile(here); return string(b) == "before...." })
	r, err := os.Open(here)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	reads := func() string {
		b := make([]byte, 100)
		n, _ := r.ReadAt(b, 0)
		return string(b[:n])
	}
	w, err := os.OpenFile(here, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.WriteString("ours"); err != nil {
		t.Fatal(err)
	}
	way.Lock()
	err = w.Close()
	putFile(t, there, []byte("their longer one"))
	time.Sleep(300 * time.Millisecond) // the news of it is here
	kept := reads()
	way.Unlock()
	if err == nil || kept != "oursre...." {
		t.Errorf("close: %v, and then a program here reads %q", err, kept)
	}
	inTime(t, func() bool { return reads() == "their longer one" })
}
