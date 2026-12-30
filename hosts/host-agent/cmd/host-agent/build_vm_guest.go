package main

// A template build in a VM of its own, the guest's side: this agent, run once as root
// in the builder image, with the build's request on its stdin (build_vm_build.go).
//
// It runs the build functions as they are. What is different in a VM is here and at
// the uses of inBuildVM: there is one build, nothing outlives it, and nothing it
// writes leaves by another way than the disk of the finished rootfs, stdout (the log)
// and stderr (the result).

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"unicode/utf8"
)

const buildVMSubcommand = "build-in-vm"

// buildVMGuest is set in the guest alone.
type buildVMGuest struct {
	say    func(buildVMSays)
	memory string // a directory that is never on a disk
	init   int    // the VM's first process
}

// started is what runs for the build: what this process started, and the containers podman
// let go of, which are init's children then. The VM's own services are not the build's
// work, nor is the in-VM agent, which works each time the host asks for the log.
func (g *buildVMGuest) started() (roots []int) {
	all, _ := os.ReadDir("/proc")
	for _, e := range all {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		comm, _ := os.ReadFile(filepath.Join("/proc", e.Name(), "comm"))
		if parent := readPPID(pid); parent == os.Getpid() || parent == g.init && string(comm) == "conmon\n" {
			roots = append(roots, pid)
		}
	}
	return roots
}

var inBuildVM *buildVMGuest

// logSink is buildLogSink's in the guest.
func (g *buildVMGuest) logSink(templateID string) func([]byte) {
	return func(chunk []byte) {
		if len(chunk) == 0 {
			if buildMadeProgress(templateID) {
				g.say(buildVMSays{Moves: true})
			}
			return
		}
		// In pieces the in-VM agent can hold while the host reads the ones before.
		const piece = 16 << 10
		for len(chunk) > 0 {
			n := min(piece, len(chunk))
			for n < len(chunk) && n > piece-utf8.UTFMax && !utf8.RuneStart(chunk[n]) {
				n--
			}
			g.say(buildVMSays{Log: string(chunk[:n])})
			chunk = chunk[n:]
		}
	}
}

// bakeOutArgs has template-from-docker.sh write to the disk rootfsPath is in a guest.
func bakeOutArgs(rootfsPath string) []string {
	if inBuildVM == nil {
		return nil
	}
	return []string{"--out", rootfsPath}
}

// runBuildVMGuest is the subcommand.
func runBuildVMGuest() {
	log.SetOutput(io.Discard) // stderr is the result's
	// The kernel takes a process of the build when memory runs out, not this one, which
	// has to say so (lowPrioBuildCommand gives its children the usual score).
	_ = os.WriteFile("/proc/self/oom_score_adj", []byte("-1000"), 0)
	killed := oomKills()
	logs, err := buildInGuest(os.Stdin, os.Stdout)
	res := buildVMResult{Logs: logs, OK: err == nil}
	if err != nil {
		res.Error, res.OutOfMemory = err.Error(), oomKills() > killed
	}
	_ = json.NewEncoder(os.Stderr).Encode(res)
	if err != nil {
		os.Exit(1)
	}
}

// oomKills is how many processes the guest's kernel has killed for memory.
func oomKills() int {
	b, _ := os.ReadFile("/proc/vmstat")
	_, after, _ := strings.Cut(string(b), "\noom_kill ")
	n, _ := strconv.Atoi(strings.TrimSpace(strings.SplitN(after, "\n", 2)[0]))
	return n
}

func buildInGuest(stdin io.Reader, stdout io.Writer) (logs string, err error) {
	var req buildVMRequest
	if err := json.NewDecoder(stdin).Decode(&req); err != nil {
		return "", fmt.Errorf("build VM: read the request: %w", err)
	}
	out := json.NewEncoder(stdout)
	var one sync.Mutex // line at a time
	inBuildVM = &buildVMGuest{say: func(s buildVMSays) { one.Lock(); defer one.Unlock(); _ = out.Encode(s) }, memory: "/run/pt-build", init: 1}
	if err := prepareBuildGuest(inBuildVM.memory); err != nil {
		return "", fmt.Errorf("build VM: %w", err)
	}
	rootfs, err := guestDisk("pt-build-out")
	if err != nil {
		return "", err
	}
	if req.Mirror != "" {
		if err := useMirror(req.Mirror, func(s string) { inBuildVM.say(buildVMSays{Log: s}) }); err != nil {
			return "", fmt.Errorf("build VM: %w", err)
		}
	}
	inBuildVM.say(buildVMSays{Ready: true})
	ctx := context.Background() // the host ends the VM
	var railpack *railpackBuild
	if req.Builder == railpackBuilder {
		railpack = &railpackBuild{leaf: rootlessBuildCgroup(), ctx: ctx} // a name; nothing makes it here
	}
	switch req.Op {
	case buildVMCheckOp:
		return checkBuildGuest(rootfs)
	case "template.build_from_context":
		fetchBuildContext = func(_ context.Context, _, to string) error { return copyContextDisk(to, req.ContextBytes) }
		return buildTemplateFromContext(ctx, req.TemplateID, "", req.TemplateName, "the context disk", req.Dockerfile, req.Entrypoint, railpack, nil, req.Env, req.SizeMb, req.MaxSizeMb, rootfs)
	case "template.build_from_git":
		return buildTemplateFromGit(ctx, req.TemplateID, "", req.TemplateName, req.Repo, req.Ref, req.Commit, req.Subdir, req.Dockerfile, repoToken{given: req.Token}, railpack, nil, req.Env, req.SizeMb, req.MaxSizeMb, rootfs)
	case "template.build_from_image":
		loginOf := ""
		if req.Login != nil {
			loginOf = "this build"
			askRegistryLogin = func(context.Context, string, string) (registryLogin, error) { return *req.Login, nil }
		}
		return buildTemplateFromImage(ctx, req.TemplateID, req.TemplateName, req.Image, req.Entrypoint, loginOf, nil, req.SizeMb, req.MaxSizeMb, rootfs)
	case "template.build_from_spec":
		return buildTemplateFromSpec(req.TemplateID, "", req.TemplateName, req.BaseImage, req.Steps, req.Entrypoint, req.SizeMb, req.MaxSizeMb, rootfs)
	}
	return "", fmt.Errorf("build VM: cannot do %q", req.Op)
}

// checkBuildGuest does a little of what every build does, for checkBuildVM.
func checkBuildGuest(rootfs string) (string, error) {
	for _, does := range [][]string{{"podman", "info"}, {"mkfs.ext4", "-q", rootfs}} {
		if said, err := exec.Command(does[0], does[1:]...).CombinedOutput(); err != nil {
			return "", fmt.Errorf("%s: %w: %.200s", does[0], err, said)
		}
	}
	return "", nil
}

// prepareBuildGuest puts everything where the build functions and
// template-from-docker.sh look for it on a host.
func prepareBuildGuest(memory string) error {
	kver, err := os.ReadFile("/proc/sys/kernel/osrelease")
	if err != nil {
		return err
	}
	kmod, err := guestDisk(guestKmodSerial)
	if err != nil {
		return err
	}
	kernel := filepath.Join(dataRoot, "templates", "_kernel")
	modules := filepath.Join(kernel, "modules", strings.TrimSpace(string(kver)))
	// podman copies a RUN step's secrets into the container's own directory.
	containers := "/var/lib/containers/storage/overlay-containers"
	const staging = "/var/lib/containers/storage/tmp" // image_copy_tmp_dir: a pull does not make it
	for _, dir := range []string{memory, modules, containers, staging, filepath.Join(dataRoot, "builds")} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
	}
	for _, m := range [][]string{
		{"-t", "tmpfs", "-o", "mode=0700,nosuid,nodev", "tmpfs", memory},
		{"-t", "tmpfs", "-o", "mode=0700", "tmpfs", containers},
		{"-t", "squashfs", "-o", "ro", kmod, modules},
	} {
		if said, err := exec.Command("mount", m...).CombinedOutput(); err != nil {
			return fmt.Errorf("mount %s: %w: %s", m[len(m)-1], err, strings.TrimSpace(string(said)))
		}
	}
	for name, at := range map[string]string{ // nixpacks: where a host has one
		"nixpacks":   "/usr/local/bin/nixpacks",
		"vmlinux":    filepath.Join(kernel, "vmlinux"),
		"invm-agent": filepath.Join(dataRoot, "builds", "invm-agent"),
		"pt-ka":      filepath.Join(dataRoot, "builds", "pt-ka"),
	} {
		if _, err := os.Stat(filepath.Join(buildToolsMount, name)); err != nil {
			continue
		}
		if err := os.Symlink(filepath.Join(buildToolsMount, name), at); err != nil {
			return err
		}
	}
	for k, v := range map[string]string{
		"HOME":                "/root",
		"PT_TEMPLATE_BUILDER": filepath.Join(buildToolsMount, "template-from-docker.sh"),
	} {
		if err := os.Setenv(k, v); err != nil {
			return err
		}
	}
	return nil
}

// guestDisk is the device of the disk with this serial.
func guestDisk(serial string) (string, error) {
	all, _ := filepath.Glob("/sys/block/vd*/serial")
	for _, p := range all {
		if b, err := os.ReadFile(p); err == nil && strings.TrimSpace(string(b)) == serial {
			return filepath.Join("/dev", filepath.Base(filepath.Dir(p))), nil
		}
	}
	return "", fmt.Errorf("build VM: no disk %s", serial)
}

// copyContextDisk writes the uploaded source, the first size bytes of its disk, to the
// file to.
func copyContextDisk(to string, size int64) error {
	disk, err := guestDisk("pt-build-ctx")
	if err != nil {
		return err
	}
	src, err := os.Open(disk)
	if err != nil {
		return err
	}
	defer src.Close()
	dst, err := os.Create(to)
	if err != nil {
		return err
	}
	if _, err := io.CopyN(dst, src, size); err != nil {
		dst.Close()
		return err
	}
	return dst.Close()
}
