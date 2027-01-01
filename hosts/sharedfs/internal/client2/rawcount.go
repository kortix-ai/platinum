package client2

// rawcount: counts every FUSE request the kernel sends (one entry per kernel
// <-> daemon round trip, including the ones go-fuse's node bridge answers on
// its own: FORGET, OPENDIR, RELEASEDIR, ACCESS, STATX, ...). Names are
// "k:<opcode>"; the time is the daemon-side handler time (receipt to return,
// excluding the read()/write() on /dev/fuse). Served at /fuseops with the
// per-handler and inner ("c:...") timers.

import (
	"github.com/hanwen/go-fuse/v2/fuse"
)

type countingFS struct {
	fuse.RawFileSystem
}

func (f *countingFS) Lookup(c <-chan struct{}, h *fuse.InHeader, name string, out *fuse.EntryOut) fuse.Status {
	defer track("k:lookup").done()
	return f.RawFileSystem.Lookup(c, h, name, out)
}
func (f *countingFS) Forget(nodeid, nlookup uint64) {
	defer track("k:forget").done()
	f.RawFileSystem.Forget(nodeid, nlookup)
}
func (f *countingFS) GetAttr(c <-chan struct{}, in *fuse.GetAttrIn, out *fuse.AttrOut) fuse.Status {
	defer track("k:getattr").done()
	return f.RawFileSystem.GetAttr(c, in, out)
}
func (f *countingFS) SetAttr(c <-chan struct{}, in *fuse.SetAttrIn, out *fuse.AttrOut) fuse.Status {
	defer track("k:setattr").done()
	return f.RawFileSystem.SetAttr(c, in, out)
}
func (f *countingFS) Mknod(c <-chan struct{}, in *fuse.MknodIn, name string, out *fuse.EntryOut) fuse.Status {
	defer track("k:mknod").done()
	return f.RawFileSystem.Mknod(c, in, name, out)
}
func (f *countingFS) Mkdir(c <-chan struct{}, in *fuse.MkdirIn, name string, out *fuse.EntryOut) fuse.Status {
	defer track("k:mkdir").done()
	return f.RawFileSystem.Mkdir(c, in, name, out)
}
func (f *countingFS) Unlink(c <-chan struct{}, h *fuse.InHeader, name string) fuse.Status {
	defer track("k:unlink").done()
	return f.RawFileSystem.Unlink(c, h, name)
}
func (f *countingFS) Rmdir(c <-chan struct{}, h *fuse.InHeader, name string) fuse.Status {
	defer track("k:rmdir").done()
	return f.RawFileSystem.Rmdir(c, h, name)
}
func (f *countingFS) Rename(c <-chan struct{}, in *fuse.RenameIn, o, n string) fuse.Status {
	defer track("k:rename").done()
	return f.RawFileSystem.Rename(c, in, o, n)
}
func (f *countingFS) Link(c <-chan struct{}, in *fuse.LinkIn, name string, out *fuse.EntryOut) fuse.Status {
	defer track("k:link").done()
	return f.RawFileSystem.Link(c, in, name, out)
}
func (f *countingFS) Symlink(c <-chan struct{}, h *fuse.InHeader, to, name string, out *fuse.EntryOut) fuse.Status {
	defer track("k:symlink").done()
	return f.RawFileSystem.Symlink(c, h, to, name, out)
}
func (f *countingFS) Readlink(c <-chan struct{}, h *fuse.InHeader) ([]byte, fuse.Status) {
	defer track("k:readlink").done()
	return f.RawFileSystem.Readlink(c, h)
}
func (f *countingFS) Access(c <-chan struct{}, in *fuse.AccessIn) fuse.Status {
	defer track("k:access").done()
	return f.RawFileSystem.Access(c, in)
}
func (f *countingFS) GetXAttr(c <-chan struct{}, h *fuse.InHeader, attr string, dest []byte) (uint32, fuse.Status) {
	defer track("k:getxattr").done()
	if attr == "security.capability" { // the one the kernel asks for on writes
		defer track("x:security.capability").done()
	} else {
		defer track("x:" + attr).done()
	}
	return f.RawFileSystem.GetXAttr(c, h, attr, dest)
}
func (f *countingFS) ListXAttr(c <-chan struct{}, h *fuse.InHeader, dest []byte) (uint32, fuse.Status) {
	defer track("k:listxattr").done()
	return f.RawFileSystem.ListXAttr(c, h, dest)
}
func (f *countingFS) SetXAttr(c <-chan struct{}, in *fuse.SetXAttrIn, attr string, data []byte) fuse.Status {
	defer track("k:setxattr").done()
	return f.RawFileSystem.SetXAttr(c, in, attr, data)
}
func (f *countingFS) RemoveXAttr(c <-chan struct{}, h *fuse.InHeader, attr string) fuse.Status {
	defer track("k:removexattr").done()
	return f.RawFileSystem.RemoveXAttr(c, h, attr)
}
func (f *countingFS) Create(c <-chan struct{}, in *fuse.CreateIn, name string, out *fuse.CreateOut) fuse.Status {
	defer track("k:create").done()
	return f.RawFileSystem.Create(c, in, name, out)
}
func (f *countingFS) Open(c <-chan struct{}, in *fuse.OpenIn, out *fuse.OpenOut) fuse.Status {
	defer track("k:open").done()
	return f.RawFileSystem.Open(c, in, out)
}
func (f *countingFS) Read(c <-chan struct{}, in *fuse.ReadIn, buf []byte) (fuse.ReadResult, fuse.Status) {
	defer track("k:read").done()
	return f.RawFileSystem.Read(c, in, buf)
}
func (f *countingFS) Lseek(c <-chan struct{}, in *fuse.LseekIn, out *fuse.LseekOut) fuse.Status {
	defer track("k:lseek").done()
	return f.RawFileSystem.Lseek(c, in, out)
}
func (f *countingFS) GetLk(c <-chan struct{}, in *fuse.LkIn, out *fuse.LkOut) fuse.Status {
	defer track("k:getlk").done()
	return f.RawFileSystem.GetLk(c, in, out)
}
func (f *countingFS) SetLk(c <-chan struct{}, in *fuse.LkIn) fuse.Status {
	defer track("k:setlk").done()
	return f.RawFileSystem.SetLk(c, in)
}
func (f *countingFS) SetLkw(c <-chan struct{}, in *fuse.LkIn) fuse.Status {
	defer track("k:setlkw").done()
	return f.RawFileSystem.SetLkw(c, in)
}
func (f *countingFS) Release(c <-chan struct{}, in *fuse.ReleaseIn) {
	defer track("k:release").done()
	f.RawFileSystem.Release(c, in)
}
func (f *countingFS) Write(c <-chan struct{}, in *fuse.WriteIn, data []byte) (uint32, fuse.Status) {
	defer track("k:write").done()
	return f.RawFileSystem.Write(c, in, data)
}
func (f *countingFS) Writev(c <-chan struct{}, in *fuse.WriteIn, data [][]byte) (uint32, fuse.Status) {
	defer track("k:write").done()
	return f.RawFileSystem.Writev(c, in, data)
}
func (f *countingFS) CopyFileRange(c <-chan struct{}, in *fuse.CopyFileRangeIn) (uint32, fuse.Status) {
	defer track("k:copy_file_range").done()
	return f.RawFileSystem.CopyFileRange(c, in)
}
func (f *countingFS) Ioctl(c <-chan struct{}, in *fuse.IoctlIn, inbuf []byte, out *fuse.IoctlOut, outbuf []byte) fuse.Status {
	defer track("k:ioctl").done()
	return f.RawFileSystem.Ioctl(c, in, inbuf, out, outbuf)
}
func (f *countingFS) Flush(c <-chan struct{}, in *fuse.FlushIn) fuse.Status {
	defer track("k:flush").done()
	return f.RawFileSystem.Flush(c, in)
}
func (f *countingFS) Fsync(c <-chan struct{}, in *fuse.FsyncIn) fuse.Status {
	defer track("k:fsync").done()
	return f.RawFileSystem.Fsync(c, in)
}
func (f *countingFS) Fallocate(c <-chan struct{}, in *fuse.FallocateIn) fuse.Status {
	defer track("k:fallocate").done()
	return f.RawFileSystem.Fallocate(c, in)
}
func (f *countingFS) OpenDir(c <-chan struct{}, in *fuse.OpenIn, out *fuse.OpenOut) fuse.Status {
	defer track("k:opendir").done()
	return f.RawFileSystem.OpenDir(c, in, out)
}
func (f *countingFS) ReadDir(c <-chan struct{}, in *fuse.ReadIn, out *fuse.DirEntryList) fuse.Status {
	defer track("k:readdir").done()
	return f.RawFileSystem.ReadDir(c, in, out)
}
func (f *countingFS) ReadDirPlus(c <-chan struct{}, in *fuse.ReadIn, out *fuse.DirEntryList) fuse.Status {
	defer track("k:readdirplus").done()
	return f.RawFileSystem.ReadDirPlus(c, in, out)
}
func (f *countingFS) ReleaseDir(in *fuse.ReleaseIn) {
	defer track("k:releasedir").done()
	f.RawFileSystem.ReleaseDir(in)
}
func (f *countingFS) FsyncDir(c <-chan struct{}, in *fuse.FsyncIn) fuse.Status {
	defer track("k:fsyncdir").done()
	return f.RawFileSystem.FsyncDir(c, in)
}
func (f *countingFS) StatFs(c <-chan struct{}, h *fuse.InHeader, out *fuse.StatfsOut) fuse.Status {
	defer track("k:statfs").done()
	return f.RawFileSystem.StatFs(c, h, out)
}
func (f *countingFS) Statx(c <-chan struct{}, in *fuse.StatxIn, out *fuse.StatxOut) fuse.Status {
	defer track("k:statx").done()
	return f.RawFileSystem.Statx(c, in, out)
}
