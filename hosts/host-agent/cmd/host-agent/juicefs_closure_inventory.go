package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Injectable because the proof is tested against a synthetic host view. Every
// reader is mandatory: an unreadable source is uncertainty, never emptiness.
var juicefsClosureInventoryRead = os.ReadFile
var juicefsClosureInventoryReadDir = os.ReadDir
var juicefsClosureInventoryReadlink = os.Readlink
var juicefsClosureInventoryStat = os.Stat
var juicefsClosureInventoryScriptRead = os.ReadFile
var juicefsClosureInventoryScriptStat = os.Stat
var juicefsClosureInventoryService = juicefsClosureServiceIdentity

type juicefsClosureService struct {
	mainPID      int
	controlGroup string
}

// The runtime probe checks this before returning a ClientPID. Re-read it for
// the inventory: the closure witness must name the service that exists now,
// not a unit identity observed before a stop/restart race.
func juicefsClosureServiceIdentity() (juicefsClosureService, error) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "systemctl", "show", "--property=MainPID,ControlGroup", "platinum-juicefs-mount.service").Output()
	if err != nil {
		return juicefsClosureService{}, errors.New("JuiceFS closure service identity is unavailable")
	}
	fields := map[string]string{}
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		key, value, ok := strings.Cut(line, "=")
		if ok {
			fields[key] = value
		}
	}
	mainPID, err := strconv.Atoi(strings.TrimSpace(fields["MainPID"]))
	group := strings.TrimSpace(fields["ControlGroup"])
	if err != nil || mainPID <= 0 || !strings.HasPrefix(group, "/") || strings.Contains(group, "..") {
		return juicefsClosureService{}, errors.New("JuiceFS closure service identity is invalid")
	}
	return juicefsClosureService{mainPID: mainPID, controlGroup: group}, nil
}

type juicefsClosureProcess struct {
	pid, parent int
	state       string
	flags       uint64
	exe         string
	dev, inode  uint64
	cgroup      string
	cmdline     string
}

func juicefsClosureProcStat(pid string) (state string, parent int, flags uint64, err error) {
	b, err := juicefsClosureInventoryRead(filepath.Join("/proc", pid, "stat"))
	if err != nil {
		return "", 0, 0, err
	}
	close := strings.LastIndexByte(string(b), ')')
	if close < 0 {
		return "", 0, 0, errors.New("malformed proc stat")
	}
	f := strings.Fields(string(b)[close+1:])
	// Fields after comm begin with state (3), ppid (4), then flags (9).
	if len(f) < 7 {
		return "", 0, 0, errors.New("malformed proc stat")
	}
	parent, parentErr := strconv.Atoi(f[1])
	flags, flagsErr := strconv.ParseUint(f[6], 10, 64)
	if parentErr != nil || flagsErr != nil || parent < 0 {
		return "", 0, 0, errors.New("malformed proc stat")
	}
	return f[0], parent, flags, nil
}

func juicefsClosureInCgroup(raw, group string) bool {
	return strings.Contains(raw, ":"+group+"\n") || strings.HasSuffix(raw, ":"+group)
}

func juicefsClosureExeIdentity(pid string) (string, uint64, uint64, error) {
	exe, err := juicefsClosureInventoryReadlink(filepath.Join("/proc", pid, "exe"))
	if err != nil {
		return "", 0, 0, err
	}
	info, err := juicefsClosureInventoryStat(filepath.Join("/proc", pid, "exe"))
	if err != nil {
		return "", 0, 0, err
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st.Ino == 0 {
		return "", 0, 0, errors.New("executable inode unavailable")
	}
	return exe, uint64(st.Dev), st.Ino, nil
}

func juicefsClosureReadProcess(pid int) (juicefsClosureProcess, error) {
	name := strconv.Itoa(pid)
	cmd, err := juicefsClosureInventoryRead(filepath.Join("/proc", name, "cmdline"))
	if err != nil {
		return juicefsClosureProcess{}, err
	}
	state, parent, flags, err := juicefsClosureProcStat(name)
	if err != nil {
		return juicefsClosureProcess{}, err
	}
	if len(cmd) == 0 {
		if flags&0x00200000 != 0 {
			return juicefsClosureProcess{pid: pid, state: state, parent: parent, flags: flags}, nil
		}
		return juicefsClosureProcess{}, errors.New("empty-argv userspace process")
	}
	exe, dev, inode, err := juicefsClosureExeIdentity(name)
	if err != nil {
		// A vanished exe link can also mean a still-live task has hidden or
		// replaced its executable. Only a second stat proving zombie/vanished
		// makes the race harmless.
		if juicefsClosureVanished(err) {
			state, _, _, stateErr := juicefsClosureProcStat(name)
			if juicefsClosureVanished(stateErr) || state == "Z" {
				return juicefsClosureProcess{}, err
			}
			return juicefsClosureProcess{}, errors.New("live process executable disappeared")
		}
		return juicefsClosureProcess{}, err
	}
	cgroup, err := juicefsClosureInventoryRead(filepath.Join("/proc", name, "cgroup"))
	if err != nil {
		return juicefsClosureProcess{}, err
	}
	return juicefsClosureProcess{pid: pid, parent: parent, state: state, flags: flags, exe: exe, dev: dev, inode: inode, cgroup: string(cgroup), cmdline: string(cmd)}, nil
}

func juicefsClosureProcessEvidence(pid int) (bool, map[string]bool, error) {
	entries, err := juicefsClosureInventoryReadDir(filepath.Join("/proc", strconv.Itoa(pid), "fd"))
	if err != nil {
		return false, nil, err
	}
	pipes := map[string]bool{}
	hasFuse := false
	for _, entry := range entries {
		link, err := juicefsClosureInventoryReadlink(filepath.Join("/proc", strconv.Itoa(pid), "fd", entry.Name()))
		if err != nil {
			return false, nil, err
		}
		if link == "/dev/fuse" {
			hasFuse = true
		}
		if strings.HasPrefix(link, "pipe:[") && strings.HasSuffix(link, "]") {
			pipes[link] = true
		}
	}
	return hasFuse, pipes, nil
}

const (
	juicefsClosureLauncherScript = "/opt/platinum/infra/scripts/juicefs-mount.sh"
	juicefsClosureSafeLogScript  = "/opt/platinum/infra/scripts/juicefs-safe-log.sh"
	juicefsClosureSafeLogAwk     = "/usr/bin/awk"
)

func juicefsClosureRunsScript(p juicefsClosureProcess, script string) bool {
	if filepath.Base(p.exe) != "bash" {
		return false
	}
	for _, arg := range strings.Split(p.cmdline, "\x00") {
		if arg == script {
			return true
		}
	}
	return false
}

type juicefsClosureSafeLogIdentity struct {
	dev, inode uint64
	program    [sha256.Size]byte
}

// The redactor execs awk, so only the installed root-owned script can state
// its program. Matching a word in argv would let an unrelated awk process
// masquerade as the pipeline endpoint.
func juicefsClosureReadSafeLogIdentity() (juicefsClosureSafeLogIdentity, error) {
	info, err := juicefsClosureInventoryScriptStat(juicefsClosureSafeLogScript)
	if err != nil {
		return juicefsClosureSafeLogIdentity{}, err
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st.Uid != 0 || st.Ino == 0 || info.Mode()&0o022 != 0 {
		return juicefsClosureSafeLogIdentity{}, errors.New("safe-log script identity is unsafe")
	}
	script, err := juicefsClosureInventoryScriptRead(juicefsClosureSafeLogScript)
	if err != nil {
		return juicefsClosureSafeLogIdentity{}, err
	}
	const prefix = "exec awk '"
	start := strings.Index(string(script), prefix)
	if start < 0 {
		return juicefsClosureSafeLogIdentity{}, errors.New("safe-log program is unavailable")
	}
	program := script[start+len(prefix):]
	end := strings.LastIndex(string(program), "\n'")
	if end < 0 || strings.TrimSpace(string(program[end+2:])) != "" {
		return juicefsClosureSafeLogIdentity{}, errors.New("safe-log program is malformed")
	}
	awkInfo, err := juicefsClosureInventoryScriptStat(juicefsClosureSafeLogAwk)
	if err != nil {
		return juicefsClosureSafeLogIdentity{}, err
	}
	awkStat, ok := awkInfo.Sys().(*syscall.Stat_t)
	if !ok || awkStat.Ino == 0 {
		return juicefsClosureSafeLogIdentity{}, errors.New("safe-log executable identity is unavailable")
	}
	return juicefsClosureSafeLogIdentity{dev: uint64(awkStat.Dev), inode: awkStat.Ino, program: sha256.Sum256([]byte(program[:end+1]))}, nil
}

func juicefsClosureSafeLogProcess(p juicefsClosureProcess, want juicefsClosureSafeLogIdentity) bool {
	if p.dev != want.dev || p.inode != want.inode {
		return false
	}
	args := strings.Split(p.cmdline, "\x00")
	return len(args) >= 2 && sha256.Sum256([]byte(args[1])) == want.program
}

func juicefsClosureVanished(err error) bool {
	return os.IsNotExist(err) || errors.Is(err, syscall.ESRCH)
}

// Accept exactly the current probe client and its same-executable service
// ancestors. A same-executable sibling is an alias, and any other task in the
// mount service cgroup is an unaccounted actor. Both fail closure.
func juicefsClosureProcInventory(_ juicefsConfig, rootPID int, service juicefsClosureService) error {
	procs, err := juicefsClosureInventoryReadDir("/proc")
	if err != nil {
		return errors.New("JuiceFS closure process inventory unreadable")
	}
	byPID := map[int]juicefsClosureProcess{}
	for _, entry := range procs {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}
		p, err := juicefsClosureReadProcess(pid)
		if err != nil {
			if juicefsClosureVanished(err) {
				continue
			}
			return errors.New("JuiceFS closure process identity unreadable")
		}
		if p.exe == "" { // a kernel thread cannot be a guest or JuiceFS client
			continue
		}
		byPID[pid] = p
		identity := strings.ToLower(p.exe + " " + strings.ReplaceAll(p.cmdline, "\x00", " "))
		if strings.Contains(identity, "cloud-hypervisor") || strings.Contains(identity, "virtiofsd") {
			return fmt.Errorf("JuiceFS closure found live guest transport pid %d", pid)
		}
	}

	client, ok := byPID[rootPID]
	if !ok || client.state == "Z" || !juicefsClosureInCgroup(client.cgroup, service.controlGroup) {
		return errors.New("JuiceFS closure canonical runtime client is not in the current service cgroup")
	}
	main, ok := byPID[service.mainPID]
	if !ok || main.state == "Z" || !juicefsClosureInCgroup(main.cgroup, service.controlGroup) || !juicefsClosureRunsScript(main, juicefsClosureLauncherScript) {
		return errors.New("JuiceFS closure service main process is unavailable")
	}

	allowed := map[int]bool{}
	var chain []juicefsClosureProcess
	pid := rootPID
	for steps := 0; steps < 64; steps++ {
		p, ok := byPID[pid]
		if !ok || p.state == "Z" || !juicefsClosureInCgroup(p.cgroup, service.controlGroup) {
			return errors.New("JuiceFS closure client ancestry is not the canonical service topology")
		}
		allowed[pid] = true
		chain = append(chain, p)
		if pid == service.mainPID {
			break
		}
		if p.parent <= 0 || allowed[p.parent] {
			return errors.New("JuiceFS closure client ancestry does not reach service main process")
		}
		pid = p.parent
	}
	if !allowed[service.mainPID] {
		return errors.New("JuiceFS closure client ancestry exceeds service proof bound")
	}
	// Both shell wrappers exec: the steady state is launcher→client, or (for a
	// patched client) launcher→guardian→client. A metadata-shell ancestor would
	// prove a stale/non-exec wrapper, not this unit's configured topology.
	if len(chain) != 2 && len(chain) != 3 {
		return errors.New("JuiceFS closure client has an unconfigured launcher topology")
	}
	if !juicefsClosureRunsScript(chain[len(chain)-1], juicefsClosureLauncherScript) {
		return errors.New("JuiceFS closure main launcher is not configured")
	}
	if len(chain) == 3 && (chain[1].dev != client.dev || chain[1].inode != client.inode) {
		return errors.New("JuiceFS closure client guardian executable does not match")
	}
	clientHasFuse, _, err := juicefsClosureProcessEvidence(rootPID)
	if err != nil || !clientHasFuse {
		return errors.New("JuiceFS closure probed client has no readable FUSE descriptor")
	}
	safeIdentity, err := juicefsClosureReadSafeLogIdentity()
	if err != nil {
		return errors.New("JuiceFS closure safe-log identity is unavailable")
	}
	safeLogs := 0
	allowedPipes, safePipes := map[string]bool{}, map[string]bool{}

	for pid, p := range byPID {
		inService := juicefsClosureInCgroup(p.cgroup, service.controlGroup)
		sameExe := p.dev == client.dev && p.inode == client.inode
		hasFuse, pipes, err := juicefsClosureProcessEvidence(pid)
		if err != nil {
			return errors.New("JuiceFS closure FUSE descriptor inventory is unreadable")
		}
		if hasFuse && !allowed[pid] {
			return fmt.Errorf("JuiceFS closure found foreign FUSE client pid %d", pid)
		}
		if allowed[pid] {
			for pipe := range pipes {
				allowedPipes[pipe] = true
			}
		}
		if !allowed[pid] && inService && juicefsClosureSafeLogProcess(p, safeIdentity) && !hasFuse {
			safeLogs++
			for pipe := range pipes {
				safePipes[pipe] = true
			}
			continue
		}
		if (inService || sameExe || hasFuse) && !allowed[pid] {
			return fmt.Errorf("JuiceFS closure found noncanonical client or service sibling pid %d", pid)
		}
	}
	pipeBound := false
	for pipe := range safePipes {
		pipeBound = pipeBound || allowedPipes[pipe]
	}
	if safeLogs != 1 || !pipeBound {
		return errors.New("JuiceFS closure configured safe-log sibling is unavailable")
	}
	return nil
}

type juicefsClosureMount struct{ id, root, target, fstype, source string }

func juicefsClosureCanonicalMounts(data []byte, c juicefsConfig) ([]juicefsClosureMount, error) {
	var found []juicefsClosureMount
	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		parts := strings.Split(line, " - ")
		if len(parts) != 2 {
			return nil, errors.New("JuiceFS closure mount inventory malformed")
		}
		pre, post := strings.Fields(parts[0]), strings.Fields(parts[1])
		if len(pre) < 5 || len(post) < 3 {
			return nil, errors.New("JuiceFS closure mount inventory malformed")
		}
		if !strings.Contains(strings.ToLower(post[0]), "juicefs") {
			continue
		}
		if pre[4] != c.MountRoot || pre[3] != "/" {
			return nil, errors.New("JuiceFS closure found a noncanonical JuiceFS mount or bind alias")
		}
		found = append(found, juicefsClosureMount{pre[0], pre[3], pre[4], post[0], post[1]})
	}
	if len(found) != 1 {
		return nil, errors.New("JuiceFS closure cannot identify canonical root mount")
	}
	return found, nil
}

func juicefsClosureMountInventory(c juicefsConfig, rootPID int) error {
	b, err := juicefsClosureInventoryRead("/proc/self/mountinfo")
	if err != nil {
		return errors.New("JuiceFS closure mount inventory unreadable")
	}
	canonical, err := juicefsClosureCanonicalMounts(b, c)
	if err != nil {
		return err
	}
	clientData, err := juicefsClosureInventoryRead(filepath.Join("/proc", strconv.Itoa(rootPID), "mountinfo"))
	if err != nil {
		return errors.New("JuiceFS closure client mount binding is unreadable")
	}
	clientMounts, err := juicefsClosureCanonicalMounts(clientData, c)
	if err != nil || clientMounts[0] != canonical[0] {
		return errors.New("JuiceFS closure probed client is not bound to canonical root mount")
	}
	if _, err := juicefsRootMountGeneration(c); err != nil {
		return errors.New("JuiceFS closure root mount generation is unavailable")
	}
	return nil
}

func juicefsClosureCgroupInventory(root string) error {
	var walk func(string, bool) error
	walk = func(dir string, watched bool) error {
		ents, err := juicefsClosureInventoryReadDir(dir)
		if err != nil {
			return errors.New("JuiceFS closure cgroup inventory unreadable")
		}
		for _, e := range ents {
			p := filepath.Join(dir, e.Name())
			match := watched || e.Name() == "pt-vms.slice" || strings.HasPrefix(e.Name(), "pt-vm-") || strings.HasPrefix(e.Name(), "pt-vfsd-")
			if e.IsDir() {
				if err := walk(p, match); err != nil {
					return err
				}
				continue
			}
			if !watched || e.Name() != "cgroup.procs" {
				continue
			}
			b, err := juicefsClosureInventoryRead(p)
			if err != nil || strings.TrimSpace(string(b)) != "" {
				return errors.New("JuiceFS closure found populated or unreadable guest cgroup")
			}
		}
		return nil
	}
	return walk(root, false)
}

// Allows only the current canonical root client/mount; all guest transports,
// aliases, and unreadable evidence fail closed.
func juicefsCompletePhysicalEmptyInventory(c juicefsConfig) error {
	probe, err := juicefsRuntimeClientProbe(c)
	if err != nil || probe.ClientPID <= 0 {
		return errors.New("JuiceFS closure canonical runtime client is unavailable")
	}
	service, err := juicefsClosureInventoryService()
	if err != nil {
		return err
	}
	if err := juicefsClosureProcInventory(c, probe.ClientPID, service); err != nil {
		return err
	}
	if err := juicefsClosureMountInventory(c, probe.ClientPID); err != nil {
		return err
	}
	return juicefsClosureCgroupInventory("/sys/fs/cgroup")
}
