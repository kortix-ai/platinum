package main

// Whole-GPU passthrough: the one owner of which PCI device belongs to which
// sandbox on this host.
//
// A device is in exactly one state:
//
//	free         reset, and nothing has touched it since: the only claimable state
//	assigned     held by one claim of one sandbox, from claimGPUs until releaseGPUs
//	resetting    let go of, or of unknown history: not offered to anyone
//	quarantined  could not be reset: never offered again by this process, and
//	             not counted in the capacity the control plane schedules on
//
// assigned never goes straight to free. A release only starts the reset, and
// the reset first waits until no process holds the device's VFIO group, which
// the kernel answers (a group opens once). So a hypervisor that outlived its
// SIGKILL keeps the device out of the pool for exactly as long as it lives.
//
// Every claim has its own number, which the VM's entry carries. A release names
// the claim it ends, never the sandbox: a sandbox id is used again by its next
// VM, and whatever cleans up after the old one must not free the new one's.
//
// Nothing is persisted. At start every device is either held by a live
// hypervisor, whose command line names it and its sandbox, or it is reset
// before its first use. An agent restart therefore cannot re-hand a live
// device, nor hand out one whose owner died while no agent was watching.
//
// The hypervisor runs as an unprivileged user (ch_uid.go) and opens its devices
// through /dev/vfio/<group>, root's 0600. An ACL entry lets it into the groups it
// was assigned and no other. That needs a user no other VM shares, so a host
// offers GPUs only under PT_CH_UID_PER_VM (ch_pervm_uid.go). Every reset starts by removing the entries, so a
// device that is not assigned is open to root alone.

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"
)

type gpuState string

const (
	gpuFree        gpuState = "free"
	gpuAssigned    gpuState = "assigned"
	gpuResetting   gpuState = "resetting"
	gpuQuarantined gpuState = "quarantined"
)

type gpuDevice struct {
	bdf   string // "0000:01:00.0"
	group string // IOMMU group number: /dev/vfio/<group>
	model string // PCI "vendor:device", e.g. "10de:2330"
	state gpuState
	owner string // sandbox id while assigned; its scrub VM's name while that runs
	claim uint64 // the claim that holds it while assigned
	// launched: a hypervisor was started with it. Until then the claim is its
	// boot's alone to give back, and no process is expected to name the device.
	launched bool
	why      string // while quarantined
	uuid     string // the card's, from its first memory scrub (bindGPUUUID)
	// held: a reset has waited gpuHeldAfter for the device's last holder to go.
	// Out of the advertised capacity until it does.
	held bool
}

var (
	gpuMu      sync.Mutex
	gpuChanged = sync.NewCond(&gpuMu)
	gpuDevices []*gpuDevice
	gpuClaims  uint64 // the last claim's number
	// gpuLaunchErr: a launch with GPUs cannot work on this host (checkGPULaunch).
	// No device becomes free while it is set.
	gpuLaunchErr error
)

// Tests point these at a fake tree; everything else is the real path.
var (
	gpuSysfs      = "/sys"
	gpuVFIODir    = "/dev/vfio"
	gpuGroupBusy  = vfioGroupBusy
	gpuProcRoot   = "/proc"
	gpuPoll       = 100 * time.Millisecond
	gpuRetryPause = time.Second
	// One device's memory scrub (gpu_scrub_vm.go, or PT_GPU_SCRUB_CMD).
	gpuScrubTimeout = time.Minute
	// A device being cleared counts as capacity, and the create placed on it must
	// outwait it: one scrub, and a reset on each side of it. Devices are cleared
	// side by side, so the wait is the same for one GPU and for all of a host's.
	gpuClaimWait = gpuScrubTimeout + 30*time.Second
)

const (
	gpuResetAttempts = 3
	gpuHeldAfter     = time.Minute
)

var bdfRe = regexp.MustCompile(`^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$`)

// initGPUs finds this host's GPUs and adopts the ones live hypervisors hold.
// Every other waits for startGPUResets. Once, before register() reports a
// capacity.
func initGPUs() {
	endOrphanScrubVMs()
	awaitEarlierScrubs()
	devs := discoverGPUs()
	if len(devs) == 0 {
		return
	}
	holders, _ := gpuHolders() // one missed here is not reset before it lets go
	claims := map[string]uint64{}
	gpuMu.Lock()
	gpuDevices = devs
	for _, d := range devs {
		if owner := holders[d.bdf]; owner != "" {
			if claims[owner] == 0 {
				gpuClaims++
				claims[owner] = gpuClaims
			}
			d.state, d.owner, d.claim, d.launched = gpuAssigned, owner, claims[owner], true
			log.Printf("[gpu] %s (%s) is held by %s: adopted", d.bdf, d.model, owner)
		}
	}
	gpuMu.Unlock()
}

// checkGPULaunch proves this host can launch a VM with GPUs before it offers any.
// One that cannot has its devices quarantined, those of a live VM once it gives
// them back; its other VMs are not concerned.
func checkGPULaunch() {
	gpuMu.Lock()
	none := len(gpuDevices) == 0
	gpuMu.Unlock()
	if none {
		return
	}
	err := verifyGPULaunch()
	if err == nil {
		return
	}
	gpuMu.Lock()
	gpuLaunchErr = err
	for _, d := range gpuDevices {
		if d.state == gpuResetting { // no live VM holds it
			d.state, d.why = gpuQuarantined, errors.Join(err, closeGPUNode(d)).Error()
		}
	}
	gpuMu.Unlock()
	captureErr(fmt.Errorf("no GPU is offered: %w", err), "gpu.launch_check", map[string]string{"host": hostID})
}

// verifyGPULaunch runs `cloud-hypervisor --version` behind exactly what goes in
// front of a launch with GPUs: the pin limit, the privilege drop, a uid of its own.
func verifyGPULaunch() error {
	if !chPerVMEnabled() {
		return fmt.Errorf("GPUs need %s=1 in host.env", chUIDPerVMEnv)
	}
	bin, err := capFreeCH()
	if err != nil {
		return err
	}
	exe := append(chPrivDropPrefixAs(chPerVMIdentityFor(chPerVMProbeUID)), bin)
	argv := append(withPinLimit(exe, gpuDeviceArgs([]string{"0000:00:00.0"}), 512), "--version")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if out, err := exec.CommandContext(ctx, argv[0], argv[1:]...).CombinedOutput(); err != nil {
		return fmt.Errorf("%s: %w: %s", strings.Join(argv, " "), err, tailString(strings.TrimSpace(string(out)), 300))
	}
	return nil
}

// startGPUResets starts the reset of every device initGPUs did not adopt. Its
// goroutines report failures, so main calls it once error tracking is up and
// the host has its id; and before any command runs.
func startGPUResets() {
	gpuMu.Lock()
	defer gpuMu.Unlock()
	for _, d := range gpuDevices {
		if d.state == gpuResetting {
			startGPUReset(d)
		}
	}
}

// gpuCapacity is what the control plane may schedule on: every device that is
// not quarantined and not stuck behind a holder that will not go.
func gpuCapacity() int {
	gpuMu.Lock()
	defer gpuMu.Unlock()
	n := 0
	for _, d := range gpuDevices {
		if d.state != gpuQuarantined && !d.held {
			n++
		}
	}
	return n
}

// gpuReport is the pool as the operator sees it (hosts.metadata.gpus), or nil
// on a host without GPUs.
func gpuReport() []map[string]string {
	gpuMu.Lock()
	defer gpuMu.Unlock()
	var out []map[string]string
	for _, d := range gpuDevices {
		m := map[string]string{"bdf": d.bdf, "model": d.model, "state": string(d.state)}
		if d.why != "" {
			m["why"] = d.why
		}
		out = append(out, m)
	}
	return out
}

// gpuClaimOf is the claim of the sandbox's running VM, 0 when it has none. A
// boot in flight is not named here: only that boot may end its claim.
func gpuClaimOf(sandboxID string) uint64 {
	gpuMu.Lock()
	defer gpuMu.Unlock()
	for _, d := range gpuDevices {
		if d.state == gpuAssigned && d.owner == sandboxID && d.launched {
			return d.claim
		}
	}
	return 0
}

// claimGPUs hands the sandbox n devices, all or none. The control plane counts
// a device free as soon as its sandbox is stopped or deleted, which can be
// before that command ran here, so a claim waits for devices to come back. It
// refuses at once only what this host could never give.
//
// The caller ends the claim with releaseGPUs, or says gpusLaunched and hands it
// to the VM's entry.
func claimGPUs(sandboxID string, n int) (claim uint64, bdfs []string, err error) {
	// Whatever an earlier VM of this sandbox still held goes through its reset.
	releaseGPUs(gpuClaimOf(sandboxID))
	deadline := time.Now().Add(gpuClaimWait)
	// Under gpuMu, or it could fire between the check of the deadline and the
	// Wait below, and wake nobody.
	wake := time.AfterFunc(gpuClaimWait, func() {
		gpuMu.Lock()
		defer gpuMu.Unlock()
		gpuChanged.Broadcast()
	})
	defer wake.Stop()
	gpuMu.Lock()
	defer gpuMu.Unlock()
	for {
		var free []*gpuDevice
		usable := 0
		for _, d := range gpuDevices {
			if d.state != gpuQuarantined && !d.held {
				usable++
			}
			if d.state == gpuFree {
				free = append(free, d)
			}
		}
		if len(free) >= n {
			gpuClaims++
			for _, d := range free[:n] {
				d.state, d.owner, d.claim, d.launched = gpuAssigned, sandboxID, gpuClaims, false
				bdfs = append(bdfs, d.bdf)
			}
			log.Printf("[gpu] %v → %s", bdfs, sandboxID)
			return gpuClaims, bdfs, nil
		}
		if usable < n || !time.Now().Before(deadline) {
			return 0, nil, fmt.Errorf("gpu_unavailable: %d GPU(s) requested, %d of this host's %d usable ones are free", n, len(free), usable)
		}
		gpuChanged.Wait()
	}
}

// gpusLaunched records that a hypervisor was started with the claim's devices.
func gpusLaunched(claim uint64) {
	gpuMu.Lock()
	defer gpuMu.Unlock()
	for _, d := range gpuDevices {
		if d.state == gpuAssigned && d.claim == claim {
			d.launched = true
		}
	}
}

// releaseGPUs ends a claim; each of its devices is claimable once its reset
// finished. Idempotent, a no-op for claim 0 (a VM without GPUs), and safe to
// call while the hypervisor is still dying (see the header).
func releaseGPUs(claim uint64) {
	if claim == 0 {
		return
	}
	gpuMu.Lock()
	defer gpuMu.Unlock()
	for _, d := range gpuDevices {
		if d.state == gpuAssigned && d.claim == claim {
			startGPUReset(d)
		}
	}
}

// sweepLeakedGPUs releases the devices whose VM is gone, whatever this agent
// still believes about its sandbox: the backstop for a VM that died with nobody
// watching. Gone means no process names the device and none holds its VFIO
// group. Returns the claims it ended, by sandbox.
func sweepLeakedGPUs() map[string]uint64 {
	gpuMu.Lock()
	seen := map[*gpuDevice]uint64{}
	for _, d := range gpuDevices {
		if d.state == gpuAssigned && d.launched {
			seen[d] = d.claim
		}
	}
	gpuMu.Unlock()
	if len(seen) == 0 {
		return nil
	}
	holders, ok := gpuHolders()
	if !ok {
		return nil // cannot prove that anything is gone
	}
	swept := map[string]uint64{}
	for d, claim := range seen {
		if holders[d.bdf] != "" {
			continue
		}
		gpuMu.Lock()
		// The same claim as before the scan. Its hypervisor was launched before
		// the scan too, so the group probe cannot get in the way of one.
		if d.state == gpuAssigned && d.claim == claim && !gpuGroupBusy(d.group) {
			log.Printf("[gpu] %s: %s's VM is gone and still held it: releasing", d.bdf, d.owner)
			swept[d.owner] = claim
			startGPUReset(d)
		}
		gpuMu.Unlock()
	}
	return swept
}

// reapLeakedGPUs sweeps, and ends the entry of a VM the sweep found dead: with
// no death-watcher on it, nothing else would.
func reapLeakedGPUs() {
	for sandboxID, claim := range sweepLeakedGPUs() {
		vmsMu.Lock()
		v := vms[sandboxID]
		vmsMu.Unlock()
		if v != nil && v.gpuClaim == claim {
			go releaseDeadVM(sandboxID, "no process holds its GPU", false, v.epoch)
		}
	}
}

// startGPUReset requires gpuMu.
func startGPUReset(d *gpuDevice) {
	d.state, d.owner, d.claim, d.launched = gpuResetting, "", 0, false
	go func() {
		err := resetGPU(d)
		gpuMu.Lock()
		d.held = false
		if err == nil {
			err = gpuLaunchErr
		}
		if err == nil {
			d.state = gpuFree
		} else {
			d.state, d.why = gpuQuarantined, err.Error()
		}
		gpuChanged.Broadcast()
		gpuMu.Unlock()
		if err != nil {
			captureErr(fmt.Errorf("GPU %s quarantined: %w", d.bdf, err), "gpu.reset", map[string]string{"host": hostID, "bdf": d.bdf, "model": d.model})
			return
		}
		log.Printf("[gpu] %s reset, free", d.bdf)
	}()
}

// resetGPU returns once the device is fit for another tenant.
//
// The reset is the kernel's own (sysfs `reset`), whose result is checked.
// Rebinding vfio-pci, which this replaced, resets nothing: a pattern written to
// device memory was still there afterwards.
func resetGPU(d *gpuDevice) error {
	// First: once the last holder is gone, nothing its user left behind may open
	// the device again.
	if err := closeGPUNode(d); err != nil {
		return err
	}
	lock := waitGPULetGo(d)
	defer lock.Close()
	if err := resetGPUFunction(d); err != nil {
		return err
	}
	if err := scrubGPU(d, lock); err != nil {
		return fmt.Errorf("memory scrub: %w", err)
	}
	return nil
}

func resetGPUFunction(d *gpuDevice) error {
	dev := gpuPath(d.bdf)
	var err error
	for i := 0; i < gpuResetAttempts; i++ {
		if i > 0 {
			time.Sleep(gpuRetryPause)
		}
		if err = writeSysfs(filepath.Join(dev, "reset"), "1"); err != nil {
			err = fmt.Errorf("reset: %w", err)
			continue
		}
		// A device that fell off the bus reads all ones.
		if id := pciModelFromConfig(dev); id != d.model {
			err = fmt.Errorf("after its reset the device answers as %q, not %s", id, d.model)
			continue
		}
		break
	}
	return err
}

// scrubGPU clears the device's memory, or returns an error, which quarantines
// it: memory that could not be cleared is another tenant's data. A scrub VM does
// it (gpu_scrub_vm.go), and the device is reset once more behind it. An
// operator's command (PT_GPU_SCRUB_CMD, called with the PCI address) replaces
// both.
//
// The command inherits the device's lock. It outlives an agent that restarts
// (the unit's KillMode=process), and the next agent then waits for it.
func scrubGPU(d *gpuDevice, lock *os.File) error {
	cmd := os.Getenv("PT_GPU_SCRUB_CMD")
	if cmd == "" {
		if err := scrubGPUInVM(d, lock); err != nil {
			return err
		}
		if err := closeGPUNode(d); err != nil {
			return err
		}
		return resetGPUFunction(d)
	}
	ctx, cancel := context.WithTimeout(context.Background(), gpuScrubTimeout)
	defer cancel()
	c := exec.CommandContext(ctx, cmd, d.bdf)
	// The timeout takes the command's children too; one that keeps the output
	// open must not keep the device "resetting" for good.
	c.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	c.ExtraFiles = []*os.File{lock}
	c.Cancel = func() error { return syscall.Kill(-c.Process.Pid, syscall.SIGKILL) }
	c.WaitDelay = 5 * time.Second
	out, err := c.CombinedOutput()
	if err != nil {
		return fmt.Errorf("%w: %s", err, tailString(strings.TrimSpace(string(out)), 300))
	}
	return nil
}

func tailString(s string, n int) string {
	if len(s) > n {
		return s[len(s)-n:]
	}
	return s
}

// waitGPULetGo returns once no process holds the device's group or names the
// device on its command line (a launch that has yet to open it), however long
// that takes: resetting a device under a live VM is not an option. Nor is one
// under a scrub an earlier agent started: it returns holding the device's lock.
func waitGPULetGo(d *gpuDevice) *os.File {
	t0 := time.Now()
	var lock *os.File
	for {
		if lock == nil {
			lock = lockGPU(d.bdf)
		}
		if lock != nil && !gpuNamed(d.bdf) && !gpuGroupBusy(d.group) {
			return lock
		}
		if time.Since(t0) > gpuHeldAfter {
			gpuMu.Lock()
			first := !d.held
			d.held = true
			gpuMu.Unlock()
			if first {
				captureErr(fmt.Errorf("GPU %s was released %s ago but a process still holds it", d.bdf, gpuHeldAfter), "gpu.held", map[string]string{"host": hostID, "bdf": d.bdf})
			}
		}
		time.Sleep(gpuPoll)
	}
}

// grantGPUs lets uid open the VFIO nodes a launch with chArgs needs: the group of
// each device, and the container (0666 unless the host changed it; it gives
// nothing without a group). record is told of a node before its entry is written. A device the sandbox no longer holds is refused: its reset may have
// closed the node already, and nothing would close it again.
//
// An ACL entry, not a chown: udev puts its own owner back on any "change" event.
// The entry replaces whatever a udev rule opened the group to, such as kvm, which
// every VM's user is in. Requires chUIDs.mu, as every ACL write that keeps other
// users' entries does.
func grantGPUs(sandboxID string, chArgs []string, uid int, record func(node string) error) error {
	bdfs := gpuArgs(chArgs)
	if len(bdfs) == 0 {
		return nil
	}
	const rw = aclPermR | aclPermW
	container := gpuNode("vfio")
	acl, err := chACLRead(container)
	if err != nil {
		return err
	}
	if acl.base(aclOther)&rw != rw {
		if err := record(container); err != nil {
			return err
		}
		if err := chACLGrant(container, uid, rw, false); err != nil {
			return fmt.Errorf("VFIO node %s: %w", container, err)
		}
	}
	gpuMu.Lock()
	defer gpuMu.Unlock()
	for _, bdf := range bdfs {
		group := ""
		for _, d := range gpuDevices {
			if d.bdf == bdf && d.owner == sandboxID {
				group = d.group
			}
		}
		if group == "" {
			return fmt.Errorf("GPU %s is not assigned to %s", bdf, sandboxID)
		}
		node := gpuNode(group)
		if err := record(node); err != nil {
			return err
		}
		if err := chACLWrite(node, aclFromMode(0o600).withUser(uint32(uid), rw)); err != nil {
			return fmt.Errorf("VFIO node %s: %w", node, err)
		}
	}
	return nil
}

// closeGPUNode leaves the device's VFIO node open to root alone.
func closeGPUNode(d *gpuDevice) error {
	if err := chACLWrite(gpuNode(d.group), aclFromMode(0o600)); err != nil {
		return fmt.Errorf("close its VFIO node: %w", err)
	}
	return nil
}

func gpuNode(name string) string { return filepath.Join(gpuVFIODir, name) }

// lockGPU takes the device's lock, or returns nil while another process has it.
// The kernel drops it with the last process that inherited it, so it is never
// unlocked by hand: that would take it from a scrub still running.
func lockGPU(bdf string) *os.File {
	path := filepath.Join(dataRoot, ".gpu-"+bdf+".lock")
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err == nil {
		if err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err == nil {
			return f
		}
		_ = f.Close()
	}
	if !errors.Is(err, syscall.EWOULDBLOCK) {
		log.Printf("[gpu] lock %s: %v", path, err)
		time.Sleep(gpuRetryPause)
	}
	return nil
}

// awaitEarlierScrubs gives the scrubs an earlier agent left running the time a
// scrub may take. One can have its device on another driver meanwhile, and that
// device would not be found.
func awaitEarlierScrubs() {
	locks, _ := filepath.Glob(filepath.Join(dataRoot, ".gpu-*.lock"))
	deadline := time.Now().Add(gpuScrubTimeout)
	for _, path := range locks {
		bdf := strings.TrimSuffix(strings.TrimPrefix(filepath.Base(path), ".gpu-"), ".lock")
		for {
			if f := lockGPU(bdf); f != nil {
				_ = f.Close()
				break
			}
			if time.Now().After(deadline) {
				log.Printf("[gpu] %s: an earlier agent's scrub is still running", bdf)
				break
			}
			time.Sleep(gpuPoll)
		}
	}
}

// vfioGroupBusy asks the kernel: a VFIO group opens once at a time. Only ever
// asked about a device no new VM can be given, so the probe cannot take the
// group from under a starting hypervisor. Any other error is not evidence that
// the device is free.
func vfioGroupBusy(group string) bool {
	f, err := os.OpenFile(gpuNode(group), os.O_RDWR, 0)
	if err != nil {
		if !errors.Is(err, syscall.EBUSY) {
			log.Printf("[gpu] vfio group %s: %v", group, err)
			time.Sleep(gpuRetryPause)
		}
		return true
	}
	_ = f.Close()
	return false
}

// gpuNamed is true as well when /proc could not be read: not evidence either.
func gpuNamed(bdf string) bool {
	holders, ok := gpuHolders()
	return !ok || holders[bdf] != ""
}

// gpuHolders maps each device named on a live process's command line to the
// sandbox it runs. Every process is read, not only those already named
// cloud-hypervisor: a launch that systemd-run or setpriv has not exec'd yet
// carries the same arguments and is about to open the device. ok is false when a
// live process could not be read, so that one missing here may be alive; one in
// its own exit is left to the VFIO group to answer for.
func gpuHolders() (holders map[string]string, ok bool) {
	out := map[string]string{}
	ents, err := os.ReadDir(gpuProcRoot)
	if err != nil {
		return out, false
	}
	ok = true
	for _, e := range ents {
		if e.Name()[0] < '0' || e.Name()[0] > '9' {
			continue
		}
		b, err := procReadFileBounded(filepath.Join(gpuProcRoot, e.Name(), "cmdline"))
		if err != nil && !os.IsNotExist(err) && !errors.Is(err, syscall.ESRCH) && !errors.Is(err, errProcWedged) && !errors.Is(err, errProcExiting) {
			ok = false
		}
		if err != nil || !strings.Contains(string(b), "/bus/pci/devices/") {
			continue
		}
		owner := ""
		args := strings.Split(string(b), "\x00")
		for i, a := range args {
			if a == "--api-socket" && i+1 < len(args) {
				owner = filepath.Base(filepath.Dir(args[i+1]))
			}
		}
		if owner == "" {
			continue
		}
		for _, bdf := range gpuArgs(args) {
			out[bdf] = owner
		}
	}
	return out, ok
}

// gpuArgs is the PCI addresses a hypervisor command line passes through: the
// reverse of gpuDeviceArgs.
func gpuArgs(args []string) []string {
	var out []string
	for _, a := range args {
		p, ok := strings.CutPrefix(a, "path=")
		if bdf := filepath.Base(strings.SplitN(p, ",", 2)[0]); ok && bdfRe.MatchString(bdf) {
			out = append(out, bdf)
		}
	}
	return out
}

// gpuDeviceArgs is the launch flags for the devices, or nil for none.
//
// vfio_p2p_dma=off: by default every device BAR is also mapped for DMA from the
// other devices, page by page. Two 128 GiB BARs took a boot from 4.9 s to 32 s
// (nested rig, host kernel 6.8), and the driver only uses that path between
// GPUs given a GPUDirect clique, which none is.
//
// No iommu=on: that puts the device behind a second, virtual IOMMU whose every
// guest mapping becomes a host one, and the host allows 65,535 per VM. Guest
// DMA is confined to the guest's own memory by the host's IOMMU either way.
func gpuDeviceArgs(bdfs []string) []string {
	if len(bdfs) == 0 {
		return nil
	}
	args := []string{"--platform", "vfio_p2p_dma=off", "--device"}
	for _, bdf := range bdfs {
		args = append(args, "path="+gpuPath(bdf))
	}
	return args
}

// gpuCPUsArg lifts the fleet's 39-bit guest address width for a VM with GPUs.
// The pin keeps a memory snapshot restorable on every host, and such a VM never
// has one; 512 GiB holds two 128 GiB BARs at most.
// Cloud Hypervisor then uses the host's own width, up to 46 bits.
func gpuCPUsArg(cpusArg string, gpus int) string {
	if gpus == 0 {
		return cpusArg
	}
	return strings.Replace(cpusArg, ",max_phys_bits=39", "", 1)
}

// gpuReadyTimeout is guestReadyTimeout for a boot that may have GPUs: all of
// such a VM's RAM is pinned and zeroed before its first instruction, so allow a
// second per GiB on top.
func gpuReadyTimeout(gpus, ramMb int) time.Duration {
	if gpus == 0 {
		return guestReadyTimeout()
	}
	return guestReadyTimeout() + time.Duration(ramMb/1024)*time.Second
}

func gpuPath(bdf string) string { return filepath.Join(gpuSysfs, "bus/pci/devices", bdf) }

func sysfsString(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func writeSysfs(path, v string) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_TRUNC, 0)
	if err != nil {
		return err
	}
	_, err = f.WriteString(v)
	return errors.Join(err, f.Close())
}

// pciModelFromConfig reads "vendor:device" from the device itself, not from the
// kernel's cached copy.
func pciModelFromConfig(dev string) string {
	f, err := os.Open(filepath.Join(dev, "config"))
	if err != nil {
		return ""
	}
	defer f.Close()
	var b [4]byte
	if _, err := f.ReadAt(b[:], 0); err != nil {
		return ""
	}
	return fmt.Sprintf("%02x%02x:%02x%02x", b[1], b[0], b[3], b[2])
}

// discoverGPUs lists the devices this host can safely pass through: the
// display-class devices bound to vfio-pci, or exactly the ones GPU_PCIS names.
// A named device skips only the class check. One that fails any other check is
// left out and said so, rather than advertised and failed at a customer's create.
func discoverGPUs() []*gpuDevice {
	var bdfs []string
	named := os.Getenv("GPU_PCIS")
	if named != "" {
		for _, p := range strings.Split(named, ",") {
			p = strings.ToLower(strings.TrimSpace(p))
			if strings.Count(p, ":") == 1 {
				p = "0000:" + p
			}
			if p != "" {
				bdfs = append(bdfs, p)
			}
		}
	} else {
		ents, _ := os.ReadDir(filepath.Join(gpuSysfs, "bus/pci/drivers/vfio-pci"))
		for _, e := range ents {
			// A GPU's audio function, a NIC or an NVSwitch may be bound as well.
			if bdfRe.MatchString(e.Name()) && strings.HasPrefix(sysfsString(filepath.Join(gpuPath(e.Name()), "class")), "0x03") {
				bdfs = append(bdfs, e.Name())
			}
		}
	}
	var out []*gpuDevice
	seen, perGroup := map[string]bool{}, map[string]int{}
	for _, bdf := range bdfs {
		if seen[bdf] {
			continue
		}
		seen[bdf] = true
		d, err := inspectGPU(bdf)
		if err != nil {
			log.Printf("[gpu] %s is NOT offered: %v", bdf, err)
			continue
		}
		out = append(out, d)
		perGroup[d.group]++
	}
	usable := out[:0]
	for _, d := range out {
		if perGroup[d.group] > 1 {
			log.Printf("[gpu] %s is NOT offered: IOMMU group %s holds %d GPUs, which cannot go to different sandboxes", d.bdf, d.group, perGroup[d.group])
			continue
		}
		log.Printf("[gpu] %s (%s, IOMMU group %s) found", d.bdf, d.model, d.group)
		usable = append(usable, d)
	}
	return usable
}

func inspectGPU(bdf string) (*gpuDevice, error) {
	if !bdfRe.MatchString(bdf) {
		return nil, errors.New("not a PCI address")
	}
	dev := gpuPath(bdf)
	if _, err := os.Stat(dev); err != nil {
		return nil, errors.New("no such PCI device")
	}
	if drv := linkBase(filepath.Join(dev, "driver")); drv != "vfio-pci" {
		return nil, fmt.Errorf("bound to %q, not vfio-pci", drv)
	}
	group := linkBase(filepath.Join(dev, "iommu_group"))
	if _, err := os.Stat(gpuNode(group)); group == "" || err != nil {
		return nil, errors.New("no VFIO group: the IOMMU is off")
	}
	// The kernel hands a group over whole, so nothing in it may be the host's.
	members, _ := os.ReadDir(filepath.Join(dev, "iommu_group/devices"))
	for _, m := range members {
		if strings.HasPrefix(sysfsString(filepath.Join(gpuPath(m.Name()), "class")), "0x06") {
			continue // a bridge
		}
		if drv := linkBase(filepath.Join(gpuPath(m.Name()), "driver")); drv != "vfio-pci" && drv != "" {
			return nil, fmt.Errorf("%s shares its IOMMU group and is bound to %s", m.Name(), drv)
		}
	}
	if err := pinResetMethods(dev); err != nil {
		return nil, err
	}
	model := pciModelFromConfig(dev)
	if model == "" || model == "ffff:ffff" {
		return nil, errors.New("does not answer config reads")
	}
	return &gpuDevice{bdf: bdf, group: group, model: model, state: gpuResetting}, nil
}

// pinResetMethods leaves the kernel only resets that reset the whole function.
// "pm" is a power-state round trip that many devices keep their state across,
// and the kernel would try it before a bus reset.
func pinResetMethods(dev string) error {
	path := filepath.Join(dev, "reset_method")
	have := strings.Fields(sysfsString(path))
	var keep []string
	for _, m := range have {
		if m != "pm" {
			keep = append(keep, m)
		}
	}
	if len(keep) == 0 {
		return fmt.Errorf("has no function or bus reset (kernel offers %q), so it could never go to a second sandbox", strings.Join(have, " "))
	}
	if len(keep) < len(have) {
		if err := writeSysfs(path, strings.Join(keep, " ")); err != nil {
			return fmt.Errorf("reset_method: %w", err)
		}
	}
	return nil
}

func linkBase(path string) string {
	t, err := os.Readlink(path)
	if err != nil {
		return ""
	}
	return filepath.Base(t)
}
