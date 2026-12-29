// Package nodefs serves one host directory to many guests as a FUSE file
// system, so every sandbox on a node that shares a volume reads and writes
// the same files (docs/internal/volume-node-share.md).
//
// The transport is the FUSE protocol itself, each message in a
// length-prefixed nodefswire frame on a stream connection: Cloud
// Hypervisor's hybrid vsock in production (stream-only; the host end is a
// unix socket per sandbox, <jail>/vsock.sock_<port>), where invm-agent's
// relay (hosts/invm-agent/internal/nodefsrelay) copies between the guest's
// /dev/fuse and the connection, and AF_UNIX stream socketpairs in tests.
// Nothing is added to the VM, so there is no device for a snapshot to
// capture or a restore to wedge on, which is what sank virtio-fs.
//
// A Session outlives its connections (channel_linux.go): requests and
// replies are numbered and kept until acknowledged, so a guest that
// reconnects resumes with every request applied exactly once, and the
// handles and locks it holds intact. A guest that stays away past
// Config.Linger loses its host fds and locks, and its open files are
// reopened by path on their next use (file_linux.go). Which shares a
// connection may have is the caller's Authorizer's decision, asked with
// the peer label of the listener the connection came in on.
//
// # Why not go-fuse's loopback node
//
// go-fuse (v2.11.0) serves the protocol: fuse.NewServer accepts the magic
// mountpoint "/dev/fd/N" and reads requests from fd N without mounting, which
// works for a seqpacket socket because every read returns one whole message
// and every reply is one writev; each session gives it one end of an
// internal seqpacket pair. Its loopback file system does not fit a
// hostile guest (a guest is root in its VM and can write any FUSE message,
// not only what its kernel would send):
//
//   - every op except Open joins a path and calls a path syscall, so LOOKUP
//     of ".." walks out of the root, and a directory swapped for a symlink
//     on the host is followed;
//   - Open uses openat2(RESOLVE_NO_SYMLINKS), which still lets ".." climb out;
//   - Open strips O_APPEND, so two guests appending to one file pick their
//     offsets from their own stale sizes and overwrite each other.
//
// So the node type here is our own and the file handle is go-fuse's
// LoopbackFile (pread/pwrite, OFD fcntl locks and flock on the host fd)
// with the ioctl and passthrough doors shut. Every path is resolved with
// openat2(RESOLVE_BENEATH|RESOLVE_NO_SYMLINKS|RESOLVE_NO_XDEV) from the
// root's fd, every name the guest sends is checked to be a single path
// component, and nothing but regular files is ever opened for I/O.
//
// # Coherence between guests
//
// A guest caches file attributes for about one clock tick at most, and
// only if its relay delivers attribute invalidations in order
// (attr_linux.go); every OPEN reply is preceded by one. So a guest's open()
// and read() after another guest's write and close always see the new size
// and bytes (close-to-open, with no notification on the critical path; the
// first read past the size refreshes it, and a short READ shrinks it,
// because the guest's relay hands the kernel the empty answers of the READs
// after it later: nodefsrelay/readorder_linux.go), and a
// stat() without an open sees them within that tick. What a guest caches of a file's pages or a directory's
// listing (FOPEN_CACHE_DIR) is validated by the host at every open: it is
// kept only if the object's size, mtime and ctime are what they were when
// the cache was filled, and only if that stamp was settled (the clock had
// moved past ctime) and no older handle of the guest could still be
// filling it (cache_linux.go). Otherwise the open drops it. Names may be
// cached: an op on a node whose path no longer names the same host inode
// answers ESTALE, which makes the guest VFS redo the walk with
// LOOKUP_REVAL. The host also pushes FUSE_NOTIFY_INVAL_* to every other
// guest sharing the root when a path changes, asynchronously, so readers
// that keep a file open and cached directory attributes catch up within
// one transport hop.
//
// A guest may hold a lease on a directory it made, or on one whose names
// it was sent (lease_linux.go): its relay then answers the directory's
// GETATTR, the LOOKUPs of names it does not have and the FLUSH (close) of
// the files in it, and its kernel caches those files for longer. Any
// other change there, from another guest or another host, waits for the
// lease to end first, and for every FLUSH its relay answered to be done.
package nodefs
