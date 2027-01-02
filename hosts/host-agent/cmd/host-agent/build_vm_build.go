package main

// A template build in a VM of its own, the host's side.
//
// The guest runs this agent (build_vm_guest.go), which does there what the agent of
// any other host does itself: the same functions, from the source to the finished
// rootfs. The host only
//
//	gives    the request, on the command's stdin, and an uploaded source, as a disk
//	follows  the log, which it sends on as it does any build's
//	takes    the rootfs, a disk it reads but never mounts
//
// Then it goes on as for every build: the boot test and the upload (finishBuild).

import (
	"bytes"
	"cmp"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

// buildVMRequest is what the guest gets to know of a build command. It holds the
// app's own secrets, so it goes to the guest's memory and nowhere else.
type buildVMRequest struct {
	Op           string
	TemplateID   string
	TemplateName string
	Dockerfile   string
	Entrypoint   string
	SizeMb       int
	MaxSizeMb    int
	Env          buildEnv
	Builder      string // railpackBuilder, for an app without a Dockerfile
	// A repository's.
	Repo, Ref, Commit, Subdir string
	RepoToken                 repoToken `json:"-"` // the host gets it, and the guest has it as Token
	Token                     string
	// A build that keeps a folder and makes no template, and that folder for the guest.
	Site      *siteFolder `json:"-"`
	StaticDir string
	// A spec's.
	BaseImage string
	Steps     []map[string]any
	// Of an image that is only pulled. LoginOf is the command whose login the pull
	// needs, or "": the host asks for it and the guest gets the Login (registry_login.go).
	Image   string
	LoginOf string `json:"-"`
	Login   *registryLogin
	// An uploaded source: how much of the disk it is.
	ContextBytes int64
}

// forGuest is what goes to the guest. The token of a repository and the login of an image
// are asked for here, when a guest is there to use them: the control plane gives each once.
func (req buildVMRequest) forGuest(ctx context.Context) ([]byte, error) {
	var err error
	if req.Token, err = req.RepoToken.get(ctx, req.TemplateID); err != nil {
		return nil, err
	}
	if req.LoginOf != "" {
		login, err := loginFor(ctx, req.TemplateID, req.LoginOf, req.Image)
		if err != nil {
			return nil, err
		}
		req.Login = &login
	}
	return json.Marshal(req)
}

// buildVMResult is the guest's last word: what a build function returns.
type buildVMResult struct {
	Logs, Error string
	// It failed, and the guest had killed one of its processes for memory.
	OutOfMemory bool
	// How much of its disk the packed site takes, of a build that keeps a folder.
	SiteBytes int64
	// It worked. A result that is cut short, or none, does not say so.
	OK bool
}

func (r buildVMResult) good() bool { return r.OK && r.Error == "" }

// buildVMSays is one line of the guest's output: some of the log, or that a build
// that is quiet does work.
type buildVMSays struct {
	Log   string `json:"log,omitempty"`
	Moves bool   `json:"moves,omitempty"`
	Ready bool   `json:"ready,omitempty"` // the guest has all it takes, and the build begins
}

// buildVMMaxTemplateMb is the largest template of a build with no cap of its own.
const buildVMMaxTemplateMb = 64 << 10

// buildVMCmd starts this agent from the tools disk.
var buildVMCmd = []string{"sh", "-c", `set -e
	d=""; for b in /sys/block/vd*; do [ "$(cat "$b/serial")" != pt-build-tools ] || d="/dev/${b##*/}"; done
	mkdir -p ` + buildToolsMount + `
	mount -t squashfs -o ro "$d" ` + buildToolsMount + ` >&2
	exec ` + buildToolsMount + `/host-agent ` + buildVMSubcommand}

// buildTemplateInVM makes req's template at rootfsPath. contextS3Key is the uploaded
// source, if there is one. It returns what buildTemplateFromContext does.
func buildTemplateInVM(ctx context.Context, req buildVMRequest, contextS3Key, rootfsPath string) (logs string, err error) {
	if err := acquireBuildSlotFor(ctx, req.TemplateID); err != nil {
		return "", errBuildCancelled
	}
	defer releaseBuildSlot()
	if err := ensureGuestModulesForBuild(); err != nil {
		buildVMChecked.ok.Store(false)
		return err.Error(), err
	}
	if err := ensureBuildVMWorks(ctx); err != nil {
		return err.Error(), err
	}
	outBytes := int64(cmp.Or(req.MaxSizeMb, buildVMMaxTemplateMb)) << 20
	if req.Site != nil {
		req.StaticDir, outBytes = req.Site.dir, siteDiskBytes
	}
	rootGb := buildVMRootGb(req.MaxSizeMb)
	if err := buildVMRoom(rootGb, outBytes); err != nil {
		return err.Error(), err
	}

	ctx, cancel := context.WithTimeout(ctx, buildWallCeiling)
	defer cancel()
	follow := followBuildVM(req.TemplateID)
	defer follow.stop()
	var said []byte
	// A failure now is the host's: until the guest says it is ready, but for the steps that
	// wait for something else.
	hostsOwn := true
	err = runBuildVM(ctx, buildVMJob{
		RootDiskGb: rootGb,
		Disks: func(ctx context.Context, jail string) error {
			follow.step(nil)
			if err := putBuildTools(ctx, jail); err != nil {
				return err
			}
			if contextS3Key != "" {
				hostsOwn = false
				follow.step(func() int64 { return bytesIn(jail) })
				n, err := putBuildContext(ctx, contextS3Key, jail)
				if err != nil {
					return err
				}
				req.ContextBytes, hostsOwn = n, true
			}
			follow.step(nil) // the VM's start
			return newDisk(filepath.Join(jail, buildVMOut), outBytes)
		},
		Cmd: buildVMCmd,
		Stdin: func(ctx context.Context) ([]byte, error) {
			hostsOwn = false
			follow.step(nil)
			buildSlotAt.Store(req.TemplateID, time.Now()) // its VM's start is not the build's work (acquireBuildSlot)
			b, err := req.forGuest(ctx)
			hostsOwn = err == nil
			return b, err
		},
		Log: follow.write,
		Collect: func(ctx context.Context, jail string, result []byte) error {
			follow.step(nil)
			said = result
			disk := filepath.Join(jail, buildVMOut)
			if req.Site == nil {
				return takeBuild(ctx, result, disk, rootfsPath)
			}
			res, err := goodResult(result)
			if err != nil {
				return err
			}
			// Neither the question nor the upload says how far it is, and both have an end.
			follow.step(func() int64 { return time.Now().Unix() })
			return req.Site.uploadDisk(ctx, req.TemplateID, disk, res.SiteBytes)
		},
	})
	if err != nil && hostsOwn && !follow.isReady() && ctx.Err() == nil && !errors.Is(err, errBuildVMDiskFull) {
		buildVMChecked.ok.Store(false) // keepBuildVMChecked, or the next build, looks again
	}
	switch {
	case errors.As(err, new(*buildVMExit)):
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		err = fmt.Errorf("build killed: exceeded wall-time ceiling %s", buildWallCeiling)
	case ctx.Err() != nil:
		err = errBuildCancelled
	}
	return buildVMOutcome(said, err, rootGb, follow)
}

// buildVMOut is the disk the template is written to, in the VM's jail.
const buildVMOut = "build-out.raw"

// goodResult is the result of a build that says it worked.
func goodResult(said []byte) (res buildVMResult, err error) {
	if json.Unmarshal(said, &res) != nil || !res.good() {
		return res, &buildVMExit{Result: said}
	}
	return res, nil
}

// takeBuild takes the template of a build that says it worked.
func takeBuild(ctx context.Context, said []byte, disk, dst string) error {
	if _, err := goodResult(said); err != nil {
		return err
	}
	return takeRootfs(ctx, disk, dst)
}

// openBuildDisk opens a disk that a VM wrote, in a jail that its hypervisor can write too: a
// plain file with no other name, and never a link to one that is somebody else's.
func openBuildDisk(disk string) (*os.File, error) {
	f, err := os.OpenFile(disk, os.O_RDWR|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	st, err := f.Stat()
	if err == nil {
		if sys, ok := st.Sys().(*syscall.Stat_t); !st.Mode().IsRegular() || ok && sys.Nlink != 1 {
			err = errors.New("the disk of the build is not the file it was")
		}
	}
	if err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

// bytesIn is what the files of dir hold. A file that is written in any order is made as
// long as it will be first, so its length says nothing.
func bytesIn(dir string) (n int64) {
	files, _ := os.ReadDir(dir)
	for _, f := range files {
		if st, err := f.Info(); err == nil {
			if sys, ok := st.Sys().(*syscall.Stat_t); ok {
				n += int64(sys.Blocks) * 512
			}
		}
	}
	return n
}

// buildVMOutcome is what a build function returns, of a build whose guest said this at
// its end, or whose VM ended with err.
func buildVMOutcome(said []byte, err error, rootGb int, follow *buildVMLog) (string, error) {
	var ended *buildVMExit
	if errors.As(err, &ended) {
		said = ended.Result
	}
	var res buildVMResult
	if said == nil || json.Unmarshal(said, &res) != nil {
		if ended != nil {
			err = fmt.Errorf("build VM: %w: %.500s", err, bytes.TrimSpace(redacted(said)))
		}
		return follow.logs(), err
	}
	switch {
	case ended == nil:
	case res.OutOfMemory:
		err = errBuildMemory{buildVMRamGiB()}
	default:
		err = buildDiskFull(errors.New(redactSecrets(cmp.Or(res.Error, err.Error()))), res.Logs, int64(rootGb)<<30)
	}
	return redactSecrets(res.Logs), err
}

func redacted(b []byte) []byte { return []byte(redactSecrets(string(b))) }

// putBuildContext downloads the source into the jail and says how long it is: a disk
// is a whole number of blocks.
func putBuildContext(ctx context.Context, key, jail string) (int64, error) {
	disk := filepath.Join(jail, "build-ctx.ro.raw")
	ctx, cancel := context.WithTimeout(ctx, 15*time.Minute)
	defer cancel()
	if err := fetchBuildContext(ctx, key, disk); err != nil {
		return 0, fmt.Errorf("download build context %s: %w", key, err)
	}
	st, err := os.Stat(disk)
	if err != nil {
		return 0, err
	}
	const block = 4096
	return st.Size(), os.Truncate(disk, max((st.Size()+block-1)/block, 1)*block)
}

func newDisk(path string, size int64) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	return errors.Join(f.Truncate(size), f.Close())
}

// What e2fsck may take for the disk of a build. A few MB of made-up tables have it ask for
// gigabytes. The memory kept for the build's VM is free by then. Vars for the tests.
var (
	buildFsckMem  int64 = 2 << 30
	buildFsckTime       = 5 * time.Minute
)

// takeRootfs makes the disk a build wrote the template's rootfs at dst. What is on it
// is the customer's: this host reads the size it claims, and lets e2fsck, in its jail,
// say whether it is a whole file system. It never mounts it.
func takeRootfs(ctx context.Context, disk, dst string) error {
	f, err := openBuildDisk(disk)
	if err != nil {
		return err
	}
	defer f.Close()
	size, err := ext4Size(f)
	if err != nil {
		return fmt.Errorf("the build left no template: %w", err)
	}
	// Its hypervisor is gone: what e2fsck looks at is what is taken.
	if err := errors.Join(f.Truncate(size), f.Chown(os.Geteuid(), os.Getegid()), f.Chmod(0o644)); err != nil {
		return err
	}
	fsck := guestFS(disk, "prlimit", fmt.Sprintf("--as=%d", buildFsckMem), "e2fsck", "-fn", disk).readOnly().until(ctx)
	fsck.Timeout = buildFsckTime
	if out, err := fsck.combinedOutput(); err != nil {
		return fmt.Errorf("the build left a broken template: %w: %s", err, lastLine(string(out)))
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	return os.Rename(disk, dst)
}

// ext4Size is the length of the file system at the start of a disk, by its superblock.
func ext4Size(f *os.File) (int64, error) {
	st, err := f.Stat()
	if err != nil {
		return 0, err
	}
	sb := make([]byte, 1024)
	if _, err := f.ReadAt(sb, 1024); err != nil {
		return 0, err
	}
	u32 := func(at int) uint64 { return uint64(binary.LittleEndian.Uint32(sb[at:])) }
	const has64bit = 0x80
	blocks, logBlock := u32(4), u32(24)
	if u32(96)&has64bit != 0 {
		blocks |= u32(336) << 32
	}
	if binary.LittleEndian.Uint16(sb[56:]) != 0xEF53 || logBlock > 6 {
		return 0, errors.New("no ext4 file system on its disk")
	}
	block := uint64(1024) << logBlock
	if blocks == 0 || blocks > uint64(st.Size())/block {
		return 0, fmt.Errorf("a file system of %d blocks of %d on a disk of %d bytes", blocks, block, st.Size())
	}
	return int64(blocks * block), nil
}

// buildVMLog sends what a build VM says to the control plane, at the pace of every
// other build's log (runLowPrioBuildTemplate).
type buildVMLog struct {
	mu    sync.Mutex
	line  []byte // not ended yet
	text  []byte // not sent yet
	tail  []byte // the end of all of it
	moves bool
	ready bool // the guest was
	// Of a step the host does itself: what it has done so far, and the most it had at an
	// earlier look.
	did  func() int64
	most int64

	done, sent chan struct{}
}

const (
	buildVMTail    = 32 << 10
	buildVMMaxLine = 1 << 20
)

func followBuildVM(templateID string) *buildVMLog {
	l := &buildVMLog{done: make(chan struct{}), sent: make(chan struct{}), moves: true}
	sink := buildLogSink(templateID)
	go func() {
		defer close(l.sent)
		t := time.NewTicker(buildLogPollInterval)
		defer t.Stop()
		beat := time.Now()
		for ended := false; !ended; {
			select {
			case <-l.done:
				ended = true
			case <-t.C:
			}
			l.mu.Lock()
			text, moves := l.text, l.moves
			quiet := len(text) == 0
			if quiet && time.Since(beat) < buildHeartbeatInterval {
				l.mu.Unlock()
				continue
			}
			l.text, l.moves = nil, false
			did, most := l.did, l.most
			l.mu.Unlock()
			if quiet && !moves && did != nil {
				if n := did(); n > most {
					moves = true
					l.mu.Lock()
					l.most = n
					l.mu.Unlock()
				}
			}
			beat = time.Now()
			switch {
			case sink == nil:
			case !quiet:
				sink(text)
			case !ended:
				postBuildLog(templateID, "", moves, "")
			}
		}
	}()
	return l
}

// step says that the host starts its next step of the build, which is progress. One that
// can go on for longer than the control plane waits for progress says with did how much it
// has done, and moves as long as that grows.
func (l *buildVMLog) step(did func() int64) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.moves, l.did, l.most = true, did, 0
}

func (l *buildVMLog) isReady() bool { l.mu.Lock(); defer l.mu.Unlock(); return l.ready }

func (l *buildVMLog) stop() { close(l.done); <-l.sent }

func (l *buildVMLog) logs() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return redactSecrets(string(l.tail))
}

// write takes the guest's output as it comes, in pieces of any size.
func (l *buildVMLog) write(b []byte) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.line = append(l.line, b...)
	for {
		line, rest, whole := bytes.Cut(l.line, []byte("\n"))
		if !whole {
			break
		}
		l.line = rest
		if len(line) == 0 {
			continue
		}
		said := buildVMSays{}
		if line[0] != '{' {
			said.Log = string(line) + "\n" // not the agent's: a shell's, or runInBuildVM's
		} else if json.Unmarshal(line, &said) != nil {
			continue // cut off, where output was dropped
		}
		l.moves = l.moves || said.Moves
		l.ready = l.ready || said.Ready
		l.text = lastBytes(append(l.text, said.Log...), buildVMMaxLine)
		l.tail = lastBytes(append(l.tail, said.Log...), buildVMTail)
	}
	if len(l.line) > buildVMMaxLine {
		log.Printf("[build-vm] a line of more than %d bytes was dropped", buildVMMaxLine)
		l.line = nil
	}
}

func lastBytes(b []byte, n int) []byte {
	if len(b) <= n {
		return b
	}
	return bytes.Clone(b[len(b)-n:])
}
