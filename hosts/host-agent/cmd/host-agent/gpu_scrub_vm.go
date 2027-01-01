package main

// Clearing a GPU's memory between tenants, with a VM of our own.
//
// A PCI reset does not promise to clear device memory. So after its reset a
// device goes to a short-lived VM that holds NVIDIA's driver and one program
// (infra/gpu-scrub): it writes all the memory CUDA will hand out, reads all of it
// back, once with a pattern and once with zeros, prints a receipt and powers off. Only that receipt, checked here, makes
// the device free. No image, a crash, a timeout, too little memory covered:
// each quarantines it.
//
// The driver never runs on the host, and a scrub VM is confined as a tenant's is:
// a uid of its own that may open this one device, no capabilities, a scope with a
// memory cap, no network and no API socket. It is nobody's sandbox, though, and
// the scans that adopt, count or kill hypervisors go by the program's name or by
// its --api-socket. It has another name and no such flag.

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	// gpuScrubVersion is the one image this agent runs: what infra/gpu-scrub/build-image.sh
	// --version prints for the tree the agent is built from (TestGPUScrubVersion).
	gpuScrubVersion = "69251a63ab7fea72"

	gpuScrubCPUs  = 2 // one per reader thread
	gpuScrubRamMb = 2048
	// The scope's ceiling: the guest's RAM, and room for the hypervisor. This much
	// for every GPU is kept from the RAM the control plane places on
	// (gpuScrubReserveMb), so all of a host's GPUs may be cleared at once.
	gpuScrubMaxMb  = gpuScrubRamMb + 512
	gpuScrubPrefix = "PT-GPU-SCRUB "
	// The name a scrub VM's hypervisor runs under. At most 15 bytes: the kernel
	// cuts a process name there.
	gpuScrubProgram = "pt-gpu-scrub-vm"
	// The most of a device's memory, as CUDA counts it, that a scrub may leave out:
	// what the driver and the scrub's own CUDA context hold while it runs. The same
	// for every size of card, as those do not grow with it, so 1.3% of an 80 GB card
	// and 0.6% of a 180 GB one.
	gpuScrubMaxLeft = 1 << 30
)

func gpuScrubImage() string {
	return filepath.Join(dataRoot, "builds", "gpu-scrub-"+gpuScrubVersion+".ext4")
}

// gpuScrubReserveMb is the RAM this host keeps from sandboxes for its scrub VMs.
// A GPU host's RAM is not overcommitted (scheduler.ts ramAllocRatioFor), so what
// register leaves out is there when every GPU is let go of at once.
func gpuScrubReserveMb() int {
	if os.Getenv("PT_GPU_SCRUB_CMD") != "" {
		return 0
	}
	gpuMu.Lock()
	defer gpuMu.Unlock()
	return len(gpuDevices) * gpuScrubMaxMb
}

// gpuScrubReceipt is what pt-gpu-scrub.c prints; sizes in bytes.
type gpuScrubReceipt struct {
	OK       bool   `json:"ok"`
	Version  string `json:"version"`
	Error    string `json:"error"`
	Device   string `json:"device"`
	UUID     string `json:"uuid"`
	Total    uint64 `json:"total"`
	Free     uint64 `json:"free"`
	Scrubbed uint64 `json:"scrubbed"`
	Verified uint64 `json:"verified"` // read back as the pattern
	Zeroed   uint64 `json:"zeroed"`   // then read back as zeros
	Ms       int64  `json:"ms"`
}

// gpuScrubSays is every field a receipt of success must have.
var gpuScrubSays = []string{"version", "device", "uuid", "total", "free", "scrubbed", "verified", "zeroed", "ms"}

var gpuUUID = regexp.MustCompile(`^GPU-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)

// scrubGPUInVM clears the device's memory in a scrub VM. A var: the pool's own
// tests have no hypervisor.
//
// The VM inherits the device's lock, as an operator's command does: should this
// agent stop, the next one ends the VM (endOrphanScrubVMs) and touches the device
// only once it is gone. With no next agent its scope ends it.
var scrubGPUInVM = func(d *gpuDevice, lock *os.File) error {
	gpuMu.Lock()
	err := gpuLaunchErr
	gpuMu.Unlock()
	if err != nil {
		return err // no VM can be given a GPU here, this one neither
	}
	if !useSystemdRun() {
		m, _, _ := currentLaunchMode()
		return fmt.Errorf("no scrub VM without a scope to limit its memory and time: %s", m.Reason)
	}
	if _, err := os.Stat(gpuScrubImage()); err != nil {
		return fmt.Errorf("no scrub image (%w): run /opt/platinum/infra/gpu-scrub/build-image.sh as root, then restart the host agent", err)
	}

	name := "gpu-scrub-" + d.bdf
	args := gpuScrubArgs(d.bdf)
	gpuMu.Lock()
	d.owner = name // what lets the launch below into the device (grantGPUs)
	gpuMu.Unlock()
	defer func() {
		gpuMu.Lock()
		d.owner = ""
		gpuMu.Unlock()
	}()
	id, err := chPerVMPrepareLaunch(name, args)
	if err != nil {
		return err
	}
	// Whatever way this ends the uid is done: the reconcile kills anything still
	// running as it and takes its access back.
	defer chUIDs.launchFailed(id.UID)
	exe, err := gpuScrubExec(id, args)
	if err != nil {
		return err
	}

	// The guest's console is the hypervisor's stdout, apart from its own messages:
	// one of those in the middle of the receipt would spoil it.
	var console, messages tailBuffer
	cmd, err := startScoped(name, func() *exec.Cmd {
		c := gpuScrubCmd(name, append(exe, args...))
		c.Stdout, c.Stderr = &console, &messages
		c.ExtraFiles = []*os.File{lock}
		c.WaitDelay = 5 * time.Second
		return c
	}, nil)
	if err != nil {
		return err
	}
	chUIDs.bindPID(id.UID, cmd.Process.Pid)
	timeout := time.AfterFunc(gpuScrubTimeout, func() { _ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) })
	err = cmd.Wait()
	if !timeout.Stop() {
		err = fmt.Errorf("not done after %s", gpuScrubTimeout)
	}
	r, rerr := readGPUScrubReceipt(console.String(), d.model)
	if err = errors.Join(err, rerr); err == nil {
		err = bindGPUUUID(d, r.UUID)
	}
	if err != nil {
		// Here, not in the error: that goes to the control plane, which takes 500 bytes.
		log.Printf("[gpu] %s scrub VM failed: %v; its console ends %q; its hypervisor said %q", d.bdf, err,
			tailString(strings.TrimSpace(console.String()), 2000), tailString(strings.TrimSpace(messages.String()), 1000))
		return err
	}
	log.Printf("[gpu] %s memory cleared: %d of %d MiB written and read back in %d ms (%s)",
		d.bdf, r.Verified>>20, r.Total>>20, r.Ms, r.UUID)
	return nil
}

// bindGPUUUID holds a device to the card its first receipt named, for as long as
// this agent runs, and no two devices to one card: two cards of a model differ in
// nothing else a receipt says. The first is taken at its word, as nothing on a
// host without NVIDIA's driver tells a card's UUID. That it is this device's card
// rests on VFIO: the VM was given no other.
func bindGPUUUID(d *gpuDevice, uuid string) error {
	gpuMu.Lock()
	defer gpuMu.Unlock()
	if d.uuid != "" && d.uuid != uuid {
		return fmt.Errorf("the receipt is for %s, this device was %s", uuid, d.uuid)
	}
	for _, o := range gpuDevices {
		if o != d && o.uuid == uuid {
			return fmt.Errorf("the receipt is for %s, which is %s", uuid, o.bdf)
		}
	}
	d.uuid = uuid
	return nil
}

// endOrphanScrubVMs kills the scrub VMs an earlier agent left. Their receipts have
// no reader, and the devices are scrubbed again.
func endOrphanScrubVMs() {
	ents, _ := os.ReadDir(gpuProcRoot)
	for _, e := range ents {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		isOne := func() bool { comm, ok := procCommAt(gpuProcRoot, e.Name()); return ok && comm == gpuScrubProgram }
		if isOne() {
			log.Printf("[gpu] ending an earlier agent's scrub VM (pid %d)", pid)
			chUIDKill(pid, isOne)
		}
	}
}

// readGPUScrubReceipt finds the one receipt on the console and returns an error
// unless it says that this device's memory was cleared.
func readGPUScrubReceipt(console, model string) (r gpuScrubReceipt, err error) {
	found := 0
	var says map[string]json.RawMessage
	for _, line := range strings.SplitAfter(console, "\n") {
		body, ok := strings.CutPrefix(line, gpuScrubPrefix)
		if !ok {
			continue
		}
		found++
		if !strings.HasSuffix(body, "\n") {
			return r, errors.New("the receipt is cut short")
		}
		if err := errors.Join(json.Unmarshal([]byte(body), &says), json.Unmarshal([]byte(body), &r)); err != nil {
			return r, fmt.Errorf("unreadable receipt: %w", err)
		}
	}
	switch {
	case found != 1:
		return r, fmt.Errorf("%d receipts, want 1", found)
	case !r.OK && r.Error == "":
		return r, errors.New("the receipt says neither that it is ok nor why not")
	case !r.OK:
		return r, errors.New(r.Error)
	}
	for _, field := range gpuScrubSays {
		if v := string(says[field]); v == "" || v == "null" {
			return r, fmt.Errorf("the receipt has no %q", field)
		}
	}
	switch {
	case r.Version != gpuScrubVersion:
		return r, fmt.Errorf("the scrub image is version %q, this agent wants %s", r.Version, gpuScrubVersion)
	case r.Device != model:
		return r, fmt.Errorf("the receipt is for a %q, this is a %s", r.Device, model)
	case !gpuUUID.MatchString(r.UUID):
		return r, fmt.Errorf("the receipt's uuid is %q", r.UUID)
	case r.Ms <= 0:
		return r, fmt.Errorf("the receipt says it took %d ms", r.Ms)
	case r.Scrubbed == 0 || r.Verified != r.Scrubbed || r.Zeroed != r.Scrubbed || r.Scrubbed > r.Total || r.Scrubbed > r.Free:
		return r, fmt.Errorf("the receipt does not add up: %+v", r)
	case r.Total-r.Scrubbed > gpuScrubMaxLeft:
		return r, fmt.Errorf("only %d MiB cleared of %d (%d could be allocated)", r.Scrubbed>>20, r.Total>>20, r.Free>>20)
	}
	return r, nil
}

// gpuScrubArgs is the VM: the fleet's guest kernel, the image read-only as its
// root, the one device, and a console.
func gpuScrubArgs(bdf string) []string {
	args := []string{
		"--kernel", canonicalKernelPath(),
		// Warnings and worse, so a driver that fails says why above the receipt.
		"--cmdline", "console=ttyS0 loglevel=5 root=/dev/vda ro rootfstype=ext4 panic=0 clocksource=kvm-clock init=/usr/sbin/pt-gpu-scrub",
		"--cpus", gpuCPUsArg(chCPUsArg(gpuScrubCPUs, nil), 1),
		"--memory", chMemoryArg(gpuScrubRamMb, nil),
		"--disk", "path=" + gpuScrubImage() + ",readonly=on,image_type=raw",
		"--serial", "tty", "--console", "off",
	}
	return append(args, gpuDeviceArgs([]string{bdf})...)
}

// gpuScrubExec is what goes in front of args: the pin limit, the privilege drop,
// and the hypervisor under gpuScrubProgram.
func gpuScrubExec(id *chVMIdentity, args []string) ([]string, error) {
	bin, err := capFreeCH()
	if err != nil {
		return nil, err
	}
	link := filepath.Join(filepath.Dir(bin), gpuScrubProgram)
	if err := os.Symlink(filepath.Base(bin), link); err != nil && !os.IsExist(err) {
		return nil, err
	}
	return withPinLimit(append(chPrivDropPrefixAs(id), link), args, gpuScrubRamMb), nil
}

// gpuScrubCmd runs argv in a scope of its own, one that ends by itself should no
// agent be left to end it. Never without: should the slice go after scrubGPUInVM
// looked, the launch fails or is limited all the same.
func gpuScrubCmd(name string, argv []string) *exec.Cmd {
	unit := fmt.Sprintf("pt-%s-%d", name, time.Now().UnixNano())
	// Not vmScopeArgs' ceiling, twice the RAM: that is for memory snapshots.
	scope := append(vmScopeArgs(unit, gpuScrubCPUs, 0), fmt.Sprintf("--property=MemoryMax=%dM", gpuScrubMaxMb),
		fmt.Sprintf("--property=RuntimeMaxSec=%d", int(gpuScrubTimeout.Seconds())+15), "--property=TimeoutStopSec=5")
	cmd := exec.Command("systemd-run", append(append(scope, "--"), argv...)...)
	cmd.Env = sandboxChildProcessEnv()
	return cmd
}

// tailBuffer keeps the last 64 KiB written to it.
type tailBuffer struct{ buf bytes.Buffer }

func (b *tailBuffer) Write(p []byte) (int, error) {
	b.buf.Write(p)
	b.buf.Next(max(0, b.buf.Len()-64<<10))
	return len(p), nil
}

func (b *tailBuffer) String() string { return b.buf.String() }
