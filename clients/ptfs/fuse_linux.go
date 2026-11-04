//go:build linux

package main

import (
	"context"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
)

// The Linux front end: a read-only FUSE filesystem over a Volume. The commit
// is immutable, so the kernel may cache entries, attributes and pages for as
// long as it likes.

type fnode struct {
	fs.Inode
	v *Volume
	n *Node
}

var (
	_ fs.NodeLookuper   = (*fnode)(nil)
	_ fs.NodeReaddirer  = (*fnode)(nil)
	_ fs.NodeGetattrer  = (*fnode)(nil)
	_ fs.NodeOpener     = (*fnode)(nil)
	_ fs.NodeReader     = (*fnode)(nil)
	_ fs.NodeReadlinker = (*fnode)(nil)
)

func typeBits(n *Node) uint32 {
	switch n.Type {
	case "dir":
		return syscall.S_IFDIR
	case "symlink":
		return syscall.S_IFLNK
	default:
		return syscall.S_IFREG
	}
}

func fillAttr(n *Node, a *fuse.Attr) {
	a.Ino = n.Ino
	a.Mode = typeBits(n) | n.Mode
	a.Size = uint64(n.Size)
	a.Blocks = (a.Size + 511) / 512
	a.Blksize = 4096
	a.Nlink = 1
	if n.IsDir() {
		a.Nlink = 2
	}
	a.Uid, a.Gid = n.UID, n.GID
	t := n.Mtime
	a.SetTimes(&t, &t, &t)
}

func (f *fnode) child(c *Node) *fs.Inode {
	return f.NewInode(context.Background(), &fnode{v: f.v, n: c}, fs.StableAttr{Mode: typeBits(c), Ino: c.Ino})
}

func (f *fnode) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	c := f.n.Child(name)
	if c == nil {
		return nil, syscall.ENOENT
	}
	fillAttr(c, &out.Attr)
	return f.child(c), 0
}

func (f *fnode) Readdir(ctx context.Context) (fs.DirStream, syscall.Errno) {
	out := make([]fuse.DirEntry, 0, len(f.n.Children))
	for _, c := range f.n.Children {
		out = append(out, fuse.DirEntry{Name: c.Name, Mode: typeBits(c), Ino: c.Ino})
	}
	return fs.NewListDirStream(out), 0
}

func (f *fnode) Getattr(ctx context.Context, fh fs.FileHandle, out *fuse.AttrOut) syscall.Errno {
	fillAttr(f.n, &out.Attr)
	return 0
}

func (f *fnode) Open(ctx context.Context, flags uint32) (fs.FileHandle, uint32, syscall.Errno) {
	if flags&(syscall.O_WRONLY|syscall.O_RDWR|syscall.O_TRUNC|syscall.O_APPEND) != 0 {
		return nil, 0, syscall.EROFS
	}
	return nil, fuse.FOPEN_KEEP_CACHE, 0
}

func (f *fnode) Read(ctx context.Context, fh fs.FileHandle, dest []byte, off int64) (fuse.ReadResult, syscall.Errno) {
	k, err := f.v.ReadAt(f.n, dest, off)
	if err != nil {
		logf("read %s at %d: %v", f.n.Path, off, err)
		return nil, syscall.EIO
	}
	return fuse.ReadResultData(dest[:k]), 0
}

func (f *fnode) Readlink(ctx context.Context) ([]byte, syscall.Errno) {
	t, err := f.v.Readlink(f.n)
	if err != nil {
		logf("readlink %s: %v", f.n.Path, err)
		return nil, syscall.EIO
	}
	return []byte(t), 0
}

// mountFUSE mounts v at dir and blocks until it is unmounted.
func mountFUSE(v *Volume, dir string, debug bool) error {
	forever := time.Hour * 24 * 365
	root := &fnode{v: v, n: v.tree.Root}
	srv, err := fs.Mount(dir, root, &fs.Options{
		EntryTimeout: &forever, AttrTimeout: &forever, NegativeTimeout: &forever,
		MountOptions: fuse.MountOptions{
			FsName: "ptfs:" + v.api.volume + "@" + v.tree.Commit, Name: "ptfs",
			Options: []string{"ro", "default_permissions"}, MaxReadAhead: 1 << 20, Debug: debug,
		},
	})
	if err != nil {
		return err
	}
	logf("mounted %s at commit %s on %s (FUSE, read-only)", v.api.volume, v.tree.Commit, dir)
	onSignal(func() { _ = srv.Unmount() })
	srv.Wait()
	return nil
}
