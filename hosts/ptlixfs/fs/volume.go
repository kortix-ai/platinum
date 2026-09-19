// Package fs implements a FUSE filesystem over a Lix volume served by lixvold.
//
// Read the README before trusting any POSIX guarantee here. The short version:
// Lix models a file as one SQL row of whole bytes. Everything that is not
// "the whole content of one path" is either emulated through a sidecar, or
// refused with a real errno. Nothing is silently faked.
package fs

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	gofs "github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
	"github.com/kortix-ai/platinum/hosts/ptlixfs/client"
)

// Measured capacity limits of @lix-js/sdk 0.17.1, on a live repository through
// lixvold. These are not tuning knobs; they are where the engine stops working.
//
//	total content 60 MiB -> writes succeed
//	total content 64 MiB -> every write fails with
//	                        LIX_STORAGE_COMMIT_OUTCOME_UNKNOWN wrapping
//	                        LIX_READ_RESOURCE_EXHAUSTED
//	                        ("buffered read result exceeds its byte or row budget")
//
// The cliff is on the VOLUME's total content, not on any one file: sixteen
// 4 MiB objects fail at the sixteenth exactly as one 64 MiB object does.
// Deleting content restores writability, so it behaves as a full filesystem.
const (
	// DefaultMaxFileBytes refuses a single file that could not fit under the
	// volume ceiling even in an otherwise empty volume.
	DefaultMaxFileBytes = 48 << 20

	// DefaultMaxVolumeBytes is the usable capacity of one Lix volume. Statfs
	// reports this rather than the configured quota, so `df` does not promise
	// gigabytes the engine will refuse at 64 MiB.
	DefaultMaxVolumeBytes = 60 << 20
)

// Options configures a mount.
type Options struct {
	Mountpoint string
	Client     *client.Client

	AllowOther bool
	Debug      bool

	// ReadCacheBytes caps the whole-file read cache for files that are not
	// currently open. 0 disables it.
	ReadCacheBytes int64

	// NodeLocalLocks, if set, lets the KERNEL do flock/fcntl locking locally
	// instead of forwarding it to us (where we refuse it).
	//
	// OFF BY DEFAULT AND DELIBERATELY SO. A node-local lock is only a lock
	// between processes on this one host. Two sandboxes on two hosts sharing
	// the same Lix volume will both take "the" lock and both win. Enable it
	// only when you know every user of the volume is on this host.
	NodeLocalLocks bool

	// Default ownership/permissions for objects that predate the sidecar
	// (files written into the volume by something other than ptlixfs).
	DefaultUID      uint32
	DefaultGID      uint32
	DefaultFileMode uint32 // permission bits only, e.g. 0644
	DefaultDirMode  uint32 // permission bits only, e.g. 0755

	// Sidecar write-back debounce. Zero uses 250ms/2s.
	MetaDebounce time.Duration
	MetaMaxDelay time.Duration

	// Quota fallbacks used by Statfs when the daemon does not report a quota.
	// Zero means "unknown" and Statfs says so (see Statfs).
	QuotaBytes  int64
	QuotaInodes int64

	// ReaddirPageSize is the `limit` passed to the daemon's list endpoint.
	ReaddirPageSize int

	// StrictRename refuses a directory rename with EOPNOTSUPP instead of
	// emulating it as N single-file moves. Lix cannot express an atomic
	// directory rename, so the emulation is the only way to provide the
	// capability at all -- set this when a caller would rather have the
	// refusal than a rename that is not atomic. See node.renameDirTree.
	StrictRename bool

	// MaxFileBytes is a HARD ceiling on a single file, enforced before any
	// byte is sent to the daemon.
	//
	// This is not tuning. A file larger than the volume's whole capacity can
	// never be stored, so sending it is pure waste -- and worse: measured
	// against @lix-js/sdk 0.17.1, a 64 MiB object written straight at the
	// daemon commits the row, fails its storage sync, and leaves a repository
	// that cannot be reopened at all, surviving a daemon restart. The volume is
	// destroyed permanently by that one write.
	//
	// Refusing above this ceiling before a byte leaves ptlixfs makes that
	// unreachable from inside the mount. Raise it only if a newer Lix has
	// raised MaxVolumeBytes with it. 0 disables the guard; do not.
	MaxFileBytes int64

	// MaxVolumeBytes caps what Statfs reports as the filesystem size, because
	// the configured volume quota (gigabytes) is not the capacity the engine
	// actually has (tens of megabytes). 0 disables the clamp and reports the
	// daemon's quota as-is.
	MaxVolumeBytes int64

	// OpTimeout bounds one daemon call. Zero uses 2 minutes (a whole-file PUT
	// of a large file is legitimately slow).
	OpTimeout time.Duration

	Logger *log.Logger
}

func (o *Options) applyDefaults() {
	if o.DefaultFileMode == 0 {
		o.DefaultFileMode = 0o644
	}
	if o.DefaultDirMode == 0 {
		o.DefaultDirMode = 0o755
	}
	if o.ReaddirPageSize <= 0 {
		o.ReaddirPageSize = 1000
	}
	if o.MaxFileBytes == 0 {
		o.MaxFileBytes = DefaultMaxFileBytes
	}
	if o.MaxVolumeBytes == 0 {
		o.MaxVolumeBytes = DefaultMaxVolumeBytes
	}
	if o.MaxVolumeBytes < 0 {
		o.MaxVolumeBytes = 0
	}
	if o.MaxFileBytes < 0 {
		o.MaxFileBytes = 0 // explicitly disabled
	}
	if o.OpTimeout <= 0 {
		o.OpTimeout = 2 * time.Minute
	}
	if o.Logger == nil {
		o.Logger = log.New(os.Stderr, "ptlixfs: ", log.LstdFlags|log.Lmsgprefix)
	}
}

// Volume is a mounted Lix volume.
type Volume struct {
	cl    *client.Client
	meta  *MetaStore
	cache *contentCache
	opts  Options
	log   *log.Logger

	root   *node
	server *fuse.Server

	quotaOnce sync.Once
	limitOnce sync.Once
	spaceOnce sync.Once

	// wedged latches once we have PROOF that the volume cannot be recovered
	// from inside the mount: a delete failed with the engine's terminal code,
	// so freeing space is impossible. Until then the same code is reported as
	// ENOSPC, which is both honest and actionable.
	wedged    atomic.Bool
	wedgeOnce sync.Once
}

// deleteOps are the operations whose failure proves space cannot be freed.
var deleteOps = map[string]bool{
	"unlink": true, "rmdir": true, "rename/delete-dest": true, "rename/cleanup": true,
}

// NewVolume builds the filesystem (it does not mount).
func NewVolume(opts Options) (*Volume, error) {
	if opts.Client == nil {
		return nil, errors.New("ptlixfs: Options.Client is required")
	}
	opts.applyDefaults()
	v := &Volume{
		cl:    opts.Client,
		cache: newContentCache(opts.ReadCacheBytes),
		opts:  opts,
		log:   opts.Logger,
	}
	v.meta = NewMetaStore(opts.Client, opts.MetaDebounce, opts.MetaMaxDelay, v.logf)
	v.root = &node{v: v, isDir: true}
	return v, nil
}

func (v *Volume) logf(format string, args ...any) {
	if v.log != nil {
		v.log.Printf(format, args...)
	}
}

func (v *Volume) debugf(format string, args ...any) {
	if v.opts.Debug {
		v.logf(format, args...)
	}
}

// ctx returns a bounded context for one daemon call. FUSE contexts are
// cancelled when the caller is interrupted, which would abandon a half-written
// whole-file PUT; we therefore derive from Background and rely on OpTimeout.
func (v *Volume) ctx() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), v.opts.OpTimeout)
}

// Mount loads the sidecar and mounts the filesystem. It returns once the mount
// is live; call Wait to block, Unmount to tear down.
func (v *Volume) Mount() error {
	ctx, cancel := v.ctx()
	err := v.meta.Load(ctx)
	cancel()
	if err != nil {
		return fmt.Errorf("load sidecar %s: %w", MetaPath, err)
	}
	v.meta.Start()

	sec := time.Second
	mopts := &gofs.Options{
		// Short timeouts: another host can change the volume underneath us and
		// there is no invalidation channel from lixvold. One second of kernel
		// caching is a deliberate, documented staleness window.
		EntryTimeout:    &sec,
		AttrTimeout:     &sec,
		NegativeTimeout: nil, // never cache a negative lookup: creates race with remote writes
		NullPermissions: true,
		Logger:          v.log,
	}
	mopts.Debug = v.opts.Debug
	mopts.AllowOther = v.opts.AllowOther
	mopts.FsName = "ptlixfs:" + v.cl.VolumeID()
	mopts.Name = "ptlixfs"
	mopts.DisableXAttrs = false
	// EnableLocks=true forwards flock/fcntl to us, where we refuse them
	// honestly. EnableLocks=false leaves the kernel to do node-local locking,
	// which is a real lock only on this host -- see Options.NodeLocalLocks.
	mopts.EnableLocks = !v.opts.NodeLocalLocks

	srv, err := gofs.Mount(v.opts.Mountpoint, v.root, mopts)
	if err != nil {
		_ = v.meta.Close(context.Background())
		return err
	}
	v.server = srv
	if v.opts.NodeLocalLocks {
		v.logf("WARNING: -node-local-locks is on. flock/fcntl are handled by " +
			"this kernel only. They are NOT visible to any other host sharing " +
			"this Lix volume and must not be relied on for mutual exclusion.")
	}
	return nil
}

// Wait blocks until the filesystem is unmounted.
func (v *Volume) Wait() {
	if v.server != nil {
		v.server.Wait()
	}
}

// Unmount tears the mount down, flushing the sidecar.
func (v *Volume) Unmount() error {
	var err error
	if v.server != nil {
		err = v.server.Unmount()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if mErr := v.meta.Close(ctx); mErr != nil && err == nil {
		err = mErr
	}
	return err
}

// Meta exposes the sidecar store (tests, debug dumps).
func (v *Volume) Meta() *MetaStore { return v.meta }

// Root returns the root inode embedder, for gofs.Mount in tests.
func (v *Volume) Root() gofs.InodeEmbedder { return v.root }

// StartSidecar starts the debounced flusher without mounting (tests).
func (v *Volume) StartSidecar(ctx context.Context) error {
	if err := v.meta.Load(ctx); err != nil {
		return err
	}
	v.meta.Start()
	return nil
}

// ----------------------------------------------------------- errno mapping

// errno maps a client error onto the errno a POSIX caller should see.
//
// The important case is ErrUnsupported: lixvold returns
// `lix_unsupported_operation` when Lix cannot express something. That becomes
// EOPNOTSUPP and is logged with the daemon's verbatim reason. It is never
// swallowed into a success.
func (v *Volume) errno(op, path string, err error) syscall.Errno {
	if err == nil {
		return 0
	}
	switch {
	case errors.Is(err, client.ErrNotFound):
		return syscall.ENOENT
	case errors.Is(err, client.ErrExists):
		return syscall.EEXIST
	case errors.Is(err, client.ErrNotEmpty):
		return syscall.ENOTEMPTY
	case errors.Is(err, client.ErrNotDir):
		return syscall.ENOTDIR
	case errors.Is(err, client.ErrIsDir):
		return syscall.EISDIR
	case errors.Is(err, client.ErrInvalid):
		return syscall.EINVAL
	case errors.Is(err, client.ErrQuota):
		return syscall.ENOSPC
	case errors.Is(err, client.ErrUnauthorized):
		return syscall.EACCES
	case errors.Is(err, client.ErrUnsupported):
		var ae *client.APIError
		if errors.As(err, &ae) {
			v.logf("%s %s refused by Lix: operation=%s reason=%q", op, path, ae.Operation, ae.Reason)
		} else {
			v.logf("%s %s refused by Lix: %v", op, path, err)
		}
		return syscall.EOPNOTSUPP
	case errors.Is(err, client.ErrTooLarge):
		return syscall.EFBIG
	case errors.Is(err, client.ErrEngine):
		// A raw @lix-js/sdk failure. We surface the engine's own code, because
		// it is the only thing that says what Lix actually refused, and we do
		// not dress it up as a POSIX condition we cannot justify.
		var ae *client.APIError
		if errors.As(err, &ae) {
			v.logf("%s %s: lix engine error lix_code=%s terminal=%v: %s",
				op, path, ae.LixCode, ae.TerminalEngineError(), ae.Message)
			// ENOSPC, and deliberately so. Measured on a live repository: once
			// a volume's total content reaches ~64 MiB, every write -- a
			// four-byte one included -- fails with these codes, and deleting
			// content makes them succeed again. That is a full filesystem, and
			// ENOSPC is the errno a caller can actually act on. EIO would
			// suggest corruption, and EFBIG would blame a file that is not the
			// problem.
			if ae.TerminalEngineError() {
				// A DELETE that fails this way is proof that space cannot be
				// freed, so the volume is not "full", it is unusable. Measured
				// on a partial replica: past the limit, writes, deletes AND
				// reads all fail, and no amount of deleting helps.
				if deleteOps[op] {
					v.wedged.Store(true)
					v.wedgeOnce.Do(func() {
						v.logf("%s %s: a DELETE failed with %s, so space cannot be "+
							"freed and this volume cannot be recovered from inside the "+
							"mount. Reporting EIO from here on: it is not a full "+
							"filesystem, it is a broken one. Recreate the volume.",
							op, path, ae.LixCode)
					})
					return syscall.EIO
				}
				if v.wedged.Load() {
					return syscall.EIO
				}
				v.spaceOnce.Do(func() {
					v.logf("%s %s: the Lix engine is refusing commits (%s). Reporting "+
						"ENOSPC: on a local_only volume this is a genuine capacity cliff "+
						"(~64 MiB of content) and deleting files clears it. If a delete "+
						"also fails, ptlixfs switches to EIO.", op, path, ae.LixCode)
				})
				return syscall.ENOSPC
			}
		}
		return syscall.EIO
	case errors.Is(err, context.DeadlineExceeded):
		v.logf("%s %s timed out after %s", op, path, v.opts.OpTimeout)
		return syscall.ETIMEDOUT
	case errors.Is(err, context.Canceled):
		return syscall.EINTR
	}
	v.logf("%s %s failed: %v", op, path, err)
	return syscall.EIO
}
