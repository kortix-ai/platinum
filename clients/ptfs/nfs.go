package main

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"io"
	"io/fs"
	"math"
	"net"
	"os"
	"path"
	"strings"
	"syscall"
	"time"

	"github.com/go-git/go-billy/v5"
	nfs "github.com/willscott/go-nfs"
	nfsfile "github.com/willscott/go-nfs/file"
	nfshelper "github.com/willscott/go-nfs/helpers"
)

// The macOS front end (and a Linux fallback without /dev/fuse): an NFSv3
// server on 127.0.0.1 that the OS's own NFS client mounts. No kernel
// extension is needed (docs/internal/shared-volumes.md §4.5). Only loopback
// connections are served. Every operation is the Volume's; this file only
// translates paths to nodes.
//
// NFSv3 has no close: a WRITE is one call, so a file's changes are
// uploaded once it has had no write for the idle period (Volume.Flusher),
// and on unmount.

// billyFS is a billy.Filesystem (and billy.Change) over a Volume.
type billyFS struct{ v *Volume }

func (b billyFS) node(op, p string) (*Node, error) {
	n := b.v.tree.Lookup(p)
	if n == nil {
		return nil, &os.PathError{Op: op, Path: p, Err: os.ErrNotExist}
	}
	return n, nil
}

// parent resolves p's folder and base name.
func (b billyFS) parent(op, p string) (*Node, string, error) {
	p = cleanPath(p)
	dir, err := b.node(op, path.Dir(p))
	if err != nil {
		return nil, "", err
	}
	if !b.v.tree.Attr(dir).IsDir() {
		return nil, "", &os.PathError{Op: op, Path: p, Err: syscall.ENOTDIR}
	}
	return dir, path.Base(p), nil
}

func (b billyFS) Create(p string) (billy.File, error) {
	return b.OpenFile(p, os.O_RDWR|os.O_CREATE|os.O_TRUNC, 0o644)
}

func (b billyFS) Open(p string) (billy.File, error) { return b.OpenFile(p, os.O_RDONLY, 0) }

func (b billyFS) OpenFile(p string, flag int, perm os.FileMode) (billy.File, error) {
	write := flag&(os.O_WRONLY|os.O_RDWR) != 0
	n := b.v.tree.Lookup(p)
	if n == nil {
		if flag&os.O_CREATE == 0 {
			return nil, &os.PathError{Op: "open", Path: p, Err: os.ErrNotExist}
		}
		dir, name, err := b.parent("create", p)
		if err != nil {
			return nil, err
		}
		n, h, err := b.v.Create(dir, name, uint32(perm.Perm()), flag&os.O_EXCL != 0)
		if err != nil {
			return nil, pathErr("create", p, err)
		}
		return &billyFile{v: b.v, n: n, h: h}, nil
	}
	if flag&os.O_CREATE != 0 && flag&os.O_EXCL != 0 {
		return nil, &os.PathError{Op: "create", Path: p, Err: os.ErrExist}
	}
	h, err := b.v.Open(n, write, write && flag&os.O_TRUNC != 0)
	if err != nil {
		return nil, pathErr("open", p, err)
	}
	return &billyFile{v: b.v, n: n, h: h}, nil
}

func (b billyFS) Stat(p string) (os.FileInfo, error) {
	n, err := b.node("stat", p)
	if err != nil {
		return nil, err
	}
	return info{b.v.tree.Attr(n)}, nil
}

func (b billyFS) Lstat(p string) (os.FileInfo, error) { return b.Stat(p) }

func (b billyFS) Rename(from, to string) error {
	od, on, err := b.parent("rename", from)
	if err != nil {
		return err
	}
	nd, nn, err := b.parent("rename", to)
	if err != nil {
		return err
	}
	return pathErr("rename", from, b.v.Rename(od, on, nd, nn, false))
}

func (b billyFS) Remove(p string) error {
	n, err := b.node("remove", p)
	if err != nil {
		return err
	}
	dir, name, err := b.parent("remove", p)
	if err != nil {
		return err
	}
	if b.v.tree.Attr(n).IsDir() {
		return pathErr("rmdir", p, b.v.Rmdir(dir, name))
	}
	return pathErr("remove", p, b.v.Unlink(dir, name))
}

func (b billyFS) Join(elem ...string) string { return path.Join(elem...) }

func (b billyFS) TempFile(string, string) (billy.File, error) {
	return nil, &os.PathError{Op: "tempfile", Err: os.ErrInvalid}
}

// MkdirAll makes p and any missing parents.
func (b billyFS) MkdirAll(p string, perm os.FileMode) error {
	p = cleanPath(p)
	if n := b.v.tree.Lookup(p); n != nil {
		if b.v.tree.Attr(n).IsDir() {
			return nil
		}
		return &os.PathError{Op: "mkdir", Path: p, Err: os.ErrExist}
	}
	if path.Dir(p) != p {
		if err := b.MkdirAll(path.Dir(p), perm); err != nil {
			return err
		}
	}
	dir, name, err := b.parent("mkdir", p)
	if err != nil {
		return err
	}
	_, err = b.v.Mkdir(dir, name, uint32(perm.Perm()))
	return pathErr("mkdir", p, err)
}

func (b billyFS) Symlink(target, link string) error {
	dir, name, err := b.parent("symlink", link)
	if err != nil {
		return err
	}
	_, err = b.v.Symlink(dir, name, target)
	return pathErr("symlink", link, err)
}

func (b billyFS) Readlink(p string) (string, error) {
	n, err := b.node("readlink", p)
	if err != nil {
		return "", err
	}
	t, err := b.v.Readlink(n)
	return t, pathErr("readlink", p, err)
}

func (b billyFS) Chroot(string) (billy.Filesystem, error) {
	return nil, &os.PathError{Op: "chroot", Err: os.ErrInvalid}
}

func (b billyFS) Root() string { return "/" }

func (b billyFS) Capabilities() billy.Capability {
	c := billy.ReadCapability | billy.SeekCapability
	if b.v.writable {
		c |= billy.WriteCapability | billy.ReadAndWriteCapability | billy.TruncateCapability
	}
	return c
}

func (b billyFS) ReadDir(p string) ([]os.FileInfo, error) {
	n, err := b.node("readdir", p)
	if err != nil {
		return nil, err
	}
	if !b.v.tree.Attr(n).IsDir() {
		return nil, &os.PathError{Op: "readdir", Path: p, Err: syscall.ENOTDIR}
	}
	kids := b.v.tree.Children(n)
	out := make([]os.FileInfo, len(kids))
	for i, c := range kids {
		out[i] = info{c}
	}
	return out, nil
}

// billy.Change: chmod and mtimes go to the volume; owners are shown as the
// mounting user's, so a chown changes nothing.
func (b billyFS) Chmod(p string, mode os.FileMode) error {
	n, err := b.node("chmod", p)
	if err != nil {
		return err
	}
	m := uint32(mode.Perm())
	return pathErr("chmod", p, b.v.SetAttr(n, &m, nil, nil))
}

func (b billyFS) Lchown(string, int, int) error { return nil }
func (b billyFS) Chown(string, int, int) error  { return nil }

func (b billyFS) Chtimes(p string, _ time.Time, mtime time.Time) error {
	n, err := b.node("chtimes", p)
	if err != nil {
		return err
	}
	// "Set to the server's time" right after a create or write (what a
	// macOS client sends with a mkdir or a create): the node's mtime is
	// already now, and a call to say so again would double every create.
	if near := func(t time.Time) bool { d := time.Since(t); return d < 2*time.Second && d > -2*time.Second }; near(mtime) && near(b.v.tree.Attr(n).Mtime) {
		return nil
	}
	return pathErr("chtimes", p, b.v.SetAttr(n, nil, nil, &mtime))
}

// info is an os.FileInfo whose Sys() carries the owner and inode for go-nfs.
type info struct{ a Attr }

func (i info) Name() string {
	if i.a.Name == "" {
		return "/"
	}
	return i.a.Name
}
func (i info) Size() int64 { return i.a.Size }
func (i info) ModTime() time.Time {
	if i.a.nfsTick != 0 {
		return i.a.Mtime.Truncate(time.Millisecond).Add(i.a.nfsTick)
	}
	return i.a.Mtime
}
func (i info) IsDir() bool { return i.a.IsDir() }
func (i info) Mode() fs.FileMode {
	m := fs.FileMode(i.a.Mode & 0o777)
	switch i.a.Type {
	case "dir":
		m |= fs.ModeDir
	case "symlink":
		m |= fs.ModeSymlink
	}
	return m
}
func (i info) Sys() any {
	nl := uint32(1)
	if i.a.IsDir() {
		nl = 2
	}
	return &nfsfile.FileInfo{Nlink: nl, UID: i.a.UID, GID: i.a.GID, Fileid: i.a.Ino}
}

// billyFile is one NFS call's open of a file (go-nfs opens per READ/WRITE).
type billyFile struct {
	v   *Volume
	n   *Node
	h   *Handle
	pos int64
}

func (f *billyFile) Name() string { return f.v.tree.Attr(f.n).Path }
func (f *billyFile) Lock() error  { return nil }
func (f *billyFile) Unlock() error {
	return nil
}
func (f *billyFile) Close() error { return f.h.Release() }

func (f *billyFile) ReadAt(p []byte, off int64) (int, error) {
	k, err := f.h.ReadAt(p, off)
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

func (f *billyFile) Write(p []byte) (int, error) {
	k, err := f.h.WriteAt(p, f.pos)
	f.pos += int64(k)
	return k, pathErr("write", f.Name(), err)
}

func (f *billyFile) Truncate(size int64) error {
	return pathErr("truncate", f.Name(), f.h.Truncate(size))
}

func (f *billyFile) Seek(off int64, whence int) (int64, error) {
	switch whence {
	case io.SeekStart:
		f.pos = off
	case io.SeekCurrent:
		f.pos += off
	case io.SeekEnd:
		f.pos = f.v.tree.Attr(f.n).Size + off
	}
	return f.pos, nil
}

// handler: loopback-only mounts, and a file system with room to write.
type handler struct{ nfs.Handler }

func (h handler) Mount(ctx context.Context, c net.Conn, r nfs.MountRequest) (nfs.MountStatus, billy.Filesystem, []nfs.AuthFlavor) {
	if a, ok := c.RemoteAddr().(*net.TCPAddr); !ok || !a.IP.IsLoopback() {
		return nfs.MountStatusErrAcces, nil, nil
	}
	return h.Handler.Mount(ctx, c, r)
}

func (h handler) FSStat(ctx context.Context, f billy.Filesystem, s *nfs.FSStat) error {
	// The volume's size is the API's to enforce (ENOSPC on upload); show
	// plenty of room so tools do not refuse before trying.
	s.TotalSize, s.FreeSize, s.AvailableSize = 1<<40, 1<<40, 1<<40
	s.TotalFiles, s.FreeFiles, s.AvailableFiles = 1<<30, 1<<30, 1<<30
	return nil
}

// inodeHandles: an NFS file handle names a node by its inode number, not
// its path, so a handle stays good across a rename (of the file or of any
// folder above it) and goes stale only when the node is gone. The nonce
// makes handles from an earlier ptfs process stale.
type inodeHandles struct {
	nfs.Handler // the caching handler, for READDIR verifiers
	v           *Volume
	fs          billy.Filesystem
	nonce       uint64
}

func (h inodeHandles) ToHandle(_ billy.Filesystem, p []string) []byte {
	var ino uint64
	if n := h.v.tree.Lookup("/" + path.Join(p...)); n != nil {
		ino = n.Ino
	}
	b := make([]byte, 16)
	binary.BigEndian.PutUint64(b, ino)
	binary.BigEndian.PutUint64(b[8:], h.nonce)
	return b
}

func (h inodeHandles) FromHandle(b []byte) (billy.Filesystem, []string, error) {
	stale := &nfs.NFSStatusError{NFSStatus: nfs.NFSStatusStale}
	if len(b) != 16 || binary.BigEndian.Uint64(b[8:]) != h.nonce {
		return nil, nil, stale
	}
	n := h.v.tree.ByIno(binary.BigEndian.Uint64(b))
	if n == nil {
		return nil, nil, stale
	}
	p := strings.TrimPrefix(h.v.tree.Attr(n).Path, "/")
	if p == "" {
		return h.fs, []string{}, nil
	}
	return h.fs, strings.Split(p, "/"), nil
}

func (h inodeHandles) InvalidateHandle(billy.Filesystem, []byte) error { return nil }
func (h inodeHandles) HandleLimit() int                                { return math.MaxInt32 }

// serveNFS listens on a free loopback port and serves v until ctx ends.
func serveNFS(ctx context.Context, v *Volume) (*net.TCPAddr, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	nfs.Log.SetLevel(nfs.FatalLevel) // its per-call errors are the client's to see, not a log's
	bfs := billyFS{v}
	cache := nfshelper.NewCachingHandler(handler{nfshelper.NewNullAuthHandler(bfs)}, 1024)
	var nb [8]byte
	if _, err := rand.Read(nb[:]); err != nil {
		ln.Close()
		return nil, err
	}
	h := inodeHandles{Handler: cache, v: v, fs: bfs, nonce: binary.BigEndian.Uint64(nb[:])}
	go func() { <-ctx.Done(); ln.Close() }()
	go func() { _ = nfs.Serve(ln, h) }()
	return ln.Addr().(*net.TCPAddr), nil
}
