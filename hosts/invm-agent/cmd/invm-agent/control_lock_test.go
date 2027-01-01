package main

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

func TestLockMemoryNeverLeavesLessThanAPlainLock(t *testing.T) {
	refused := errors.New("refused")
	const used, all = unix.MCL_CURRENT | unix.MCL_ONFAULT, unix.MCL_CURRENT
	for _, c := range []struct {
		name          string
		onfault, file error
		want          []int
	}{
		{"locked on use", nil, nil, []int{used}},
		{"a kernel without MCL_ONFAULT", unix.EINVAL, nil, []int{used, all}},
		{"its file cannot be locked", nil, refused, []int{used, all}},
	} {
		var got []int
		err := lockMemory(func(flags int) error {
			got = append(got, flags)
			if flags == used {
				return c.onfault
			}
			return nil
		}, func() error { return c.file })
		if err != nil || fmt.Sprint(got) != fmt.Sprint(c.want) {
			t.Errorf("%s: mlockall%v, %v; want %v", c.name, got, err, c.want)
		}
	}
	if err := lockMemory(func(int) error { return refused }, nil); err != refused {
		t.Errorf("nothing locked: %v, want it said", err)
	}
}

func TestFileRanges(t *testing.T) {
	// "(deleted)": the agent after an agent_upgrade replaced its file.
	const exe = "/usr/local/bin/invm-agent (deleted)"
	got, err := fileRanges(strings.NewReader(`00400000-00766000 r-xp 00000000 fd:00 75715    /usr/local/bin/invm-agent (deleted)
00766000-00aef000 r--p 00366000 fd:00 75715    /usr/local/bin/invm-agent (deleted)
00aef000-00af0000 ---p 00366000 fd:00 75715    /usr/local/bin/invm-agent (deleted)
00b4a000-02b8d000 rw-p 00000000 00:00 0
71c3045cd000-71c3046a0000 r--s 00000000 fd:00 4011    /usr/lib/modules/6.8.0-88-generic/modules.dep
7ffd0000-7ffd2000 r-xp 00000000 00:00 0 [vdso]
`), exe)
	if want := [][2]uintptr{{0x400000, 0x766000}, {0x766000, 0xaef000}}; err != nil || fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("%x, %v; want %x", got, err, want)
	}
	for _, bad := range []string{"", "10-20 r-xp 0 fd:00 7 /y\n", "zz-10 r-xp 0 fd:00 7 /x\n"} {
		if _, err := fileRanges(strings.NewReader(bad), "/x"); err == nil {
			t.Errorf("%q: no error, so nothing would lock the file", bad)
		}
	}
}

// What the kernel holds after lockAgentMemory: all of the program's file,
// locked, and next to nothing else. Asked of this test built as the agent is
// shipped (static, no race detector, whose memory would be counted too).
func TestLockAgentMemoryHoldsTheFileAndLittleElse(t *testing.T) {
	if os.Getenv("PT_TEST_LOCK") != "" {
		lockAgentMemory()
		b, err := os.ReadFile("/proc/self/smaps")
		if err != nil {
			t.Fatal(err)
		}
		fmt.Printf("SMAPS\n%s", b)
		return
	}
	var root []string
	if os.Geteuid() != 0 {
		if root = []string{"sudo", "-n"}; exec.Command("sudo", "-n", "true").Run() != nil {
			t.Skip("locking this much memory needs root")
		}
	}
	bin := t.TempDir() + "/agent.test"
	build := exec.Command("go", "test", "-c", "-o", bin, ".")
	build.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build: %v\n%s", err, out)
	}
	args := append(root, "env", "PT_TEST_LOCK=1", bin, "-test.run=^TestLockAgentMemoryHoldsTheFileAndLittleElse$")
	out, err := exec.Command(args[0], args[1:]...).CombinedOutput()
	_, smaps, ok := strings.Cut(string(out), "SMAPS\n")
	if err != nil || !ok {
		t.Fatalf("%v\n%s", err, out)
	}
	var file bool
	var size, rss, fileKB, fileHeld, otherKB int
	s := bufio.NewScanner(strings.NewReader(smaps))
	for s.Scan() {
		f := strings.Fields(s.Text())
		if len(f) < 2 {
			continue
		}
		switch f[0] {
		case "Size:":
			fmt.Sscan(f[1], &size)
		case "Rss:":
			fmt.Sscan(f[1], &rss)
		case "VmFlags:": // the last line of each mapping; "lo" is locked
			if !file {
				otherKB += rss
			} else if fileKB += size; strings.Contains(s.Text()+" ", " lo ") {
				fileHeld += rss
			}
		default:
			if strings.Contains(f[0], "-") && len(f) >= 5 {
				file = f[4] != "0"
			}
		}
	}
	t.Logf("file %d kB, resident and locked %d kB; everything else resident %d kB", fileKB, fileHeld, otherKB)
	if fileKB == 0 || fileHeld != fileKB {
		t.Errorf("%d of the file's %d kB are held: the rest would be read back from a stalled disk", fileHeld, fileKB)
	}
	if otherKB > 24<<10 {
		t.Errorf("%d kB of other memory resident: the runtime's empty tables were filled", otherKB)
	}
}
