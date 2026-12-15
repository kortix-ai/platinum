package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// The baseline remounts the pt-tmp /tmp to the flag's barrier mode, and
// touches no other /tmp.
func TestGuestTmpFlushFollowsTheFlag(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	if _, err := exec.LookPath("awk"); err != nil {
		t.Skip("no awk")
	}
	prev := guestTmpNoFlush.Load()
	t.Cleanup(func() { guestTmpNoFlush.Store(prev) })

	const (
		ptTmp      = "/dev/loop0 /tmp ext4 rw,nosuid,nodev,relatime 0 0\n"
		ptTmpNoBar = "/dev/loop0 /tmp ext4 rw,nosuid,nodev,relatime,nobarrier 0 0\n"
		rootLine   = "/dev/root / ext4 rw,relatime 0 0\n"
	)
	loops := map[string]string{"loop0": ptTmpImage}
	// run executes the whole guest baseline on a fake root and returns its
	// output and the arguments of each mount call.
	run := func(t *testing.T, flag int32, mounts string, loops map[string]string, mountFails bool) (string, []string) {
		t.Helper()
		guestTmpNoFlush.Store(flag)
		root := t.TempDir()
		write := func(p, s string) {
			p = filepath.Join(root, p)
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		write("proc/mounts", mounts)
		for dev, file := range loops {
			write("sys/block/"+dev+"/loop/backing_file", file+"\n")
		}
		logf := filepath.Join(t.TempDir(), "mount.log")
		fake := filepath.Join(t.TempDir(), "mount")
		exit := "0"
		if mountFails {
			exit = "32"
		}
		if err := os.WriteFile(fake, []byte("#!/bin/sh\necho \"$*\" >> "+logf+"\nexit "+exit+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command("sh", "-c", guestBaselineScript(""))
		cmd.Env = append(os.Environ(), "PT_BASELINE_ROOT="+root, "PT_BASELINE_MOUNT="+fake)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("script: %v\n%s", err, out)
		}
		b, _ := os.ReadFile(logf)
		var calls []string
		for _, l := range strings.Split(strings.TrimSpace(string(b)), "\n") {
			if l != "" {
				calls = append(calls, l)
			}
		}
		return string(out), calls
	}
	one := func(t *testing.T, calls []string, want string) {
		t.Helper()
		if len(calls) != 1 || calls[0] != want {
			t.Fatalf("mount calls %q, want exactly %q", calls, want)
		}
	}
	none := func(t *testing.T, out string, calls []string) {
		t.Helper()
		if len(calls) != 0 || strings.Contains(out, "tmp flush") {
			t.Fatalf("touched /tmp: mount calls %q, out:\n%s", calls, out)
		}
	}

	t.Run("on: the pt-tmp /tmp is remounted nobarrier", func(t *testing.T) {
		out, calls := run(t, guestTmpFlagOn, rootLine+ptTmp, loops, false)
		one(t, calls, "-o remount,rw,nosuid,nodev,relatime,nobarrier /dev/loop0 /tmp")
		if !strings.Contains(out, "tmp flush off") {
			t.Fatalf("no change line:\n%s", out)
		}
	})
	t.Run("on: already nobarrier stays quiet", func(t *testing.T) {
		out, calls := run(t, guestTmpFlagOn, rootLine+ptTmpNoBar, loops, false)
		none(t, out, calls)
	})
	t.Run("on: the pt-tmp mount under a later /tmp mount is not the visible one", func(t *testing.T) {
		out, calls := run(t, guestTmpFlagOn, rootLine+ptTmp+"tmpfs /tmp tmpfs rw,nosuid,nodev 0 0\n", loops, false)
		none(t, out, calls)
	})
	t.Run("on: a pt-tmp mount over an older tmpfs is", func(t *testing.T) {
		_, calls := run(t, guestTmpFlagOn, rootLine+"tmpfs /tmp tmpfs rw,nosuid,nodev 0 0\n"+ptTmp, loops, false)
		one(t, calls, "-o remount,rw,nosuid,nodev,relatime,nobarrier /dev/loop0 /tmp")
	})
	t.Run("on: the remount names the mount's own flags and no filesystem options", func(t *testing.T) {
		m := "/dev/loop0 /tmp ext4 ro,noexec,noatime,errors=remount-ro,data=ordered 0 0\n"
		_, calls := run(t, guestTmpFlagOn, rootLine+m, loops, false)
		one(t, calls, "-o remount,ro,noexec,noatime,nobarrier /dev/loop0 /tmp")
		m = "/dev/loop12 /tmp ext4 rw,sync,dirsync,lazytime,nosuid,nodev,relatime 0 0\n"
		_, calls = run(t, guestTmpFlagOn, rootLine+m, map[string]string{"loop12": ptTmpImage}, false)
		one(t, calls, "-o remount,rw,sync,dirsync,lazytime,nosuid,nodev,relatime,nobarrier /dev/loop12 /tmp")
	})
	t.Run("on: a /tmp with nosymfollow is left as it is", func(t *testing.T) {
		out, calls := run(t, guestTmpFlagOn, rootLine+"/dev/loop0 /tmp ext4 rw,nosuid,nodev,nosymfollow,relatime 0 0\n", loops, false)
		none(t, out, calls)
	})
	t.Run("on: a tmpfs /tmp is never touched", func(t *testing.T) {
		out, calls := run(t, guestTmpFlagOn, rootLine+"tmpfs /tmp tmpfs rw,nosuid,nodev,size=492756k 0 0\n", loops, false)
		none(t, out, calls)
	})
	t.Run("on: a loop /tmp backed by another file is never touched", func(t *testing.T) {
		out, calls := run(t, guestTmpFlagOn, rootLine+ptTmp, map[string]string{"loop0": "/home/user/scratch.ext4"}, false)
		none(t, out, calls)
	})
	t.Run("on: a loop /tmp with no backing file readable is never touched", func(t *testing.T) {
		out, calls := run(t, guestTmpFlagOn, rootLine+ptTmp, nil, false)
		none(t, out, calls)
	})
	t.Run("on: a volume or disk on /tmp is never touched", func(t *testing.T) {
		out, calls := run(t, guestTmpFlagOn, rootLine+"/dev/vdc /tmp ext4 rw,relatime 0 0\n", loops, false)
		none(t, out, calls)
		out, calls = run(t, guestTmpFlagOn, rootLine+"/dev/loop0 /tmp xfs rw,relatime 0 0\n", loops, false)
		none(t, out, calls)
	})
	t.Run("on: a failed remount reports nothing and the baseline still exits 0", func(t *testing.T) {
		out, calls := run(t, guestTmpFlagOn, rootLine+ptTmp, loops, true)
		one(t, calls, "-o remount,rw,nosuid,nodev,relatime,nobarrier /dev/loop0 /tmp")
		if strings.Contains(out, "tmp flush") {
			t.Fatalf("reported a change that failed:\n%s", out)
		}
	})
	t.Run("off: a pt-tmp /tmp without flushes gets them back", func(t *testing.T) {
		out, calls := run(t, guestTmpFlagOff, rootLine+ptTmpNoBar, loops, false)
		one(t, calls, "-o remount,rw,nosuid,nodev,relatime,barrier /dev/loop0 /tmp")
		if !strings.Contains(out, "tmp flush on") {
			t.Fatalf("no change line:\n%s", out)
		}
	})
	t.Run("off: the default mount stays quiet", func(t *testing.T) {
		out, calls := run(t, guestTmpFlagOff, rootLine+ptTmp, loops, false)
		none(t, out, calls)
	})
	t.Run("unknown: nothing changes either way", func(t *testing.T) {
		for _, m := range []string{ptTmp, ptTmpNoBar} {
			out, calls := run(t, guestTmpFlagUnknown, rootLine+m, loops, false)
			none(t, out, calls)
		}
	})
}

// The heartbeat's field sets the mode; a CP that does not send it leaves it.
func TestGuestTmpNoFlushHeartbeatField(t *testing.T) {
	prev := guestTmpNoFlush.Load()
	t.Cleanup(func() { guestTmpNoFlush.Store(prev) })
	on, off := true, false
	guestTmpNoFlush.Store(guestTmpFlagUnknown)
	noteGuestTmpNoFlush(nil)
	if guestTmpNoFlush.Load() != guestTmpFlagUnknown || guestTmpFlushScript() != "" {
		t.Fatal("a beat without the field decided the mode")
	}
	noteGuestTmpNoFlush(&on)
	if guestTmpNoFlush.Load() != guestTmpFlagOn || !strings.Contains(guestTmpFlushScript(), `}nobarrier" "/dev/$pt_tmp_dev" /tmp`) {
		t.Fatal("guestTmpNoFlush=true did not switch /tmp's flushes off")
	}
	noteGuestTmpNoFlush(nil)
	if guestTmpNoFlush.Load() != guestTmpFlagOn {
		t.Fatal("a beat without the field switched the mode")
	}
	noteGuestTmpNoFlush(&off)
	if guestTmpNoFlush.Load() != guestTmpFlagOff || !strings.Contains(guestTmpFlushScript(), `}barrier" "/dev/$pt_tmp_dev" /tmp`) {
		t.Fatal("guestTmpNoFlush=false did not switch /tmp's flushes back on")
	}
	// The heartbeat decodes the field and applies it.
	main := srcOf(t, "main.go")
	if !strings.Contains(main, "GuestTmpNoFlush *bool `json:\"guestTmpNoFlush\"`") ||
		!strings.Contains(funcBody(t, main, "func heartbeatLoop("), "noteGuestTmpNoFlush(resp.GuestTmpNoFlush)") {
		t.Fatal("the heartbeat does not apply guestTmpNoFlush")
	}
}
