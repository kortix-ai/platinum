package main

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// fakeNetTools puts recording stand-ins for ip and nft first on PATH and points
// netClassDir at an empty directory. nft answers `list chain` for the per-TAP
// egress chain with chainAnswer: "present", "absent" or "error".
func fakeNetTools(t *testing.T, chainAnswer string) (calls func() []string, sysDir string) {
	t.Helper()
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		t.Skip("needs a POSIX shell")
	}
	bin, sys := t.TempDir(), t.TempDir()
	log := filepath.Join(bin, "calls")
	ip := "#!/bin/sh\nif [ \"$1\" = -batch ]; then echo \"ip -batch: $(tr '\\n' ';')\" >> " + log + "; else echo \"ip $*\" >> " + log + "; fi\n"
	nft := "#!/bin/sh\necho \"nft $*\" >> " + log + "\n" +
		"case \"$*\" in\n" +
		"  'list chain inet platinum_filter egress_'*)\n" +
		"    case " + chainAnswer + " in present) exit 0 ;; absent) echo 'Error: No such file or directory' >&2; exit 1 ;; *) echo 'Error: netlink: Operation not permitted' >&2; exit 1 ;; esac ;;\n" +
		"esac\nexit 0\n"
	for name, body := range map[string]string{"ip": ip, "nft": nft} {
		if err := os.WriteFile(filepath.Join(bin, name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	prev := netClassDir
	netClassDir = sys
	t.Cleanup(func() { netClassDir = prev })
	return func() []string {
		b, _ := os.ReadFile(log)
		return strings.Split(strings.TrimSpace(string(b)), "\n")
	}, sys
}

func countPrefix(calls []string, prefix string) int {
	n := 0
	for _, c := range calls {
		if strings.HasPrefix(c, prefix) {
			n++
		}
	}
	return n
}

func TestSetupTAPSkipsTheDeleteWhenTheLinkIsAbsentAndJoinsInOneIPProcess(t *testing.T) {
	calls, _ := fakeNetTools(t, "absent")
	if err := setupTAP("pt-tap-t1", "02:42:00:00:01:02", "10.42.1.2"); err != nil {
		t.Fatal(err)
	}
	got := calls()
	if n := countPrefix(got, "ip link del"); n != 0 {
		t.Fatalf("an absent link must not be deleted: %v", got)
	}
	if n := countPrefix(got, "ip tuntap add dev pt-tap-t1 mode tap"); n != 1 {
		t.Fatalf("want one tuntap add, got %v", got)
	}
	var batch string
	for _, c := range got {
		if strings.HasPrefix(c, "ip -batch: ") {
			batch = c
		}
	}
	master := strings.Index(batch, "link set dev pt-tap-t1 master "+bridgeName)
	up := strings.Index(batch, "link set dev pt-tap-t1 up")
	if master < 0 || up < 0 || master > up {
		t.Fatalf("master then up must run in one ip process, in that order: %q (all calls %v)", batch, got)
	}
	if n := countPrefix(got, "ip link set"); n != 0 {
		t.Fatalf("master/up must not be separate ip processes: %v", got)
	}
}

func TestSetupTAPStillDeletesAnOrphanLink(t *testing.T) {
	calls, sys := fakeNetTools(t, "absent")
	if err := os.Mkdir(filepath.Join(sys, "pt-tap-t2"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := setupTAP("pt-tap-t2", "02:42:00:00:01:03", "10.42.1.3"); err != nil {
		t.Fatal(err)
	}
	got := calls()
	if countPrefix(got, "ip link del dev pt-tap-t2") != 1 || !strings.HasPrefix(got[0], "ip link del dev pt-tap-t2") {
		t.Fatalf("an orphan TAP must be deleted before the create: %v", got)
	}
}

func TestTeardownTAPSkipsNoOpDeletes(t *testing.T) {
	calls, _ := fakeNetTools(t, "absent")
	teardownTAP("pt-tap-t3")
	got := calls()
	if countPrefix(got, "ip link del") != 0 {
		t.Fatalf("an absent link must not be deleted: %v", got)
	}
	if countPrefix(got, "nft delete chain") != 0 {
		t.Fatalf("an absent egress chain must not be deleted: %v", got)
	}
}

func TestTeardownTAPDeletesAPresentOrUnknownEgressChain(t *testing.T) {
	for _, answer := range []string{"present", "error"} {
		t.Run(answer, func(t *testing.T) {
			calls, sys := fakeNetTools(t, answer)
			if err := os.Mkdir(filepath.Join(sys, "pt-tap-t4"), 0o755); err != nil {
				t.Fatal(err)
			}
			teardownTAP("pt-tap-t4")
			got := calls()
			if countPrefix(got, "ip link del dev pt-tap-t4") != 1 {
				t.Fatalf("a present link must be deleted: %v", got)
			}
			if countPrefix(got, "nft delete chain inet platinum_filter "+egressChainName("pt-tap-t4")) != 1 {
				t.Fatalf("a chain nft did not call absent must still be deleted: %v", got)
			}
		})
	}
}

func TestSetupTAPDetachedCreatesAndRaisesInOneIPProcess(t *testing.T) {
	calls, _ := fakeNetTools(t, "absent")
	if err := setupTAPDetached("pt-tap-t5", "02:42:00:00:01:05"); err != nil {
		t.Fatal(err)
	}
	got := calls()
	if len(got) != 1 || !strings.HasPrefix(got[0], "ip -batch: tuntap add dev pt-tap-t5 mode tap;link set dev pt-tap-t5 up;") {
		t.Fatalf("want one ip process creating then raising the TAP, got %v", got)
	}
}
