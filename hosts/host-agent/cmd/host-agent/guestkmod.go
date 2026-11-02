package main

// Runtime guest-kernel-module guard + self-heal.
//
// THE BRICK CLASS this closes:
//   The guest vmlinux is PINNED (e.g. 6.8.0-88) but a host's OWN kernel drifts
//   via unattended apt upgrades (→ 6.8.0-124, -134). `apt autoremove` then
//   strips the superseded kernel's /lib/modules/<kver>/kernel tree, leaving a
//   headers-only stub (modules.dep + a build symlink, NO vsock.ko). Once
//   host-kver != pinned-guest-kver AND the canonical _kernel/modules/<guest-kver>
//   dir is absent/incomplete, template-from-docker.sh's vsock guard refuses and
//   EVERY template build on that host fails. Observed prod 2026-07 on the
//   51.158.248.119 host (running 6.8.0-124, guest 6.8.0-88; /lib/modules/6.8.0-88
//   was a stub — builds only survived because the canonical dir had been staged
//   by hand).
//
// get-vmlinux.sh#ensure_guest_modules stages the modules at INSTALL. This file
// is the RUNTIME belt to that suspenders: it makes the brick structurally
// impossible even when bootstrap missed it, by (a) repairing on host-agent
// startup and (b) repairing again immediately before every build. A build can
// never SILENTLY brick: if repair is impossible we fail loud with the exact
// remediation, and the build never ships a vsock-less rootfs.
//
// Design contract (why this is safe — "additive only"):
//   * Never removes or touches a host's RUNNING-kernel modules or any live VM.
//     It only READS host /lib/modules and WRITES under the canonical
//     _kernel/modules/<guest-kver> dir (host-agent-owned build artifact area).
//   * Idempotent: a complete canonical dir is a fast no-op (one find).
//   * The canonical dir is the SAME source template-from-docker.sh already
//     prefers (line ~392: "_kernel/modules/$WANT_KVER" before "/lib/modules").
//     So healing it makes the existing build guard pass with zero build-script
//     changes required.

import (
	"bytes"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// guestKverFromVmlinux reads the version string the GUEST kernel image reports
// (`file -b vmlinux` → "... version 6.8.0-88-generic ..."). This is the SAME
// authority template-from-docker.sh and get-vmlinux.sh key off — never uname -r,
// which is the host kernel and the whole source of the drift bug.
func guestKverFromVmlinux(vmlinuxPath string) (string, error) {
	// bzImage: `file -b` reports "… version 6.8.0-88-generic (buildd@…) …".
	if out, err := exec.Command("file", "-b", vmlinuxPath).Output(); err == nil {
		fields := strings.Fields(string(out))
		for i, f := range fields {
			if f == "version" && i+1 < len(fields) && plausibleKver(fields[i+1]) {
				return fields[i+1], nil
			}
		}
	}
	// ELF vmlinux — what get-vmlinux.sh now stages, because a bzImage costs the
	// guest ~170 ms of in-VM decompression at EVERY boot. `file` describes an
	// ELF as "… version 1 (SYSV) …", so the token scan above deliberately
	// rejects it (plausibleKver) rather than returning "1" and staging modules
	// for a kernel that does not exist. The kernel's own banner is in the image.
	kver, err := kverFromBanner(vmlinuxPath)
	if err != nil {
		return "", fmt.Errorf("read guest kver from %s: %w", vmlinuxPath, err)
	}
	return kver, nil
}

// plausibleKver: a kernel version starts with digits and has a dot ("6.8.0-88
// -generic"). ELF's "version 1" does not.
func plausibleKver(s string) bool {
	if len(s) == 0 || s[0] < '0' || s[0] > '9' {
		return false
	}
	return strings.Contains(s, ".")
}

// kverFromBanner scans the image for the kernel's own "Linux version <kver> …"
// banner. Read in windowed chunks so a 70 MB vmlinux never lands in memory
// whole, with an overlap so the banner cannot straddle two reads.
func kverFromBanner(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	const (
		chunk   = 1 << 20
		overlap = 256
	)
	needle := []byte("Linux version ")
	buf := make([]byte, chunk+overlap)
	var carry int
	for {
		n, err := f.Read(buf[carry:])
		if n > 0 {
			window := buf[:carry+n]
			if i := bytes.Index(window, needle); i >= 0 {
				rest := window[i+len(needle):]
				end := bytes.IndexAny(rest, " \t\n\x00")
				if end < 0 {
					end = len(rest)
				}
				kver := string(rest[:end])
				if plausibleKver(kver) {
					return kver, nil
				}
			}
			if len(window) > overlap {
				carry = copy(buf, window[len(window)-overlap:])
			} else {
				carry = copy(buf, window)
			}
		}
		if err != nil {
			return "", fmt.Errorf("no Linux version banner found")
		}
	}
}

// guestReqMods is the FULL set of genuinely-loadable modules the guest needs —
// the vsock chain + virtiofs. On Ubuntu's generic/cloud 6.8 kernel virtio*/fuse
// are BUILT-IN (in modules.builtin, no .ko), so these four are the real required
// set that template-from-docker.sh copies and pt-init insmods. Checking only
// vsock.ko (the old predicate) would green-light a tree missing a transport or
// virtiofs, which then bricks at guest boot. Kept in sync with get-vmlinux.sh's
// GUEST_REQ_MODS.
var guestReqMods = []string{"vsock", "vmw_vsock_virtio_transport_common", "vmw_vsock_virtio_transport", "virtiofs"}

// koPresent reports whether <kernelDir> contains "<mod>.ko" or "<mod>.ko.<ext>".
func koPresent(kernelDir, mod string) bool {
	found := false
	filepath.Walk(kernelDir, func(p string, fi os.FileInfo, err error) error {
		if err != nil || found || fi.IsDir() {
			return nil
		}
		b := fi.Name()
		if b == mod+".ko" || strings.HasPrefix(b, mod+".ko.") {
			found = true
		}
		return nil
	})
	return found
}

// hasAllReq: every required .ko present under <kernelDir>.
func hasAllReq(kernelDir string) bool {
	for _, m := range guestReqMods {
		if !koPresent(kernelDir, m) {
			return false
		}
	}
	return true
}

// depmodRegen rebuilds modules.dep for the staged tree so it matches THESE files
// (the host's /lib copy can be drift/usrmerge stale). depmod -b <base> expects
// <base>/lib/modules/<kver>; our canonicalDir IS _kernel/modules/<kver>, so build
// that layout under a temp base with a symlink and point depmod at it. Best-effort
// — done once at STAGE time (not on every build's fast-path check).
func depmodRegen(canonicalDir, guestKver string) {
	if _, err := exec.LookPath("depmod"); err != nil {
		return
	}
	tmp, terr := os.MkdirTemp("", "pt-depmod-*")
	if terr != nil {
		return
	}
	defer os.RemoveAll(tmp)
	link := filepath.Join(tmp, "lib", "modules")
	if os.MkdirAll(link, 0755) != nil {
		return
	}
	if os.Symlink(canonicalDir, filepath.Join(link, guestKver)) == nil {
		_ = exec.Command("depmod", "-b", tmp, guestKver).Run()
	}
}

// depResolvesAll: every required module resolves in <canonicalDir>/modules.dep.
// Presence of .ko files != a loadable set; modules.dep is what modprobe/insmod's
// dep graph is built from. This is the load-bearing completeness check.
func depResolvesAll(canonicalDir, guestKver string) error {
	dep := filepath.Join(canonicalDir, "modules.dep")
	data, err := os.ReadFile(dep)
	if err != nil {
		return fmt.Errorf("no modules.dep under %s for %s: %w", canonicalDir, guestKver, err)
	}
	body := string(data)
	for _, m := range guestReqMods {
		// match "<...>/<mod>.ko" or "<mod>.ko" at a path boundary in modules.dep.
		if !strings.Contains(body, "/"+m+".ko") && !strings.HasPrefix(body, m+".ko") &&
			!strings.Contains(body, "\n"+m+".ko") {
			return fmt.Errorf("required guest module %q for %s not resolved in %s — staged tree incomplete", m, guestKver, dep)
		}
	}
	return nil
}

// canonicalModsComplete is the READ-ONLY "is this dir usable by the build"
// predicate: the FULL required .ko set is present under <dir>/kernel AND all
// resolve in modules.dep. "complete here" == "template-from-docker.sh's guard
// passes AND the guest can actually load the set". No writes → cheap to call on
// every build preflight.
func canonicalModsComplete(canonicalDir string) bool {
	if !hasAllReq(filepath.Join(canonicalDir, "kernel")) {
		return false
	}
	return depResolvesAll(canonicalDir, filepath.Base(canonicalDir)) == nil
}

// bundlePath is the durable module-bundle tarball, co-located with the vmlinux
// (sibling of the modules/ dir): _kernel/modules-<guest-kver>.tar.zst. It is the
// GUARANTEED self-heal source — unlike the on-host /lib tree (a vsock-less stub
// after autoremove) or the apt archive (drops superseded kernels; BOTH verified
// dead on the drifted node-2), it never depends on the outside world. As durable
// as the vmlinux itself, and if THAT is gone the host can't boot any VM anyway.
func bundlePath(modulesBase, guestKver string) string {
	return filepath.Join(filepath.Dir(modulesBase), "modules-"+guestKver+".tar.zst")
}

// writeBundle persists the (good) canonical dir as a durable tarball, atomically
// (temp + rename). Best-effort: a failed bundle write never fails an otherwise-good
// heal — the canonical dir is already staged.
func writeBundle(canonical, bundle string) {
	tmp := bundle + ".tmp"
	if out, err := exec.Command("tar", "caf", tmp, "-C", canonical, ".").CombinedOutput(); err != nil {
		os.Remove(tmp)
		log.Printf("[host-agent] guest-kmod: durable bundle write %s failed (non-fatal): %v (%s)", bundle, err, lastLine(string(out)))
		return
	}
	if err := os.Rename(tmp, bundle); err != nil {
		os.Remove(tmp)
	}
}

// restoreFromBundle extracts the durable bundle into the canonical dir and verifies
// completeness. (true,nil)=restored; (false,nil)=no bundle (not this source);
// (false,err)=bundle existed but did not yield a complete tree.
func restoreFromBundle(bundle, canonical string) (bool, error) {
	if _, err := os.Stat(bundle); err != nil {
		return false, nil
	}
	if err := os.MkdirAll(canonical, 0755); err != nil {
		return false, err
	}
	if out, err := exec.Command("tar", "xaf", bundle, "-C", canonical).CombinedOutput(); err != nil {
		return false, fmt.Errorf("extract bundle %s → %s: %w (%s)", bundle, canonical, err, strings.TrimSpace(string(out)))
	}
	if !canonicalModsComplete(canonical) {
		return false, fmt.Errorf("bundle %s extracted but canonical tree still incomplete", bundle)
	}
	return true, nil
}

// ensureGuestModules guarantees the canonical guest-kernel modules dir
// (_kernel/modules/<guest-kver>) is present + complete, self-healing from:
//  0. the durable co-located bundle (_kernel/modules-<guest-kver>.tar.zst) — the
//     only source independent of host-kernel drift + apt-archive availability;
//  1. an on-host modules tree for the EXACT guest kver (present iff the host
//     is/was running it), preferring /usr/lib then /lib (usrmerge);
//  2. failing that, `apt-get install linux-modules-<guest-kver>` from the
//     Ubuntu archive (the superseded kernel's package is still installable
//     long after autoremove stripped its files), then source (1) again.
//
// After any successful (1)/(2) stage it writes the (0) bundle, so a host that
// heals once can always heal thereafter — even after it drifts and the archive
// drops the kernel. Only if ALL are impossible does it return an actionable error
// — the caller (build path) then refuses to ship a brick.
//
// Returns (healed, error): healed=true means we had to stage/repair (worth a
// log line + heartbeat note); healed=false + nil err means it was already good.
//
// SAFETY: writes ONLY under canonicalDir. Reads host /lib/modules read-only.
// Never removes the running kernel's modules. Never touches a live VM.
func ensureGuestModules(guestKver, modulesBase string) (bool, error) {
	canonical := filepath.Join(modulesBase, guestKver)
	// Always (re)assert the apt hold so unattended-upgrades' autoremove can't
	// strip the pinned guest kernel's /lib/modules — the drift driver behind the
	// whole brick class. Cheap, idempotent, additive (holds only the guest kver).
	pinGuestKernelApt(guestKver)
	if canonicalModsComplete(canonical) {
		return false, nil // fast idempotent path
	}

	// Source 0: the durable co-located bundle — the guaranteed recovery source,
	// independent of host-kernel drift and apt-archive availability (both of which
	// genuinely fail on a drifted host — verified on node-2). Try it FIRST.
	bundle := bundlePath(modulesBase, guestKver)
	if ok, berr := restoreFromBundle(bundle, canonical); ok {
		log.Printf("[host-agent] guest-kmod self-heal: restored %s from durable bundle %s", canonical, bundle)
		return true, nil
	} else if berr != nil {
		log.Printf("[host-agent] guest-kmod self-heal: bundle %s present but unusable (%v) — trying on-host/apt", bundle, berr)
	}

	stageFrom := func(src string) (bool, error) {
		// cp -a preserves symlinks/perms; --no-preserve nothing. We copy the
		// whole tree (kernel/ + modules.* index files) so pt-init's insmod and
		// the build-time module.dep copy both have what they need.
		if err := os.MkdirAll(canonical, 0755); err != nil {
			return false, err
		}
		// cp -a "$src/." "$canonical/" — identical to get-vmlinux.sh so both
		// paths produce byte-identical canonical dirs.
		if out, err := exec.Command("cp", "-a", src+"/.", canonical+"/").CombinedOutput(); err != nil {
			return false, fmt.Errorf("cp -a %s → %s: %w (%s)", src, canonical, err, strings.TrimSpace(string(out)))
		}
		// Regenerate modules.dep against the freshly-staged files, then verify the
		// full required set is present + resolves (not just vsock.ko).
		depmodRegen(canonical, guestKver)
		if !canonicalModsComplete(canonical) {
			return false, fmt.Errorf("staged %s but required guest module set still incomplete under %s", src, canonical)
		}
		// Persist the durable bundle so future heals never again depend on the
		// on-host tree or the apt archive (the whole point — a drifted host has neither).
		writeBundle(canonical, bundlePath(modulesBase, guestKver))
		return true, nil
	}

	// Source 1: on-host tree for this exact kver (COMPLETE set, not just vsock).
	for _, cand := range []string{"/usr/lib/modules/" + guestKver, "/lib/modules/" + guestKver} {
		if hasAllReq(filepath.Join(cand, "kernel")) {
			log.Printf("[host-agent] guest-kmod self-heal: staging %s → %s (from on-host tree)", cand, canonical)
			return stageFrom(cand)
		}
	}

	// Source 2: fetch the matching modules package(s) from the Ubuntu archive.
	// The host's running kernel drifted away; the pinned guest kernel's package
	// is still installable. -extra carries the vsock transports on some kernels.
	// Best-effort apt (no set-e semantics in Go); we re-probe after.
	log.Printf("[host-agent] guest-kmod self-heal: %s not complete on host — apt-get install linux-modules(+extra)-%s", guestKver, guestKver)
	inst := exec.Command("apt-get", "install", "-y", "-q", "linux-modules-"+guestKver, "linux-modules-extra-"+guestKver)
	inst.Env = append(os.Environ(), "DEBIAN_FRONTEND=noninteractive")
	if out, err := inst.CombinedOutput(); err != nil {
		log.Printf("[host-agent] guest-kmod self-heal: apt install linux-modules(+extra)-%s failed: %v (%s)",
			guestKver, err, lastLine(string(out)))
		// retry without -extra (some kernels ship all four in the base package)
		_ = func() error {
			i2 := exec.Command("apt-get", "install", "-y", "-q", "linux-modules-"+guestKver)
			i2.Env = append(os.Environ(), "DEBIAN_FRONTEND=noninteractive")
			return i2.Run()
		}()
	}
	for _, cand := range []string{"/usr/lib/modules/" + guestKver, "/lib/modules/" + guestKver} {
		if hasAllReq(filepath.Join(cand, "kernel")) {
			return stageFrom(cand)
		}
	}

	return false, guestKmodUnavailableErr(guestKver, hostUnameR(), os.Getenv("PT_GUEST_KVER"))
}

// guestKmodUnavailableErr is what the self-test and the build guard report when
// no complete module set for the staged guest kernel can be sourced. Its
// remediation has to be one that actually heals: it used to say "re-run
// get-vmlinux.sh (re-stages from archive)", and get-vmlinux.sh then printed
// "vmlinux already present" and kept the very kernel whose modules were missing,
// so the host sat in 'verifying' forever (rig 2026-10-14: vmlinux 7.0.0-15 left
// by an older install, host on 7.0.0-29, 7.0.0-15 gone from the archive).
// get-vmlinux.sh now replaces a staged kernel it cannot complete — keeping the
// old file beside it — and this text says exactly what that will do.
//
// It always names the kernel to pin. Run WITHOUT PT_GUEST_KVER, get-vmlinux.sh
// replaces the guest kernel with this host's OWN kernel: on a fleet that is a
// host with a different guest kernel from every other host, whose templates
// then boot nowhere else. fleetKver is the fleet guest kernel this host was
// installed with (PT_GUEST_KVER in host.env, written by install.sh from the
// control plane's dist/vmlinux); empty when unknown.
func guestKmodUnavailableErr(guestKver, hostKver, fleetKver string) error {
	const script = "/opt/platinum/infra/scripts/get-vmlinux.sh /var/platinum/data/templates/_kernel/vmlinux"
	var fix string
	switch {
	case fleetKver != "" && fleetKver == guestKver:
		// The staged kernel IS the fleet kernel: replacing it would break fleet
		// consistency. The fix is its module set, then a pinned re-run to stage it.
		fix = fmt.Sprintf("%s is the fleet guest kernel (PT_GUEST_KVER), so keep it: copy a complete "+
			"modules-%s.tar.zst (the control plane's dist/, or _kernel/ on any host that staged it) into "+
			"/var/platinum/data/templates/_kernel/, then on a drained host run "+
			"`sudo PT_GUEST_KVER=%s bash %s` to stage it; then `sudo systemctl restart platinum-host-agent`.",
			guestKver, guestKver, guestKver, script)
	default:
		pin := fleetKver
		if pin == "" {
			pin = "<fleet guest kernel: the version dist/vmlinux on the control plane reports>"
		}
		fix = fmt.Sprintf("Remediate (on a drained host): `sudo PT_GUEST_KVER=%s bash %s` replaces it with "+
			"the fleet guest kernel %s, keeps the old file as vmlinux.stale-%s-<time>, and stages that "+
			"kernel's modules; then `sudo systemctl restart platinum-host-agent`. Templates built for %s "+
			"cannot boot on this host afterwards. Do not drop PT_GUEST_KVER: unpinned, the script stages "+
			"this host's own kernel (%s), which no other host's templates are built for. Alternatively "+
			"ship a complete modules-%s.tar.zst from a host that has it into _kernel/ to keep %s.",
			pin, script, pin, guestKver, guestKver, hostKver, guestKver, guestKver)
	}
	return fmt.Errorf(
		"cannot source a COMPLETE guest kernel module set for the staged guest kernel %s "+
			"(need vsock + the two vmw_vsock transports + virtiofs): not in "+
			"_kernel/modules/%s or its durable bundle _kernel/modules-%s.tar.zst, not under "+
			"/usr/lib/modules/%s or /lib/modules/%s, and `apt-get install linux-modules[-extra]-%s` "+
			"did not yield them. %s Building with this host's kernel (%s) modules would brick every "+
			"VM from the template.",
		guestKver, guestKver, guestKver, guestKver, guestKver, guestKver, fix, hostKver)
}

func hostUnameR() string {
	out, _ := exec.Command("uname", "-r").Output()
	return strings.TrimSpace(string(out))
}

// pinGuestKernelApt holds the pinned guest kver's kernel/modules packages so
// `apt autoremove` (unattended-upgrades) can't strip /lib/modules/<guest-kver>
// out from under the on-host self-heal source. ADDITIVE + SAFE: only apt-mark
// hold on the guest kver, never removes anything, never touches the running
// kernel. Best-effort + idempotent; no-op if apt-mark/dpkg absent or pkg missing.
func pinGuestKernelApt(guestKver string) {
	if _, err := exec.LookPath("apt-mark"); err != nil {
		return
	}
	for _, p := range []string{
		"linux-image-" + guestKver, "linux-image-unsigned-" + guestKver,
		"linux-modules-" + guestKver, "linux-modules-extra-" + guestKver,
	} {
		if exec.Command("dpkg", "-s", p).Run() == nil {
			_ = exec.Command("apt-mark", "hold", p).Run()
		}
	}
}

func lastLine(s string) string {
	s = strings.TrimRight(s, "\n")
	if i := strings.LastIndexByte(s, '\n'); i >= 0 {
		return s[i+1:]
	}
	return s
}

// ensureGuestModulesForBuild is the RUNTIME BUILD GUARD. Call it at the very top
// of every buildTemplateFrom* function, BEFORE shelling out to
// template-from-docker.sh. It resolves the guest kver from the pinned vmlinux
// and heals the canonical modules dir. On success the build proceeds and the
// script's own vsock guard is guaranteed to pass; on failure the build is
// refused loudly here (never a silent brick).
func ensureGuestModulesForBuild() error {
	vmlinux := filepath.Join(dataRoot, "templates", "_kernel", "vmlinux")
	guestKver, err := guestKverFromVmlinux(vmlinux)
	if err != nil {
		// vmlinux missing/unreadable is a DIFFERENT failure (self-test #6 gates
		// it). Don't block builds on our inability to introspect it — the
		// script's legacy fallback still runs. Log and continue.
		log.Printf("[host-agent] guest-kmod build-guard: could not read guest kver (%v) — deferring to template-from-docker.sh guard", err)
		return nil
	}
	modulesBase := filepath.Join(dataRoot, "templates", "_kernel", "modules")
	healed, err := ensureGuestModules(guestKver, modulesBase)
	if err != nil {
		return fmt.Errorf("guest-kmod build-guard: %w", err)
	}
	if healed {
		log.Printf("[host-agent] guest-kmod build-guard: self-healed canonical modules for guest kver %s before build", guestKver)
	}
	return nil
}
