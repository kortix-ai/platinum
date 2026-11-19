package main

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"net"
	"os"
	"path"
	"time"

	"github.com/go-git/go-billy/v5"
	nfs "github.com/willscott/go-nfs"
	nfsfile "github.com/willscott/go-nfs/file"
	nfshelper "github.com/willscott/go-nfs/helpers"
)

// The macOS front end (and a Linux fallback without /dev/fuse): an NFSv3
// server on 127.0.0.1 that the OS's own NFS client mounts. No kernel
// extension and no root are needed (docs/internal/shared-volumes.md §4.5).
// Only loopback connections are served.

var errRO = errors.New("read-only file system")

// billyFS is a read-only billy.Filesystem over a Volume.
type billyFS struct{ v *Volume }

func (b billyFS) node(p string) (*Node, error) {
	n := b.v.tree.Lookup(p)
	if n == nil {
		return nil, &os.PathError{Op: "stat", Path: p, Err: os.ErrNotExist}
	}
	return n, nil
}

func (b billyFS) Create(string) (billy.File, error) { return nil, errRO }
func (b billyFS) Open(p string) (billy.File, error) { return b.OpenFile(p, os.O_RDONLY, 0) }
func (b billyFS) OpenFile(p string, flag int, _ os.FileMode) (billy.File, error) {
	if flag&(os.O_WRONLY|os.O_RDWR|os.O_CREATE|os.O_TRUNC|os.O_APPEND) != 0 {
		return nil, errRO
	}
	n, err := b.node(p)
	if err != nil {
		return nil, err
	}
	return &billyFile{v: b.v, n: n}, nil
}
func (b billyFS) Stat(p string) (os.FileInfo, error) {
	n, err := b.node(p)
	if err != nil {
		return nil, err
	}
	return info{n}, nil
}
func (b billyFS) Lstat(p string) (os.FileInfo, error)         { return b.Stat(p) }
func (b billyFS) Rename(string, string) error                 { return errRO }
func (b billyFS) Remove(string) error                         { return errRO }
func (b billyFS) Join(elem ...string) string                  { return path.Join(elem...) }
func (b billyFS) TempFile(string, string) (billy.File, error) { return nil, errRO }
func (b billyFS) MkdirAll(string, os.FileMode) error          { return errRO }
func (b billyFS) Symlink(string, string) error                { return errRO }
func (b billyFS) Chroot(string) (billy.Filesystem, error)     { return nil, errRO }
func (b billyFS) Root() string                                { return "/" }
func (b billyFS) Capabilities() billy.Capability {
	return billy.ReadCapability | billy.SeekCapability
}
func (b billyFS) ReadDir(p string) ([]os.FileInfo, error) {
	n, err := b.node(p)
	if err != nil {
		return nil, err
	}
	if !n.IsDir() {
		return nil, &os.PathError{Op: "readdir", Path: p, Err: errors.New("not a directory")}
	}
	out := make([]os.FileInfo, len(n.Children))
	for i, c := range n.Children {
		out[i] = info{c}
	}
	return out, nil
}
func (b billyFS) Readlink(p string) (string, error) {
	n, err := b.node(p)
	if err != nil {
		return "", err
	}
	return b.v.Readlink(n)
}

// info is an os.FileInfo whose Sys() carries the owner and inode for go-nfs.
type info struct{ n *Node }

func (i info) Name() string       { return i.n.Name }
func (i info) Size() int64        { return i.n.Size }
func (i info) ModTime() time.Time { return i.n.Mtime }
func (i info) IsDir() bool        { return i.n.IsDir() }
func (i info) Mode() fs.FileMode {
	m := fs.FileMode(i.n.Mode & 0o777)
	switch i.n.Type {
	case "dir":
		m |= fs.ModeDir
	case "symlink":
		m |= fs.ModeSymlink
	}
	return m
}
func (i info) Sys() any {
	nl := uint32(1)
	if i.n.IsDir() {
		nl = 2
	}
	return &nfsfile.FileInfo{Nlink: nl, UID: i.n.UID, GID: i.n.GID, Fileid: i.n.Ino}
}

type billyFile struct {
	v   *Volume
	n   *Node
	pos int64
}

func (f *billyFile) Name() string              { return f.n.Path }
func (f *billyFile) Write([]byte) (int, error) { return 0, errRO }
func (f *billyFile) Truncate(int64) error      { return errRO }
func (f *billyFile) Lock() error               { return nil }
func (f *billyFile) Unlock() error             { return nil }
func (f *billyFile) Close() error              { return nil }
func (f *billyFile) ReadAt(p []byte, off int64) (int, error) {
	k, err := f.v.ReadAt(f.n, p, off)
	if err == nil && k < len(p) {
		err = io.EOF
	}
	return k, err
}
func (f *billyFile) Read(p []byte) (int, error) {
	k, err := f.ReadAt(p, f.pos)
	f.pos += int64(k)
	return k, err
}
func (f *billyFile) Seek(off int64, whence int) (int64, error) {
	switch whence {
	case io.SeekStart:
		f.pos = off
	case io.SeekCurrent:
		f.pos += off
	case io.SeekEnd:
		f.pos = f.n.Size + off
	}
	return f.pos, nil
}

// loopbackOnly refuses mount requests from anything but this machine.
type loopbackOnly struct{ nfs.Handler }

func (h loopbackOnly) Mount(ctx context.Context, c net.Conn, r nfs.MountRequest) (nfs.MountStatus, billy.Filesystem, []nfs.AuthFlavor) {
	if a, ok := c.RemoteAddr().(*net.TCPAddr); !ok || !a.IP.IsLoopback() {
		return nfs.MountStatusErrAcces, nil, nil
	}
	return h.Handler.Mount(ctx, c, r)
}

// serveNFS listens on a free loopback port and serves v until ctx ends.
func serveNFS(ctx context.Context, v *Volume) (*net.TCPAddr, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	h := nfshelper.NewCachingHandler(loopbackOnly{nfshelper.NewNullAuthHandler(billyFS{v})}, 1<<20)
	go func() { <-ctx.Done(); ln.Close() }()
	go func() { _ = nfs.Serve(ln, h) }()
	return ln.Addr().(*net.TCPAddr), nil
}
