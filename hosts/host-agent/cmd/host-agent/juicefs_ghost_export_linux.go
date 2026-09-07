//go:build linux

package main

import (
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

// This is intentionally a sandbox-delete-only recovery for an old bind mount
// whose mountinfo entry survived after its dentry disappeared. It is not a
// generic ENOENT success path: the canonical root fd must prove it belongs to
// the unchanged JuiceFS superblock before Syncfs is attempted.
type juicefsGhostMount struct {
	mountID, device, root, target, fstype, source string
}

var (
	juicefsGhostConfig            = juicefsConfigFromEnv
	juicefsGhostConfigFingerprint = juicefsConfigFingerprint
	juicefsGhostNamespaceValid    = validateJuiceFSNamespace
	juicefsGhostReadMountInfo     = os.ReadFile
	juicefsGhostOpenRoot          = func(p string) (int, error) {
		return unix.Open(p, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	}
	juicefsGhostClose          = unix.Close
	juicefsGhostFstat          = unix.Fstat
	juicefsGhostSyncfs         = unix.Syncfs
	juicefsGhostRootGeneration = juicefsDeleteRootGeneration
	juicefsGhostCallerTimeout  = juicefsSyncFSTimeout
	juicefsGhostSandboxAbsent  = juicefsDetachSandboxAbsent
	juicefsGhostScopeAbsent    = juicefsProveAttachmentScopeAbsent
	juicefsGhostReadState      = readJuiceFSAttachmentState
)

type juicefsGhostExportCall struct {
	done      chan struct{}
	err       error
	meta      juicefsAttachmentMeta
	export    string
	fsUUID    string
	config    string
	mountRoot string
}

var juicefsGhostExportCalls struct {
	sync.Mutex
	inflight map[string]*juicefsGhostExportCall
}

func juicefsGhostMountFor(target string) (juicefsGhostMount, error) {
	b, err := juicefsGhostReadMountInfo("/proc/self/mountinfo")
	if err != nil {
		return juicefsGhostMount{}, err
	}
	unescape := strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`).Replace
	var found juicefsGhostMount
	for _, line := range strings.Split(string(b), "\n") {
		sep := strings.Index(line, " - ")
		if sep < 0 {
			continue
		}
		pre, post := strings.Fields(line[:sep]), strings.Fields(line[sep+3:])
		if len(pre) < 5 || len(post) < 2 || unescape(pre[4]) != target {
			continue
		}
		found = juicefsGhostMount{mountID: pre[0], device: pre[2], root: unescape(pre[3]), target: unescape(pre[4]), fstype: post[0], source: unescape(post[1])}
	}
	if found.mountID == "" {
		return juicefsGhostMount{}, errors.New("JuiceFS ghost export mount is absent")
	}
	return found, nil
}

func juicefsGhostMountEqual(a, b juicefsGhostMount) bool { return a == b }

func juicefsGhostExpectedRoot(meta juicefsAttachmentMeta) (string, error) {
	if validateJuiceFSIDs(map[string]string{"attachment_id": meta.AttachmentID, "volume_id": meta.VolumeID, "organization_id": meta.OrganizationID, "sandbox_id": meta.SandboxID}) != nil {
		return "", errors.New("JuiceFS ghost export identity is invalid")
	}
	if err := validateSharedSubpath(meta.Subpath); err != nil {
		return "", errors.New("JuiceFS ghost export subpath is invalid")
	}
	root := juicefsInternalPath(meta.OrganizationID, meta.VolumeID)
	if meta.Subpath != "" {
		root += "/" + meta.Subpath
	}
	return root, nil
}

func juicefsGhostDeviceMatches(dev uint64, raw string) bool {
	major, minor, ok := strings.Cut(raw, ":")
	if !ok || major == "" || minor == "" {
		return false
	}
	maj, err := strconv.ParseUint(major, 10, 32)
	if err != nil {
		return false
	}
	min, err := strconv.ParseUint(minor, 10, 32)
	return err == nil && unix.Major(dev) == uint32(maj) && unix.Minor(dev) == uint32(min)
}

func juicefsGhostConfigMatches(before, after juicefsConfig, beforeFP, afterFP string, meta juicefsAttachmentMeta) bool {
	return before.MountRoot != "" && before.MountRoot == after.MountRoot && before.FilesystemUUID != "" && before.FilesystemUUID == after.FilesystemUUID && beforeFP == afterFP && juicefsGhostNamespaceValid(before, meta.NamespaceFingerprint) == nil && juicefsGhostNamespaceValid(after, meta.NamespaceFingerprint) == nil
}

func juicefsGhostCanonicalFlush(c juicefsConfig, meta juicefsAttachmentMeta, export string) error {
	state, err := juicefsGhostReadState(meta.AttachmentID)
	if err != nil || !juicefsAttachmentIdentityMatches(state.Meta, meta) {
		return errors.New("JuiceFS ghost export attachment identity cannot be reproven")
	}
	beforeFP, err := juicefsGhostConfigFingerprint(c)
	if err != nil {
		return errors.New("JuiceFS ghost export configuration identity is unavailable")
	}
	exportBefore, err := juicefsGhostMountFor(export)
	if err != nil {
		return err
	}
	expectedRoot, err := juicefsGhostExpectedRoot(meta)
	if err != nil || exportBefore.root != expectedRoot || exportBefore.fstype != "fuse.juicefs" || exportBefore.source != "JuiceFS:"+c.FilesystemName {
		return errors.New("JuiceFS ghost export mount identity differs")
	}
	rootBefore, err := juicefsGhostMountFor(c.MountRoot)
	if err != nil || rootBefore.root != "/" || rootBefore.fstype != "fuse.juicefs" || rootBefore.source != "JuiceFS:"+c.FilesystemName || rootBefore.device != exportBefore.device || rootBefore.source != exportBefore.source {
		return errors.New("JuiceFS ghost export canonical root differs")
	}
	generationBefore, err := juicefsGhostRootGeneration(c)
	if err != nil {
		return errors.New("JuiceFS ghost export root generation is unavailable")
	}
	fd, err := juicefsGhostOpenRoot(c.MountRoot)
	if err != nil {
		return errors.New("JuiceFS ghost export canonical root cannot be opened")
	}
	defer juicefsGhostClose(fd)
	var st unix.Stat_t
	if err := juicefsGhostFstat(fd, &st); err != nil || !juicefsGhostDeviceMatches(uint64(st.Dev), exportBefore.device) {
		return errors.New("JuiceFS ghost export canonical root device differs")
	}
	if err := juicefsGhostSyncfs(fd); err != nil {
		return errors.New("JuiceFS host flush was not confirmed")
	}
	state, err = juicefsGhostReadState(meta.AttachmentID)
	if err != nil || !juicefsAttachmentIdentityMatches(state.Meta, meta) {
		return errors.New("JuiceFS ghost export attachment identity changed")
	}
	after, err := juicefsGhostConfig()
	if err != nil {
		return errors.New("JuiceFS ghost export configuration changed")
	}
	afterFP, err := juicefsGhostConfigFingerprint(after)
	if err != nil || !juicefsGhostConfigMatches(c, after, beforeFP, afterFP, meta) {
		return errors.New("JuiceFS ghost export configuration changed")
	}
	generationAfter, err := juicefsGhostRootGeneration(after)
	if err != nil || generationAfter != generationBefore {
		return errors.New("JuiceFS ghost export root generation changed")
	}
	exportAfter, exportErr := juicefsGhostMountFor(export)
	rootAfter, rootErr := juicefsGhostMountFor(after.MountRoot)
	if exportErr != nil || rootErr != nil || !juicefsGhostMountEqual(exportBefore, exportAfter) || !juicefsGhostMountEqual(rootBefore, rootAfter) {
		return errors.New("JuiceFS ghost export mount changed during flush")
	}
	return nil
}

func juicefsGhostCallMatches(call *juicefsGhostExportCall, meta juicefsAttachmentMeta, export string, c juicefsConfig, config string) bool {
	return juicefsAttachmentIdentityMatches(call.meta, meta) && call.export == export && call.fsUUID == c.FilesystemUUID && call.config == config && call.mountRoot == c.MountRoot
}

func juicefsFlushGhostExportForSandboxDelete(meta juicefsAttachmentMeta, export string, original error) error {
	if !juicefsSyncFSOpenENOENT(original) {
		return original
	}
	if !juicefsGhostSandboxAbsent(meta.SandboxID) {
		return errors.New("JuiceFS ghost export sandbox absence is not proven")
	}
	if err := juicefsGhostScopeAbsent(meta.AttachmentID); err != nil {
		return errors.New("JuiceFS ghost export scope absence is not proven")
	}
	c, err := juicefsGhostConfig()
	if err != nil || c.FilesystemUUID == "" || juicefsGhostNamespaceValid(c, meta.NamespaceFingerprint) != nil {
		return errors.New("JuiceFS ghost export namespace cannot be verified")
	}
	config, err := juicefsGhostConfigFingerprint(c)
	if err != nil {
		return errors.New("JuiceFS ghost export configuration identity is unavailable")
	}
	juicefsGhostExportCalls.Lock()
	if juicefsGhostExportCalls.inflight == nil {
		juicefsGhostExportCalls.inflight = make(map[string]*juicefsGhostExportCall)
	}
	call := juicefsGhostExportCalls.inflight[meta.AttachmentID]
	if call == nil {
		call = &juicefsGhostExportCall{done: make(chan struct{}), meta: meta, export: export, fsUUID: c.FilesystemUUID, config: config, mountRoot: c.MountRoot}
		juicefsGhostExportCalls.inflight[meta.AttachmentID] = call
		go func() {
			if !juicefsGhostExportRestartMu.TryRLock() {
				call.err = errors.New("JuiceFS ghost export root restart is in progress")
			} else {
				call.err = juicefsGhostCanonicalFlush(c, meta, export)
				juicefsGhostExportRestartMu.RUnlock()
			}
			juicefsGhostExportCalls.Lock()
			delete(juicefsGhostExportCalls.inflight, meta.AttachmentID)
			close(call.done)
			juicefsGhostExportCalls.Unlock()
		}()
	} else if !juicefsGhostCallMatches(call, meta, export, c, config) {
		juicefsGhostExportCalls.Unlock()
		return errors.New("JuiceFS ghost export in-flight identity differs")
	}
	juicefsGhostExportCalls.Unlock()
	select {
	case <-call.done:
		return call.err
	case <-time.After(juicefsGhostCallerTimeout):
		return fmt.Errorf("JuiceFS ghost export flush timed out; attachment remains fenced")
	}
}
