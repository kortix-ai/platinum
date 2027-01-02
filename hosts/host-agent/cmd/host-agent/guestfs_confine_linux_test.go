//go:build linux

package main

// What a guest-controlled filesystem image can reach through the e2fsprogs the
// host runs over it as root (security review H2).
//
// A guest is root in its VM and writes raw bytes to its own rootfs. The host
// then parses that image with e2fsck / resize2fs / tune2fs / debugfs, as root:
// the backup gate, the restore gate, the cold-boot repair, and every cold boot
// of a kept rootfs (journal, grow, env and CA injection). A parser bug in
// e2fsprogs that a crafted image reaches would run the attacker's code with
// whatever that process holds.
//
// No exploit is needed to measure what that is. fsckExt4Command is the entry
// point the gates use, and it runs whatever program it is given exactly as it
// runs e2fsck, so a shell probe in e2fsck's place reports what code running as
// "e2fsck" holds. Before the jail (guestfs_jail.go) it held everything the
// agent holds: root with the full capability set, the host's filesystem, the
// host's network, every host process, and the agent's environment (its S3 and
// control-plane credentials). Each line below was RED on that code, measured as
// root on a Dev host and in an Ubuntu 24.04 container.

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// guestFSProbe is the shell a compromised e2fsck would be. It writes its
// findings into the image, the one file it is meant to be able to write.
func guestFSProbe(outside string, hostPid int) string {
	return `img="$1"
{
  echo "pid=$$"
  if kill -0 ` + strconv.Itoa(hostPid) + ` 2>/dev/null; then echo "hostpid=visible"; else echo "hostpid=hidden"; fi
  if ( echo pwned > '` + outside + `' ) 2>/dev/null; then echo "outside=written"; else echo "outside=refused"; fi
  if [ -e /etc/passwd ]; then echo "etc=host"; else echo "etc=jail"
    # Only once it is certain /etc is not the host's: the write must fail.
    if ( : > /etc/pt-guestfs-probe ) 2>/dev/null; then echo "etcwrite=written"; else echo "etcwrite=refused"; fi
  fi
  if command -v ip >/dev/null 2>&1; then echo "links=$(ip -o link show 2>/dev/null | sed 's/^[0-9]*: \([^:@]*\).*/\1/' | tr '\n' ',')"; fi
  if command -v setpriv >/dev/null 2>&1; then
    echo "bounding=$(setpriv -d 2>/dev/null | sed -n 's/^Capability bounding set: //p')"
    echo "nnp=$(setpriv -d 2>/dev/null | sed -n 's/^no_new_privs: //p')"
  fi
  echo "secret=${PT_GUESTFS_PROBE_SECRET:-absent}"
} > "$img"
`
}

func TestGuestFSToolCannotReachTheHost(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("the jail contains a ROOT tool; an unprivileged agent has nothing to take away")
	}
	if os.Getenv("PT_SKIP_JAIL") != "" {
		t.Skip("PT_SKIP_JAIL")
	}
	withSweepTestDataRoot(t)
	dir := t.TempDir()
	img := filepath.Join(dir, "rootfs.ext4")
	if err := os.WriteFile(img, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	// A root-owned host file beside the image, in a directory the probe could
	// write as root if nothing stopped it.
	outside := filepath.Join(t.TempDir(), "host-file")
	if err := os.WriteFile(outside, []byte("host"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PT_GUESTFS_PROBE_SECRET", "agent-credential")

	if _, err := fsckExt4Command(img, "sh", "-c", guestFSProbe(outside, os.Getpid()), "sh", img); err != nil {
		t.Fatalf("probe did not run: %v", err)
	}
	b, err := os.ReadFile(img)
	if err != nil {
		t.Fatal(err)
	}
	report := map[string]string{}
	for _, line := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		if k, v, ok := strings.Cut(line, "="); ok {
			report[k] = v
		}
	}
	t.Logf("probe report: %q", report)
	if got, _ := os.ReadFile(outside); string(got) != "host" {
		t.Errorf("the tool rewrote a host file outside its image: %q", got)
	}
	for k, want := range map[string]string{
		"hostpid":  "hidden",  // its own PID namespace
		"outside":  "refused", // nothing of the host is writable
		"etc":      "jail",    // the host's /etc (and /etc/platinum) is not even visible
		"etcwrite": "refused",
		"secret":   "absent", // the agent's environment does not cross
	} {
		if report[k] != want {
			t.Errorf("%s=%q, want %q", k, report[k], want)
		}
	}
	if links, ok := report["links"]; ok && links != "lo," {
		t.Errorf("the tool sees network links %q; want only its own loopback", links)
	}
	if bounding, ok := report["bounding"]; ok && bounding != "[none]" {
		t.Errorf("capability bounding set %q; want [none]", bounding)
	}
	if nnp, ok := report["nnp"]; ok && nnp != "1" {
		t.Errorf("no_new_privs=%q; want 1", nnp)
	}
	if report["pid"] != "1" {
		t.Errorf("pid=%q; the tool should be the only process of its own PID namespace", report["pid"])
	}
}

// Both ways a tool runs end with its context.
func TestAGuestFSToolEndsWithItsContext(t *testing.T) {
	withSweepTestDataRoot(t)
	img := filepath.Join(t.TempDir(), "rootfs.ext4")
	if err := os.WriteFile(img, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	for _, jail := range []string{"", "off"} {
		if jail == "" && (os.Geteuid() != 0 || os.Getenv("PT_SKIP_JAIL") != "") {
			continue // there is none
		}
		t.Setenv("PT_GUESTFS_JAIL", jail)
		ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
		t0 := time.Now()
		_, err := guestFS(img, "sh", "-c", "exec sleep 20", img).until(ctx).combinedOutput()
		cancel()
		if took := time.Since(t0); err == nil || took > 5*time.Second || took < 200*time.Millisecond {
			t.Errorf("jail %q: err = %v after %s", jail, err, took)
		}
	}
}
