package main

// Node shares (docs/internal/volume-node-share-plan.md, P1d): a volume
// attached with share "node" is not a disk in this VM. The host serves its
// node replica over nodefs; this agent mounts a FUSE file system at the
// mount path and relays it (internal/nodefsrelay) over vsock to the host,
// CID 2 port 18050. The host knows which attachments this VM may mount: the
// connection's listener is the VM's identity, so the attachment id named
// here is only a choice among this sandbox's own.
//
//	vol_share_mount   {attachment_id, mount_path, read_only} -> {ok}
//	vol_share_unmount {attachment_id, mount_path}            -> {ok} | busy + holders
//
// Both are idempotent: the host re-issues the mount after a boot, a resume
// and an agent restart of its own. A relay that gave up (the host lost its
// session) is replaced; one still serving is left as it is.

import (
	"context"
	"fmt"
	"net"
	"os"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/kortix-ai/platinum/hosts/invm-agent/internal/nodefsrelay"
	"github.com/mdlayher/vsock"
)

// volSharePort is the host's nodefs port (host-agent vol_share.go).
const volSharePort = 18050

// volShareCap is advertised only where the kernel can mount FUSE.
const volShareCap = "vol1.nodefs"

type volShareMount struct {
	attachment string
	readOnly   bool
	relay      *nodefsrelay.Relay
}

var (
	volSharesMu sync.Mutex
	volShares   = map[string]*volShareMount{} // mount path -> share
)

// Seams for tests.
var (
	volShareDial = func(ctx context.Context) (net.Conn, error) {
		type res struct {
			c   net.Conn
			err error
		}
		ch := make(chan res, 1)
		go func() {
			c, err := vsock.Dial(vsock.Host, volSharePort, nil)
			ch <- res{c, err}
		}()
		select {
		case r := <-ch:
			return r.c, r.err
		case <-ctx.Done():
			go func() {
				if r := <-ch; r.c != nil {
					r.c.Close()
				}
			}()
			return nil, ctx.Err()
		}
	}
	volShareMountRelay = func(o nodefsrelay.Options) (*nodefsrelay.Relay, error) { return nodefsrelay.Mount(o) }
	volShareSeal       = volShareSetImmutable
	volShareFusePath   = "/dev/fuse"
)

// volShareSupported: the kernel has FUSE (a /dev/fuse to open).
func volShareSupported() bool {
	_, err := os.Stat(volShareFusePath)
	return err == nil
}

// guestCaps is agent_info's caps: vol1.nodefs only where FUSE works, vol1.await only where the image's launcher waits.
func guestCaps() []string {
	caps := []string{"proc", "upgrade", "resize", "vol1", "vol1.sync", "vol1.refreeze", "vol1.roview", "vol1.stage", swapCap, moveCap, sqliteCap, "clock_set", "cpu_online", scrubCap, "run_env", reseedCap, restoreInitCap}
	if volShareSupported() {
		caps = append(caps, volShareCap)
	}
	if launcherAwaitsVolumes() {
		caps = append(caps, volAwaitCap)
	}
	return caps
}

func relayDone(r *nodefsrelay.Relay) bool {
	select {
	case <-r.Done():
		return true
	default:
		return false
	}
}

func doVolShareMount(r req) resp {
	if r.AttachmentID == "" || len(r.AttachmentID) > 128 {
		return volFail(volErrBadRequest, "attachment_id is required")
	}
	if err := validVolMountPath(r.MountPath); err != nil {
		return volFail(volErrBadRequest, err.Error())
	}
	if !volShareSupported() {
		return volFail(volErrMountFailed, "this kernel has no /dev/fuse")
	}
	volSharesMu.Lock()
	defer volSharesMu.Unlock()
	if cur := volShares[r.MountPath]; cur != nil {
		if cur.attachment != r.AttachmentID {
			return volFail(volErrMountFailed, fmt.Sprintf("%s already shares %s", r.MountPath, cur.attachment))
		}
		if !relayDone(cur.relay) {
			return resp{OK: true}
		}
		// The relay gave up (its session is gone): its aborted mount comes
		// off, and a new session mounts in its place.
		cur.relay.Close()
		delete(volShares, r.MountPath)
	}
	mounts, err := readMountinfo("/proc/self/mountinfo")
	if err != nil {
		return volFail(volErrMountFailed, "mountinfo: "+err.Error())
	}
	for mp, s := range volMountPoints(mounts) {
		if mp == "/" {
			continue
		}
		if pathWithin(r.MountPath, mp) || pathWithin(mp, r.MountPath) {
			return volFail(volErrMountFailed, fmt.Sprintf("%s overlaps volume %s mounted at %s", r.MountPath, s, mp))
		}
	}
	for mp := range volShares {
		if pathWithin(r.MountPath, mp) || pathWithin(mp, r.MountPath) {
			return volFail(volErrMountFailed, fmt.Sprintf("%s overlaps the node share at %s", r.MountPath, mp))
		}
	}
	for _, m := range mounts {
		if m.mountPoint == r.MountPath {
			return volFail(volErrMountFailed, fmt.Sprintf("%s is already a mount point (%s)", r.MountPath, m.fsType))
		}
	}
	if st, err := os.Lstat(r.MountPath); err == nil && !st.IsDir() {
		return volFail(volErrMountFailed, r.MountPath+" exists and is not a directory")
	}
	undo, err := volMkdirMountPoint(r.MountPath)
	if err != nil {
		return volFail(volErrMountFailed, "mkdir: "+err.Error())
	}
	// The mount point is sealed (immutable) for as long as the share is ours.
	// Between a relay that gave up being taken off and its replacement going
	// on (a resume elsewhere, a host-agent restart), the path is the root
	// disk's own directory: a write there would succeed and never reach the
	// volume. Sealed, it fails (EPERM), and a writer that retries reaches the
	// share once it is back. The P7 move gate lost exactly the first append
	// after each move that way, into /shared/log on the root disk.
	if err := volShareSeal(r.MountPath, true); err != nil {
		fmt.Fprintf(os.Stderr, "invm-agent: seal node share mount point %s: %v\n", r.MountPath, err)
	}
	rl, err := volShareMountRelay(nodefsrelay.Options{Target: r.MountPath, ReadOnly: r.ReadOnly, Attachment: r.AttachmentID,
		Dial: volShareDial, HandshakeTimeout: 10 * time.Second})
	if err != nil {
		_ = volShareSeal(r.MountPath, false)
		undo()
		return volFail(volErrMountFailed, err.Error())
	}
	volShares[r.MountPath] = &volShareMount{attachment: r.AttachmentID, readOnly: r.ReadOnly, relay: rl}
	return resp{OK: true}
}

func doVolShareUnmount(r req) resp {
	if err := validVolMountPath(r.MountPath); err != nil {
		return volFail(volErrBadRequest, err.Error())
	}
	volSharesMu.Lock()
	defer volSharesMu.Unlock()
	cur := volShares[r.MountPath]
	if cur == nil {
		return resp{OK: true} // nothing of ours is mounted there
	}
	if r.AttachmentID != "" && cur.attachment != r.AttachmentID {
		return volFail(volErrBadRequest, fmt.Sprintf("%s shares %s, not %s", r.MountPath, cur.attachment, r.AttachmentID))
	}
	if !relayDone(cur.relay) {
		// Like a disk: never pulled from under a process that uses it.
		if mounts, err := readMountinfo("/proc/self/mountinfo"); err == nil {
			for _, m := range mounts {
				if m.mountPoint == r.MountPath {
					if hs := volHolders(m.dev, mounts); len(hs) > 0 {
						return resp{OK: false, Error: volErrBusy, Holders: hs}
					}
					break
				}
			}
		}
	}
	// Close tells the host, aborts the connection and detaches the mount.
	cur.relay.Close()
	delete(volShares, r.MountPath)
	// The share is gone for good: the directory is the guest's again (a
	// private disk may be mounted there next, or a process may use it).
	if err := volShareSeal(r.MountPath, false); err != nil {
		fmt.Fprintf(os.Stderr, "invm-agent: unseal %s: %v\n", r.MountPath, err)
	}
	return resp{OK: true}
}

// FS_IOC_GETFLAGS / FS_IOC_SETFLAGS (64-bit) and FS_IMMUTABLE_FL.
const (
	fsIocGetFlags = 0x80086601
	fsIocSetFlags = 0x40086602
	fsImmutableFl = 0x00000010
)

// volShareSetImmutable sets or clears the immutable flag of a directory:
// nothing, root included, can create, remove or rename an entry in it. A
// file system mounted on it is unaffected. Only for a directory that is not
// a mount point itself (it must be the root disk's directory, not a share).
func volShareSetImmutable(dir string, on bool) error {
	fd, err := syscall.Open(dir, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	var flags int
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), fsIocGetFlags, uintptr(unsafe.Pointer(&flags))); e != 0 {
		return e
	}
	want := flags &^ fsImmutableFl
	if on {
		want = flags | fsImmutableFl
	}
	if want == flags {
		return nil
	}
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), fsIocSetFlags, uintptr(unsafe.Pointer(&want))); e != 0 {
		return e
	}
	return nil
}
