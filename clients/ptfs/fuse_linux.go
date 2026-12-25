//go:build linux

package main

import (
	"context"
	"sync"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
)

// The Linux front end: a FUSE file system over a Volume. Every operation
// is the Volume's; this file only translates. A pinned mount lets the
// kernel cache everything forever (its commit never changes); a live one
// keeps entries and attributes for a second and drops a file's pages when
// it is opened at a new version (close-to-open).

type fsys struct {
	v       *Volume
	timeout time.Duration

	mu  sync.Mutex
	reg map[uint64]*fnode // inodes the kernel knows, for invalidation
}

type fnode struct {
	fs.Inode
	s *fsys
	n *Node

	mu     sync.Mutex
	opened string // the version the kernel's pages are of
}

var (
	_ fs.NodeLookuper   = (*fnode)(nil)
	_ fs.NodeReaddirer  = (*fnode)(nil)
	_ fs.NodeGetattrer  = (*fnode)(nil)
	_ fs.NodeSetattrer  = (*fnode)(nil)
	_ fs.NodeOpener     = (*fnode)(nil)
	_ fs.NodeCreater    = (*fnode)(nil)
	_ fs.NodeMkdirer    = (*fnode)(nil)
	_ fs.NodeSymlinker  = (*fnode)(nil)
	_ fs.NodeUnlinker   = (*fnode)(nil)
	_ fs.NodeRmdirer    = (*fnode)(nil)
	_ fs.NodeRenamer    = (*fnode)(nil)
	_ fs.NodeReadlinker = (*fnode)(nil)
	_ fs.NodeStatfser   = (*fnode)(nil)
	_ fs.NodeReader     = (*fnode)(nil)

	_ fs.FileReader   = (*fhandle)(nil)
	_ fs.FileWriter   = (*fhandle)(nil)
	_ fs.FileFlusher  = (*fhandle)(nil)
	_ fs.FileFsyncer  = (*fhandle)(nil)
	_ fs.FileReleaser = (*fhandle)(nil)
)

func typeBits(t string) uint32 {
	switch t {
	case "dir":
		return syscall.S_IFDIR
	case "symlink":
		return syscall.S_IFLNK
	default:
		return syscall.S_IFREG
	}
}

func fillAttr(a Attr, out *fuse.Attr) {
	out.Ino = a.Ino
	out.Mode = typeBits(a.Type) | (a.Mode & 0o1777)
	out.Size = uint64(a.Size)
	out.Blocks = (out.Size + 511) / 512
	out.Blksize = 4096
	out.Nlink = 1
	if a.IsDir() {
		out.Nlink = 2
	}
	out.Uid, out.Gid = a.UID, a.GID
	t := a.Mtime
	out.SetTimes(&t, &t, &t)
}

func errno(err error) syscall.Errno {
	if err == nil {
		return 0
	}
	e := errnoOf(err)
	if e == syscall.EIO {
		logf("%v", err)
	}
	return e
}

func (f *fnode) inode(ctx context.Context, n *Node, out *fuse.EntryOut) *fs.Inode {
	a := f.s.v.tree.Attr(n)
	fillAttr(a, &out.Attr)
	out.SetEntryTimeout(f.s.timeout)
	out.SetAttrTimeout(f.s.timeout)
	c := &fnode{s: f.s, n: n}
	in := f.NewInode(ctx, c, fs.StableAttr{Mode: typeBits(a.Type), Ino: n.Ino})
	if got, ok := in.Operations().(*fnode); ok {
		f.s.mu.Lock()
		f.s.reg[n.Ino] = got
		f.s.mu.Unlock()
	}
	return in
}

func (f *fnode) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	c := f.s.v.tree.Child(f.n, name)
	if c == nil {
		out.SetEntryTimeout(f.s.timeout)
		return nil, syscall.ENOENT
	}
	return f.inode(ctx, c, out), 0
}

func (f *fnode) Readdir(ctx context.Context) (fs.DirStream, syscall.Errno) {
	kids := f.s.v.tree.Children(f.n)
	out := make([]fuse.DirEntry, 0, len(kids))
	for _, c := range kids {
		out = append(out, fuse.DirEntry{Name: c.Name, Mode: typeBits(c.Type), Ino: c.Ino})
	}
	return fs.NewListDirStream(out), 0
}

func (f *fnode) Getattr(ctx context.Context, fh fs.FileHandle, out *fuse.AttrOut) syscall.Errno {
	fillAttr(f.s.v.tree.Attr(f.n), &out.Attr)
	out.SetTimeout(f.s.timeout)
	return 0
}

func (f *fnode) Setattr(ctx context.Context, fh fs.FileHandle, in *fuse.SetAttrIn, out *fuse.AttrOut) syscall.Errno {
	var mode *uint32
	var size *int64
	var mtime *time.Time
	if m, ok := in.GetMode(); ok {
		mode = &m
	}
	if s, ok := in.GetSize(); ok {
		v := int64(s)
		size = &v
	}
	if t, ok := in.GetMTime(); ok {
		mtime = &t
	}
	// Owners are shown as the mounting user's; a chown changes nothing.
	if mode != nil || size != nil || mtime != nil {
		if e := errno(f.s.v.SetAttr(f.n, mode, size, mtime)); e != 0 {
			return e
		}
	}
	fillAttr(f.s.v.tree.Attr(f.n), &out.Attr)
	out.SetTimeout(f.s.timeout)
	return 0
}

type fhandle struct{ h *Handle }

func (f *fnode) Open(ctx context.Context, flags uint32) (fs.FileHandle, uint32, syscall.Errno) {
	write := flags&syscall.O_ACCMODE != syscall.O_RDONLY
	h, err := f.s.v.Open(f.n, write, write && flags&syscall.O_TRUNC != 0)
	if err != nil {
		return nil, 0, errno(err)
	}
	// close-to-open: the kernel keeps its pages only while the version is
	// the one they were read at.
	var fl uint32
	ver := f.s.v.tree.Attr(f.n).Version
	f.mu.Lock()
	if !write && (!f.s.v.live || (ver != "" && ver == f.opened)) {
		fl = fuse.FOPEN_KEEP_CACHE
	}
	f.opened = ver
	f.mu.Unlock()
	return &fhandle{h}, fl, 0
}

func (f *fnode) Create(ctx context.Context, name string, flags uint32, mode uint32, out *fuse.EntryOut) (*fs.Inode, fs.FileHandle, uint32, syscall.Errno) {
	n, h, err := f.s.v.Create(f.n, name, mode, flags&syscall.O_EXCL != 0)
	if err != nil {
		return nil, nil, 0, errno(err)
	}
	return f.inode(ctx, n, out), &fhandle{h}, 0, 0
}

func (f *fnode) Read(ctx context.Context, fh fs.FileHandle, dest []byte, off int64) (fuse.ReadResult, syscall.Errno) {
	k, err := f.s.v.ReadAt(f.n, dest, off)
	if err != nil {
		return nil, errno(err)
	}
	return fuse.ReadResultData(dest[:k]), 0
}

func (h *fhandle) Read(ctx context.Context, dest []byte, off int64) (fuse.ReadResult, syscall.Errno) {
	k, err := h.h.ReadAt(dest, off)
	if err != nil {
		return nil, errno(err)
	}
	return fuse.ReadResultData(dest[:k]), 0
}

func (h *fhandle) Write(ctx context.Context, data []byte, off int64) (uint32, syscall.Errno) {
	k, err := h.h.WriteAt(data, off)
	return uint32(k), errno(err)
}

func (h *fhandle) Flush(ctx context.Context) syscall.Errno { return errno(h.h.Flush()) }

func (h *fhandle) Fsync(ctx context.Context, flags uint32) syscall.Errno { return errno(h.h.Flush()) }

func (h *fhandle) Release(ctx context.Context) syscall.Errno { return errno(h.h.Release()) }

func (f *fnode) Mkdir(ctx context.Context, name string, mode uint32, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	n, err := f.s.v.Mkdir(f.n, name, mode)
	if err != nil {
		return nil, errno(err)
	}
	return f.inode(ctx, n, out), 0
}

func (f *fnode) Symlink(ctx context.Context, target, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	n, err := f.s.v.Symlink(f.n, name, target)
	if err != nil {
		return nil, errno(err)
	}
	return f.inode(ctx, n, out), 0
}

func (f *fnode) Unlink(ctx context.Context, name string) syscall.Errno {
	return errno(f.s.v.Unlink(f.n, name))
}

func (f *fnode) Rmdir(ctx context.Context, name string) syscall.Errno {
	return errno(f.s.v.Rmdir(f.n, name))
}

func (f *fnode) Rename(ctx context.Context, name string, newParent fs.InodeEmbedder, newName string, flags uint32) syscall.Errno {
	const renameNoReplace, renameExchange = 1, 2
	if flags&renameExchange != 0 {
		return syscall.ENOTSUP
	}
	np, ok := newParent.(*fnode)
	if !ok {
		return syscall.EXDEV
	}
	return errno(f.s.v.Rename(f.n, name, np.n, newName, flags&renameNoReplace != 0))
}

func (f *fnode) Readlink(ctx context.Context) ([]byte, syscall.Errno) {
	t, err := f.s.v.Readlink(f.n)
	if err != nil {
		return nil, errno(err)
	}
	return []byte(t), 0
}

func (f *fnode) Statfs(ctx context.Context, out *fuse.StatfsOut) syscall.Errno {
	// The volume's size is the API's to enforce (ENOSPC on upload); show
	// plenty of room so tools do not refuse before trying.
	const blocks = 1 << 40 / 4096
	files, _ := f.s.v.tree.Stats()
	out.Bsize, out.Frsize = 4096, 4096
	out.Blocks, out.Bfree, out.Bavail = blocks, blocks, blocks
	out.Files, out.Ffree = uint64(files)+1<<20, 1<<20
	out.NameLen = 255
	return 0
}

// invalidate tells the kernel what another machine changed.
func (s *fsys) invalidate(changes []Change) {
	for _, c := range changes {
		s.mu.Lock()
		fn := s.reg[c.Node.Ino]
		parent := (*fnode)(nil)
		if c.Parent != nil {
			parent = s.reg[c.Parent.Ino]
		}
		if c.Removed {
			delete(s.reg, c.Node.Ino)
		}
		s.mu.Unlock()
		if c.Content && fn != nil {
			_ = fn.NotifyContent(0, 0)
		}
		if c.Removed && parent != nil {
			_ = parent.NotifyEntry(c.Name)
		}
	}
}

// mountFUSE mounts v at dir and blocks until it is unmounted.
func mountFUSE(v *Volume, dir string, debug bool, label string, started func()) error {
	s := &fsys{v: v, timeout: time.Second, reg: map[uint64]*fnode{}}
	if !v.live {
		s.timeout = 24 * 365 * time.Hour
	}
	opts := []string{"nosuid", "nodev", "default_permissions"}
	if !v.writable {
		opts = append(opts, "ro")
	}
	root := &fnode{s: s, n: v.tree.Root}
	s.reg[v.tree.Root.Ino] = root
	srv, err := fs.Mount(dir, root, &fs.Options{
		EntryTimeout: &s.timeout, AttrTimeout: &s.timeout, NegativeTimeout: &s.timeout,
		MountOptions: fuse.MountOptions{
			FsName: "ptfs:" + v.api.volume, Name: "ptfs",
			Options: opts, MaxReadAhead: 1 << 20, MaxWrite: 1 << 20, Debug: debug,
		},
	})
	if err != nil {
		return err
	}
	v.onChange = s.invalidate
	logf("mounted %s on %s (FUSE, %s)", label, dir, modeWord(v))
	started()
	onSignal(func() { _ = srv.Unmount() })
	srv.Wait()
	return nil
}
