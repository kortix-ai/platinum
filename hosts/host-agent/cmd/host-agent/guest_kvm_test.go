package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// The baseline loads the CPU's kvm module when /dev/kvm is missing, only with
// the flag on, and never fails.
func TestGuestKVMLoadsTheCPUsModule(t *testing.T) {
	for _, tool := range []string{"sh", "grep", "ln"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skip("no " + tool)
		}
	}
	if st, err := os.Stat("/dev/null"); err != nil || st.Mode()&os.ModeCharDevice == 0 {
		t.Skip("no character device /dev/null to stand in for /dev/kvm")
	}
	prev := guestKVM.Load()
	t.Cleanup(func() { guestKVM.Store(prev) })

	const (
		amd   = "processor\t: 0\nvendor_id\t: AuthenticAMD\nflags\t\t: fpu vme de pse tsc msr pae mce cx8 apic sep mtrr ht syscall nx mmxext lm rep_good nopl cpuid extd_apicid tsc_known_freq pni ssse3 cx16 sse4_1 sse4_2 x2apic popcnt aes xsave avx hypervisor lahf_lm cmp_legacy svm cr8_legacy abm sse4a misalignsse 3dnowprefetch npt nrip_save\n\nprocessor\t: 1\nflags\t\t: fpu svm npt\n"
		intel = "processor\t: 0\nvendor_id\t: GenuineIntel\nflags\t\t: fpu vme de pse tsc msr pae mce cx8 apic sep mtrr pge mca cmov pat pse36 clflush mmx fxsr sse sse2 ss ht syscall nx pdpe1gb rdtscp lm constant_tsc rep_good nopl xtopology cpuid tsc_known_freq pni pclmulqdq vmx ssse3 fma cx16 pcid sse4_1 sse4_2 x2apic movbe popcnt\nvmx flags\t: vnmi preemption_timer invvpid ept_x_only ept_ad flexpriority apicv tsc_offset vtpr mtf vapic ept vpid unrestricted_guest\n"
		plain = "processor\t: 0\nvendor_id\t: GenuineIntel\nflags\t\t: fpu vme de pse tsc msr pae mce cx8 apic sep hypervisor lahf_lm\n"
	)
	type guest struct {
		flag     bool
		cpuinfo  string
		loader   string // kernel.modprobe ("" leaves the file out)
		haveKVM  bool   // /dev/kvm before the baseline
		loadMade bool   // a load makes /dev/kvm
		loadRC   int
		uptime   string // /proc/uptime ("" leaves the file out)
		kmodDisk bool   // a disk with serial pt-kmod is attached
		serial   string // that disk's serial ("" is pt-kmod)
		mounted  bool   // invm-agent has mounted it
		// mountLine replaces the disk's /proc/mounts line.
		mountLine string
		// mountAt: the disk is mounted during the step's sleep call number
		// mountAt (invm-agent's setup on a cold boot); 0 never.
		mountAt     int
		noLink      bool // no /usr/local/bin/pt-modprobe in the guest
		imageLoader bool // the image has its own /sbin/modprobe
	}
	// ticks is the number of sleep calls the last run made.
	ticks := 0
	// run executes the whole guest baseline on a fake root and returns its
	// output and each loader call as "<loader> <args>". sleep is a stub that
	// counts its calls, so no case depends on the wall clock.
	run := func(t *testing.T, g guest) (string, []string) {
		t.Helper()
		guestKVM.Store(g.flag)
		root := t.TempDir()
		write := func(p, s string, mode os.FileMode) {
			p = filepath.Join(root, p)
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(p, []byte(s), mode); err != nil {
				t.Fatal(err)
			}
		}
		write("proc/cpuinfo", g.cpuinfo, 0o644)
		if g.loader != "" {
			write("proc/sys/kernel/modprobe", g.loader+"\n", 0o644)
		}
		if g.uptime != "" {
			write("proc/uptime", g.uptime+"\n", 0o644)
		}
		write("sys/block/vda/serial", "1792053786349", 0o644)
		if g.kmodDisk {
			serial := guestKmodSerial
			if g.serial != "" {
				serial = g.serial
			}
			write("sys/block/vdb/serial", serial, 0o644)
		}
		const kmodMount = "/dev/vdb /usr/lib/modules/.pt-kmod squashfs ro,nosuid,nodev,noexec,relatime 0 0\n"
		mounts := "/dev/vda / ext4 rw,relatime 0 0\n" +
			// The overlay names the disk's mount point only in its options.
			"overlay /usr/lib/modules/6.8.0-88-generic overlay rw,relatime,lowerdir=/lib/modules/.pt-kmod,upperdir=/lib/modules/6.8.0-88-generic,workdir=/lib/modules/.pt-kmod-work 0 0\n"
		if g.mounted {
			line := kmodMount
			if g.mountLine != "" {
				line = g.mountLine + "\n"
			}
			mounts = line + mounts
		}
		write("proc/mounts", mounts, 0o644)
		if err := os.MkdirAll(filepath.Join(root, "dev"), 0o755); err != nil {
			t.Fatal(err)
		}
		if g.haveKVM {
			if err := os.Symlink("/dev/null", filepath.Join(root, "dev/kvm")); err != nil {
				t.Fatal(err)
			}
		}
		logf := filepath.Join(t.TempDir(), "loader.log")
		made := ""
		if g.loadMade {
			made = "ln -s /dev/null \"$PT_BASELINE_ROOT/dev/kvm\"\n"
		}
		// Each loader logs its own label: invm-agent's pt-modprobe, the
		// image's /sbin/modprobe, and a modprobe on PATH.
		stub := func(label string) string {
			return "#!/bin/sh\necho \"" + label + " $*\" >> " + logf + "\n" + made + "exit " + string(rune('0'+g.loadRC)) + "\n"
		}
		if !g.noLink {
			write("usr/local/bin/pt-modprobe", stub("pt-modprobe"), 0o755)
		}
		if g.imageLoader {
			write("sbin/modprobe", stub("sbin-modprobe"), 0o755)
		}
		bin := t.TempDir()
		if err := os.WriteFile(filepath.Join(bin, "modprobe"), []byte(stub("modprobe")), 0o755); err != nil {
			t.Fatal(err)
		}
		// sleep counts its calls, mounts the disk on call mountAt, and stops
		// the baseline after 50 (a wait without its bound).
		tickf := filepath.Join(t.TempDir(), "sleep.log")
		sleep := "#!/bin/sh\necho \"$*\" >> " + tickf + "\nn=$(grep -c . " + tickf + ")\n" +
			"[ \"$n\" -eq " + strconv.Itoa(g.mountAt) + " ] && echo '" +
			strings.TrimSuffix(kmodMount, "\n") + "' >> \"$PT_BASELINE_ROOT/proc/mounts\"\n" +
			"[ \"$n\" -gt 50 ] && kill $PPID\n" +
			"exit 0\n"
		if err := os.WriteFile(filepath.Join(bin, "sleep"), []byte(sleep), 0o755); err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command("sh", "-c", guestBaselineScript(""))
		cmd.Env = append(os.Environ(), "PT_BASELINE_ROOT="+root, "PATH="+bin+string(os.PathListSeparator)+os.Getenv("PATH"))
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("baseline: %v\n%s", err, out)
		}
		tb, _ := os.ReadFile(tickf)
		ticks = strings.Count(string(tb), "0.1\n")
		if strings.Count(string(tb), "\n") != ticks {
			t.Fatalf("sleep called with other arguments: %q", tb)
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
			t.Fatalf("loader calls %q, want exactly %q", calls, want)
		}
	}
	none := func(t *testing.T, out string, calls []string) {
		t.Helper()
		if len(calls) != 0 || strings.Contains(out, "kvm") {
			t.Fatalf("acted: loader calls %q, out:\n%s", calls, out)
		}
	}
	t.Run("on: svm loads kvm_amd with the kernel's loader and reports /dev/kvm", func(t *testing.T) {
		out, calls := run(t, guest{flag: true, cpuinfo: amd, loader: ptModprobe, loadMade: true})
		one(t, calls, "pt-modprobe -q -- kvm_amd")
		if strings.Count(out, "kvm on: kvm_amd\n") != 1 {
			t.Fatalf("no single change line:\n%s", out)
		}
	})
	t.Run("on: vmx loads kvm_intel; the vmx flags line is not the flags line", func(t *testing.T) {
		out, calls := run(t, guest{flag: true, cpuinfo: intel, loader: ptModprobe, loadMade: true})
		one(t, calls, "pt-modprobe -q -- kvm_intel")
		if !strings.Contains(out, "kvm on: kvm_intel") {
			t.Fatalf("no change line:\n%s", out)
		}
		// Only "vmx flags" names vmx-like words: no load.
		out, calls = run(t, guest{flag: true, cpuinfo: plain + "vmx flags\t: vnmi ept vpid\n", loader: ptModprobe, loadMade: true})
		none(t, out, calls)
	})
	t.Run("on: svm as the last flag still counts, svm_lock alone does not", func(t *testing.T) {
		_, calls := run(t, guest{flag: true, cpuinfo: "flags\t\t: fpu lm svm\n", loader: ptModprobe, loadMade: true})
		one(t, calls, "pt-modprobe -q -- kvm_amd")
		out, calls := run(t, guest{flag: true, cpuinfo: "flags\t\t: fpu lm svm_lock vmxe\n", loader: ptModprobe, loadMade: true})
		none(t, out, calls)
	})
	t.Run("on: a guest that has /dev/kvm is left alone", func(t *testing.T) {
		out, calls := run(t, guest{flag: true, cpuinfo: amd, loader: ptModprobe, haveKVM: true, loadMade: true})
		none(t, out, calls)
	})
	t.Run("on: a CPU without svm or vmx is left alone", func(t *testing.T) {
		out, calls := run(t, guest{flag: true, cpuinfo: plain, loader: ptModprobe, loadMade: true})
		none(t, out, calls)
		out, calls = run(t, guest{flag: true, cpuinfo: "", loader: ptModprobe, loadMade: true})
		none(t, out, calls)
	})
	t.Run("on: no kernel loader, or one that is not there, falls back to modprobe on PATH", func(t *testing.T) {
		for _, loader := range []string{"", "/sbin/modprobe", "modprobe"} {
			out, calls := run(t, guest{flag: true, cpuinfo: amd, loader: loader, loadMade: true})
			one(t, calls, "modprobe -q -- kvm_amd")
			if !strings.Contains(out, "kvm on: kvm_amd") {
				t.Fatalf("loader %q: no change line:\n%s", loader, out)
			}
		}
	})
	t.Run("on: a failed load reports nothing and the baseline still exits 0", func(t *testing.T) {
		out, calls := run(t, guest{flag: true, cpuinfo: amd, loader: ptModprobe, loadRC: 1})
		one(t, calls, "pt-modprobe -q -- kvm_amd")
		if strings.Contains(out, "kvm") {
			t.Fatalf("reported a load that failed:\n%s", out)
		}
	})
	t.Run("on: a load that makes no /dev/kvm reports nothing", func(t *testing.T) {
		out, calls := run(t, guest{flag: true, cpuinfo: intel, loader: ptModprobe})
		one(t, calls, "pt-modprobe -q -- kvm_intel")
		if strings.Contains(out, "kvm") {
			t.Fatalf("reported /dev/kvm that is not there:\n%s", out)
		}
	})
	t.Run("on: a cold boot waits for the module disk's mount, then runs pt-modprobe itself", func(t *testing.T) {
		// kernel.modprobe still names the image's loader: the agent names
		// pt-modprobe a few ms after the mount.
		out, calls := run(t, guest{flag: true, cpuinfo: amd, loader: "/sbin/modprobe", uptime: "4.12 3.80", kmodDisk: true,
			mountAt: 3, loadMade: true})
		one(t, calls, "pt-modprobe -q -- kvm_amd")
		if ticks != 3 || !strings.Contains(out, "kvm on: kvm_amd") {
			t.Fatalf("%d ticks (want 3), out:\n%s", ticks, out)
		}
	})
	t.Run("on: only a fresh guest whose attached module disk is not ready waits, at most 1 s", func(t *testing.T) {
		const fresh = "4.12 3.80"
		for _, c := range []struct {
			name  string
			g     guest
			ticks int
			call  string
		}{
			{"never mounted", guest{uptime: fresh, kmodDisk: true}, 10, "modprobe -q -- kvm_amd"},
			{"already mounted", guest{uptime: fresh, kmodDisk: true, mounted: true}, 0, "pt-modprobe -q -- kvm_amd"},
			{"mounted on /lib", guest{uptime: fresh, kmodDisk: true, mounted: true,
				mountLine: "/dev/vdb /lib/modules/.pt-kmod squashfs ro,relatime 0 0"}, 0, "pt-modprobe -q -- kvm_amd"},
			{"mounted and named", guest{uptime: fresh, kmodDisk: true, mounted: true, loader: ptModprobe}, 0, "pt-modprobe -q -- kvm_amd"},
			{"mounted, the image's loader still named", guest{uptime: fresh, kmodDisk: true, mounted: true, imageLoader: true},
				0, "pt-modprobe -q -- kvm_amd"},
			{"mounted, no pt-modprobe link yet", guest{uptime: fresh, kmodDisk: true, mounted: true, noLink: true},
				10, "modprobe -q -- kvm_amd"},
			{"only the overlay's workdir mounted", guest{uptime: fresh, kmodDisk: true, mounted: true,
				mountLine: "/dev/vdc /usr/lib/modules/.pt-kmod-work ext4 rw 0 0"}, 10, "modprobe -q -- kvm_amd"},
			{"mounted elsewhere", guest{uptime: fresh, kmodDisk: true, mounted: true,
				mountLine: "/dev/vdb /mnt/x/lib/modules/.pt-kmod squashfs ro 0 0"}, 10, "modprobe -q -- kvm_amd"},
			{"another disk's serial", guest{uptime: fresh, kmodDisk: true, serial: "pt-kmod-x"}, 0, "modprobe -q -- kvm_amd"},
			{"no module disk, the image's loader", guest{uptime: fresh, imageLoader: true}, 0, "sbin-modprobe -q -- kvm_amd"},
			{"no module disk", guest{uptime: fresh}, 0, "modprobe -q -- kvm_amd"},
			{"up for long", guest{uptime: "600.50 590.00", kmodDisk: true}, 0, "modprobe -q -- kvm_amd"},
			{"no uptime", guest{kmodDisk: true}, 0, "modprobe -q -- kvm_amd"},
			{"odd uptime", guest{uptime: "x 1", kmodDisk: true}, 0, "modprobe -q -- kvm_amd"},
		} {
			c.g.flag, c.g.cpuinfo, c.g.loadMade = true, amd, true
			if c.g.loader == "" {
				c.g.loader = "/sbin/modprobe" // the kernel's default, absent from the fake root
			}
			out, calls := run(t, c.g)
			one(t, calls, c.call)
			if ticks != c.ticks || !strings.Contains(out, "kvm on: kvm_amd") {
				t.Fatalf("%s: %d ticks (want %d), out:\n%s", c.name, ticks, c.ticks, out)
			}
		}
	})
	t.Run("off: nothing is loaded", func(t *testing.T) {
		for _, c := range []string{amd, intel} {
			out, calls := run(t, guest{flag: false, cpuinfo: c, loader: ptModprobe, loadMade: true})
			none(t, out, calls)
		}
	})
}

// The heartbeat's field sets the mode; a CP that does not send it leaves it.
func TestGuestKVMHeartbeatField(t *testing.T) {
	prev := guestKVM.Load()
	t.Cleanup(func() { guestKVM.Store(prev) })
	on, off := true, false
	guestKVM.Store(false)
	noteGuestKVM(nil)
	if guestKVM.Load() || guestKVMScript() != "" || strings.Contains(guestBaselineScript(""), "kvm_amd") {
		t.Fatal("a beat without the field turned kvm on")
	}
	noteGuestKVM(&on)
	if !guestKVM.Load() || !strings.Contains(guestBaselineScript(""), guestKVMScript()) || !strings.Contains(guestKVMScript(), "pt_kvm=kvm_amd") {
		t.Fatal("guestKvm=true did not put the kvm load in the baseline")
	}
	noteGuestKVM(nil)
	if !guestKVM.Load() {
		t.Fatal("a beat without the field turned kvm off")
	}
	noteGuestKVM(&off)
	if guestKVM.Load() || guestKVMScript() != "" {
		t.Fatal("guestKvm=false did not take the kvm load out of the baseline")
	}
	// The heartbeat decodes the field and applies it.
	main := srcOf(t, "main.go")
	if !strings.Contains(main, "GuestKVM *bool `json:\"guestKvm\"`") ||
		!strings.Contains(funcBody(t, main, "func heartbeatLoop("), "noteGuestKVM(resp.GuestKVM)") {
		t.Fatal("the heartbeat does not apply guestKvm")
	}
}
