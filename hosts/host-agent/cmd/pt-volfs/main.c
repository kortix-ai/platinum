/*
 * pt-volfs: userspace ext4 for Platinum volume images.
 *
 * The host never mounts a guest-written ext4. Everything that must understand
 * the filesystem inside a volume image (building the file index of a commit,
 * applying gateway writes, merging side commits, deriving sub_path images,
 * replaying a crash-consistent journal) runs here, on libext2fs, as an
 * unprivileged process under a seccomp allowlist.
 *
 * The image is reachable only through fd 3, a socket to the host-agent that
 * speaks frames  u8 op (R=1, W=2, F=3) . u64 off . u32 len . [data for W].
 * R is answered with  i32 status . [len bytes], F with  i32 status. W is not
 * answered: a failed write surfaces on the next F. The host-agent serves
 * the frames from the layered image (overlay, base blocks, S3).
 *
 * Commands arrive on fd 0 as  u32 len . u8 op . payload  and are answered on
 * fd 1 as  u32 len . i32 errno . payload  (errno 0 on success, else a short
 * message follows). All integers are little-endian. See volimg/volfs.go for
 * the client.
 *
 * Subcommands:
 *   pt-volfs --version
 *   pt-volfs serve                 the command loop (sandboxed)
 *   pt-volfs mkfs --size N --out F make a canonical empty image (trusted input)
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>

#include <ext2fs/ext2_fs.h>
#include <ext2fs/ext2fs.h>

#define PT_VOLFS_VERSION "3"
#define IMG_FD 3
#define MAX_FRAME (64u << 20)
#define MAX_CMD (16u << 20)
#define MAX_XATTRS 65536

#if __BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__
#error "pt-volfs assumes a little-endian host"
#endif

/* ------------------------------------------------------------------ */
/* raw fd helpers                                                       */

static int read_full(int fd, void *buf, size_t n)
{
	uint8_t *p = buf;
	while (n > 0) {
		ssize_t r = read(fd, p, n);
		if (r < 0 && errno == EINTR)
			continue;
		if (r <= 0)
			return -1;
		p += r;
		n -= (size_t)r;
	}
	return 0;
}

static int write_full(int fd, const void *buf, size_t n)
{
	const uint8_t *p = buf;
	while (n > 0) {
		ssize_t r = write(fd, p, n);
		if (r < 0 && errno == EINTR)
			continue;
		if (r <= 0)
			return -1;
		p += r;
		n -= (size_t)r;
	}
	return 0;
}

static void die(const char *msg)
{
	(void)write_full(2, "pt-volfs: ", 10);
	(void)write_full(2, msg, strlen(msg));
	(void)write_full(2, "\n", 1);
	_exit(1);
}

/* ------------------------------------------------------------------ */
/* sandbox                                                              */

#if defined(__x86_64__)
#define PT_AUDIT_ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define PT_AUDIT_ARCH AUDIT_ARCH_AARCH64
#else
#error "unsupported architecture"
#endif

#define ALLOW(nr) \
	BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (nr), 0, 1), \
	BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)

/*
 * After this, the process can only move bytes over the fds it already holds,
 * manage its own memory, read the clock and exit. No open, no exec, no
 * sockets, no mounts. Anything else fails with EPERM.
 */
static void sandbox(void)
{
	/*
	 * The host-agent starts this as nobody (uid 65534) with no
	 * supplementary groups; a uid change from root drops every capability.
	 * Refuse to parse a guest-written image with any privilege left, and
	 * clear the ambient set so nothing is regained across an exec (which the
	 * filter below forbids anyway).
	 */
	if (getuid() == 0 || geteuid() == 0 || getgid() == 0 || getegid() == 0)
		die("refusing to serve as root");
	(void)prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0);
	struct sock_filter filter[] = {
		BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
		BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, PT_AUDIT_ARCH, 1, 0),
		BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
		BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
		ALLOW(__NR_read),
		ALLOW(__NR_write),
		ALLOW(__NR_mmap),
		ALLOW(__NR_munmap),
		ALLOW(__NR_mremap),
		ALLOW(__NR_madvise),
		ALLOW(__NR_brk),
		ALLOW(__NR_futex),
		ALLOW(__NR_exit),
		ALLOW(__NR_exit_group),
		ALLOW(__NR_rt_sigreturn),
		ALLOW(__NR_clock_gettime),
		ALLOW(__NR_gettimeofday),
		ALLOW(__NR_getrandom),
		BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)),
	};
	struct sock_fprog prog = {
		.len = (unsigned short)(sizeof(filter) / sizeof(filter[0])),
		.filter = filter,
	};
	if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0)
		die("no_new_privs");
	if (syscall(__NR_seccomp, SECCOMP_SET_MODE_FILTER, 0, &prog) != 0)
		die("seccomp");
}

/* ------------------------------------------------------------------ */
/* the image io_manager                                                 */

#define CACHE_SLOTS 8192

struct img_private {
	int blksize;
	uint64_t cache_tag[CACHE_SLOTS]; /* block number + 1; 0 = empty */
	uint8_t *cache;                  /* CACHE_SLOTS * blksize */
};

static struct struct_io_stats img_stats;

/*
 * A write frame (op 2) has no reply: the host applies it whenever its
 * reader gets to it. img_unacked says one went out since the last frame
 * the host answered (a read or a flush answers only once every frame before
 * it is in the image). serve() settles it before each command's reply,
 * because the host writes file data straight into the image after a reply:
 * a block this command freed (an extent leaf of a removed file) and the
 * create reused for data must not get the freed block's last write after
 * that data.
 */
static int img_unacked;

static errcode_t img_frame(uint8_t op, uint64_t off, uint32_t len, const void *data, void *out)
{
	uint8_t hdr[13];
	int32_t status;

	if (len > MAX_FRAME)
		return EXT2_ET_INVALID_ARGUMENT;
	hdr[0] = op;
	memcpy(hdr + 1, &off, 8);
	memcpy(hdr + 9, &len, 4);
	if (write_full(IMG_FD, hdr, sizeof(hdr)) < 0)
		return EXT2_ET_SHORT_WRITE;
	if (op == 2) {
		img_unacked = 1;
		if (len && write_full(IMG_FD, data, len) < 0)
			return EXT2_ET_SHORT_WRITE;
		img_stats.bytes_written += len;
		return 0;
	}
	if (read_full(IMG_FD, &status, 4) < 0)
		return EXT2_ET_SHORT_READ;
	img_unacked = 0;
	if (status != 0)
		return op == 1 ? EXT2_ET_SHORT_READ : EXT2_ET_SHORT_WRITE;
	if (op == 1) {
		if (len && read_full(IMG_FD, out, len) < 0)
			return EXT2_ET_SHORT_READ;
		img_stats.bytes_read += len;
	}
	return 0;
}

static struct struct_io_manager img_io_manager;

static void cache_clear(struct img_private *p)
{
	memset(p->cache_tag, 0, sizeof(p->cache_tag));
}

static errcode_t img_open(const char *name, int flags, io_channel *channel)
{
	io_channel io = NULL;
	struct img_private *p = NULL;
	errcode_t err;
	(void)flags;

	err = ext2fs_get_memzero(sizeof(struct struct_io_channel), &io);
	if (err)
		return err;
	err = ext2fs_get_memzero(sizeof(struct img_private), &p);
	if (err)
		goto fail;
	err = ext2fs_get_mem(strlen(name) + 1, &io->name);
	if (err)
		goto fail;
	strcpy(io->name, name);
	io->magic = EXT2_ET_MAGIC_IO_CHANNEL;
	io->manager = &img_io_manager;
	io->block_size = 1024;
	io->refcount = 1;
	io->private_data = p;
	p->blksize = 1024;
	*channel = io;
	return 0;
fail:
	ext2fs_free_mem(&p);
	ext2fs_free_mem(&io);
	return err;
}

static errcode_t img_close(io_channel io)
{
	struct img_private *p = io->private_data;
	if (--io->refcount > 0)
		return 0;
	if (p) {
		ext2fs_free_mem(&p->cache);
		ext2fs_free_mem(&p);
	}
	ext2fs_free_mem(&io->name);
	ext2fs_free_mem(&io);
	return 0;
}

static errcode_t img_set_blksize(io_channel io, int blksize)
{
	struct img_private *p = io->private_data;
	if (blksize <= 0 || blksize > 65536)
		return EXT2_ET_INVALID_ARGUMENT;
	if (p->blksize != blksize) {
		ext2fs_free_mem(&p->cache);
		cache_clear(p);
		p->blksize = blksize;
		io->block_size = blksize;
		if (blksize == 4096 &&
		    ext2fs_get_mem((size_t)CACHE_SLOTS * (size_t)blksize, &p->cache))
			p->cache = NULL;
	}
	return 0;
}

static uint8_t *cache_slot(struct img_private *p, uint64_t blk)
{
	return p->cache + (size_t)(blk % CACHE_SLOTS) * (size_t)p->blksize;
}

static ext2_filsys fs;

/*
 * Once the filesystem is open, every block the library asks for must lie
 * inside it. libext2fs trusts block numbers it reads from a guest-written
 * image (a directory's block map, a journal's extent tree), so a crafted one
 * must stop here, not become a frame far past the image. The host checks
 * every frame against the image size as well.
 */
static int blocks_inside(struct img_private *p, unsigned long long block, uint64_t size)
{
	uint64_t n, total;
	if (!fs || !fs->super || (uint64_t)p->blksize != fs->blocksize)
		return 1;
	n = (size + (uint64_t)p->blksize - 1) / (uint64_t)p->blksize;
	total = ext2fs_blocks_count(fs->super);
	return block < total && n <= total - block;
}

static errcode_t img_read_blk64(io_channel io, unsigned long long block, int count, void *data)
{
	struct img_private *p = io->private_data;
	uint64_t size = count < 0 ? (uint64_t)(-count) : (uint64_t)count * (uint64_t)p->blksize;
	uint64_t off = block * (uint64_t)p->blksize;
	errcode_t err;

	if (!blocks_inside(p, block, size))
		return EXT2_ET_BAD_BLOCK_NUM;
	if (p->cache && count == 1 && p->cache_tag[block % CACHE_SLOTS] == block + 1) {
		memcpy(data, cache_slot(p, block), p->blksize);
		return 0;
	}
	err = img_frame(1, off, (uint32_t)size, NULL, data);
	if (err)
		return err;
	if (p->cache && count > 0) {
		for (int i = 0; i < count; i++) {
			uint64_t b = block + (uint64_t)i;
			memcpy(cache_slot(p, b), (uint8_t *)data + (size_t)i * p->blksize, p->blksize);
			p->cache_tag[b % CACHE_SLOTS] = b + 1;
		}
	}
	return 0;
}

static errcode_t img_write_blk64(io_channel io, unsigned long long block, int count, const void *data)
{
	struct img_private *p = io->private_data;
	uint64_t size = count < 0 ? (uint64_t)(-count) : (uint64_t)count * (uint64_t)p->blksize;
	uint64_t off = block * (uint64_t)p->blksize;

	if (!blocks_inside(p, block, size))
		return EXT2_ET_BAD_BLOCK_NUM;
	if (p->cache) {
		uint64_t nblk = (size + p->blksize - 1) / p->blksize;
		for (uint64_t i = 0; i < nblk; i++) {
			uint64_t b = block + i;
			if (count > 0) {
				memcpy(cache_slot(p, b), (const uint8_t *)data + i * p->blksize, p->blksize);
				p->cache_tag[b % CACHE_SLOTS] = b + 1;
			} else if (p->cache_tag[b % CACHE_SLOTS] == b + 1) {
				p->cache_tag[b % CACHE_SLOTS] = 0;
			}
		}
	}
	return img_frame(2, off, (uint32_t)size, data, NULL);
}

static errcode_t img_read_blk(io_channel io, unsigned long block, int count, void *data)
{
	return img_read_blk64(io, block, count, data);
}

static errcode_t img_write_blk(io_channel io, unsigned long block, int count, const void *data)
{
	return img_write_blk64(io, block, count, data);
}

static errcode_t img_flush(io_channel io)
{
	(void)io;
	return img_frame(3, 0, 0, NULL, NULL);
}

static errcode_t img_write_byte(io_channel io, unsigned long offset, int count, const void *data)
{
	struct img_private *p = io->private_data;
	if (count < 0)
		return EXT2_ET_INVALID_ARGUMENT;
	if (p->cache) {
		for (uint64_t b = offset / p->blksize; b <= (offset + count) / p->blksize; b++)
			if (p->cache_tag[b % CACHE_SLOTS] == b + 1)
				p->cache_tag[b % CACHE_SLOTS] = 0;
	}
	return img_frame(2, offset, (uint32_t)count, data, NULL);
}

static errcode_t img_set_option(io_channel io, const char *option, const char *arg)
{
	(void)io;
	(void)option;
	(void)arg;
	return EXT2_ET_INVALID_ARGUMENT;
}

static errcode_t img_get_stats(io_channel io, io_stats *stats)
{
	(void)io;
	img_stats.num_fields = 2;
	*stats = &img_stats;
	return 0;
}

static errcode_t img_discard(io_channel io, unsigned long long block, unsigned long long count)
{
	(void)io;
	(void)block;
	(void)count;
	return EXT2_ET_UNIMPLEMENTED;
}

static errcode_t img_readahead(io_channel io, unsigned long long block, unsigned long long count)
{
	(void)io;
	(void)block;
	(void)count;
	return EXT2_ET_OP_NOT_SUPPORTED;
}

static errcode_t img_zeroout(io_channel io, unsigned long long block, unsigned long long count)
{
	struct img_private *p = io->private_data;
	static uint8_t zero[1 << 20];
	uint64_t off = block * (uint64_t)p->blksize;
	uint64_t left = count * (uint64_t)p->blksize;
	errcode_t err;

	if (p->cache)
		for (uint64_t b = block; b < block + count; b++)
			if (p->cache_tag[b % CACHE_SLOTS] == b + 1)
				p->cache_tag[b % CACHE_SLOTS] = 0;
	while (left > 0) {
		uint32_t n = left > sizeof(zero) ? sizeof(zero) : (uint32_t)left;
		err = img_frame(2, off, n, zero, NULL);
		if (err)
			return err;
		off += n;
		left -= n;
	}
	return 0;
}

static struct struct_io_manager img_io_manager = {
	.magic = EXT2_ET_MAGIC_IO_MANAGER,
	.name = "pt-volfs image",
	.open = img_open,
	.close = img_close,
	.set_blksize = img_set_blksize,
	.read_blk = img_read_blk,
	.write_blk = img_write_blk,
	.flush = img_flush,
	.write_byte = img_write_byte,
	.set_option = img_set_option,
	.get_stats = img_get_stats,
	.read_blk64 = img_read_blk64,
	.write_blk64 = img_write_blk64,
	.discard = img_discard,
	.cache_readahead = img_readahead,
	.zeroout = img_zeroout,
};

/* ------------------------------------------------------------------ */
/* command buffers                                                      */

struct in {
	const uint8_t *p;
	size_t n;
	int bad;
};

static const uint8_t *in_take(struct in *r, size_t n)
{
	static const uint8_t zero[16];
	if (r->bad || r->n < n) {
		r->bad = 1;
		return n <= sizeof(zero) ? zero : NULL;
	}
	const uint8_t *v = r->p;
	r->p += n;
	r->n -= n;
	return v;
}

static uint8_t in_u8(struct in *r) { return *in_take(r, 1); }
static uint16_t in_u16(struct in *r) { uint16_t v; memcpy(&v, in_take(r, 2), 2); return v; }
static uint32_t in_u32(struct in *r) { uint32_t v; memcpy(&v, in_take(r, 4), 4); return v; }
static uint64_t in_u64(struct in *r) { uint64_t v; memcpy(&v, in_take(r, 8), 8); return v; }

/* in_str returns a NUL-terminated copy (caller frees), or NULL when malformed. */
static char *in_str(struct in *r, size_t *len_out)
{
	uint16_t n = in_u16(r);
	const uint8_t *s = in_take(r, n);
	char *out;
	if (r->bad || !s || memchr(s, 0, n))
		return NULL;
	out = malloc((size_t)n + 1);
	if (!out)
		return NULL;
	memcpy(out, s, n);
	out[n] = 0;
	if (len_out)
		*len_out = n;
	return out;
}

struct out {
	uint8_t *p;
	size_t n, cap;
	int oom;
};

static void out_put(struct out *o, const void *v, size_t n)
{
	if (o->oom)
		return;
	if (o->n + n > o->cap) {
		size_t cap = o->cap ? o->cap : 4096;
		while (cap < o->n + n)
			cap *= 2;
		uint8_t *np = realloc(o->p, cap);
		if (!np) {
			o->oom = 1;
			return;
		}
		o->p = np;
		o->cap = cap;
	}
	memcpy(o->p + o->n, v, n);
	o->n += n;
}

static void out_u8(struct out *o, uint8_t v) { out_put(o, &v, 1); }
static void out_u16(struct out *o, uint16_t v) { out_put(o, &v, 2); }
static void out_u32(struct out *o, uint32_t v) { out_put(o, &v, 4); }
static void out_u64(struct out *o, uint64_t v) { out_put(o, &v, 8); }
static void out_str(struct out *o, const char *s, size_t n) { out_u16(o, (uint16_t)n); out_put(o, s, n); }

/* ------------------------------------------------------------------ */
/* filesystem helpers                                                   */

static const char *errmsg;

static int to_errno(errcode_t err)
{
	switch (err) {
	case 0:
		return 0;
	case EXT2_ET_FILE_NOT_FOUND:
		return ENOENT;
	case EXT2_ET_DIR_EXISTS:
	case EXT2_ET_FILE_EXISTS:
		return EEXIST;
	case EXT2_ET_NO_DIRECTORY:
		return ENOTDIR;
	case EXT2_ET_BLOCK_ALLOC_FAIL:
	case EXT2_ET_INODE_ALLOC_FAIL:
	case EXT2_ET_DIR_NO_SPACE:
	case EXT2_ET_EA_NO_SPACE:
		return ENOSPC;
	case EXT2_ET_RO_FILSYS:
		return EROFS;
	case EXT2_ET_NO_MEMORY:
		return ENOMEM;
	case EXT2_ET_INVALID_ARGUMENT:
		return EINVAL;
	}
	if (err > 0 && err < 4096)
		return (int)err;
	return EIO;
}

static int ftype_of(uint32_t mode)
{
	switch (mode & LINUX_S_IFMT) {
	case LINUX_S_IFREG: return EXT2_FT_REG_FILE;
	case LINUX_S_IFDIR: return EXT2_FT_DIR;
	case LINUX_S_IFLNK: return EXT2_FT_SYMLINK;
	case LINUX_S_IFIFO: return EXT2_FT_FIFO;
	case LINUX_S_IFSOCK: return EXT2_FT_SOCK;
	case LINUX_S_IFCHR: return EXT2_FT_CHRDEV;
	case LINUX_S_IFBLK: return EXT2_FT_BLKDEV;
	}
	return 0;
}

static uint8_t entry_type(uint32_t mode)
{
	switch (mode & LINUX_S_IFMT) {
	case LINUX_S_IFREG: return 1;
	case LINUX_S_IFDIR: return 2;
	case LINUX_S_IFLNK: return 3;
	case LINUX_S_IFIFO: return 4;
	case LINUX_S_IFSOCK: return 5;
	case LINUX_S_IFCHR: return 6;
	case LINUX_S_IFBLK: return 7;
	}
	return 1;
}

#define FITS(inode, field) \
	(offsetof(struct ext2_inode_large, field) + sizeof((inode)->field) <= \
	 (size_t)EXT2_GOOD_OLD_INODE_SIZE + (inode)->i_extra_isize)

static int64_t get_time(int32_t lo, uint32_t extra, int has_extra)
{
	int64_t sec = lo;
	int64_t nsec = 0;
	if (has_extra) {
		sec += (int64_t)(extra & 3) << 32;
		nsec = extra >> 2;
	}
	return sec * 1000000000LL + nsec;
}

static void split_time(int64_t ns, uint32_t *lo, uint32_t *extra)
{
	int64_t sec = ns / 1000000000LL;
	int64_t nsec = ns % 1000000000LL;
	if (nsec < 0) {
		nsec += 1000000000LL;
		sec--;
	}
	*lo = (uint32_t)(int32_t)sec;
	*extra = (uint32_t)(((sec - (int32_t)sec) >> 32) & 3) | (uint32_t)(nsec << 2);
}

static void set_times(struct ext2_inode_large *inode, int64_t atime, int64_t mtime, int64_t ctime)
{
	uint32_t lo, ex;
	split_time(atime, &lo, &ex);
	inode->i_atime = lo;
	if (FITS(inode, i_atime_extra))
		inode->i_atime_extra = ex;
	split_time(mtime, &lo, &ex);
	inode->i_mtime = lo;
	if (FITS(inode, i_mtime_extra))
		inode->i_mtime_extra = ex;
	split_time(ctime, &lo, &ex);
	inode->i_ctime = lo;
	if (FITS(inode, i_ctime_extra))
		inode->i_ctime_extra = ex;
}

static uint32_t new_generation(void)
{
	uint32_t g = 0;
	if (getrandom(&g, sizeof(g), 0) != sizeof(g))
		g = (uint32_t)time(NULL);
	return g;
}

/*
 * A directory entry name that can be one component of an index path. The
 * image is written by the guest, so a dirent may hold any bytes: a '/' or a
 * NUL in it, or a name that is empty, "." or "..", would once joined into a
 * path name some other place than this entry (for a sub_path mount, one
 * outside the subtree it may touch).
 */
static int name_ok(const char *name, size_t n)
{
	if (n == 0 || n > 255)
		return 0;
	if ((n == 1 && name[0] == '.') || (n == 2 && name[0] == '.' && name[1] == '.'))
		return 0;
	return !memchr(name, '/', n) && !memchr(name, 0, n);
}

/* Resolve an index path ("" is the root) without ever following a symlink. */
static errcode_t resolve(const char *path, ext2_ino_t *ino_out)
{
	ext2_ino_t cur = EXT2_ROOT_INO;
	const char *p = path;
	while (*p) {
		const char *slash = strchr(p, '/');
		size_t n = slash ? (size_t)(slash - p) : strlen(p);
		struct ext2_inode inode;
		errcode_t err = ext2fs_read_inode(fs, cur, &inode);
		if (err)
			return err;
		if (!LINUX_S_ISDIR(inode.i_mode))
			return EXT2_ET_NO_DIRECTORY;
		/* Never walk "." or "..": a path names a place below the root
		 * only by its own components. */
		if (!name_ok(p, n))
			return EXT2_ET_INVALID_ARGUMENT;
		err = ext2fs_lookup(fs, cur, p, (int)n, NULL, &cur);
		if (err)
			return err;
		p += n;
		if (*p == '/' && !*++p)
			return EXT2_ET_INVALID_ARGUMENT; /* a trailing slash: an empty component */
	}
	*ino_out = cur;
	return 0;
}

/* Split "a/b/c" into the parent inode (must be a dir) and the name "c". */
static errcode_t resolve_parent(char *path, ext2_ino_t *parent, const char **name)
{
	char *slash = strrchr(path, '/');
	errcode_t err;
	struct ext2_inode inode;

	if (!*path)
		return EXT2_ET_INVALID_ARGUMENT;
	if (slash) {
		*slash = 0;
		err = resolve(path, parent);
		*slash = '/';
		*name = slash + 1;
	} else {
		*parent = EXT2_ROOT_INO;
		*name = path;
		err = 0;
	}
	if (err)
		return err;
	if (!name_ok(*name, strlen(*name)))
		return EXT2_ET_INVALID_ARGUMENT;
	err = ext2fs_read_inode(fs, *parent, &inode);
	if (err)
		return err;
	if (!LINUX_S_ISDIR(inode.i_mode))
		return EXT2_ET_NO_DIRECTORY;
	return 0;
}

static errcode_t read_large(ext2_ino_t ino, struct ext2_inode_large *inode)
{
	memset(inode, 0, sizeof(*inode));
	return ext2fs_read_inode_full(fs, ino, (struct ext2_inode *)inode, sizeof(*inode));
}

static errcode_t write_large(ext2_ino_t ino, struct ext2_inode_large *inode)
{
	return ext2fs_write_inode_full(fs, ino, (struct ext2_inode *)inode, sizeof(*inode));
}

/* ---- xattrs ---- */

struct xa {
	char *name;
	uint8_t *value;
	size_t len;
};

struct xa_list {
	struct xa *v;
	size_t n, cap;
};

static int xa_collect(char *name, char *value, size_t value_len, void *data)
{
	struct xa_list *l = data;
	if (l->n == l->cap) {
		size_t cap = l->cap ? l->cap * 2 : 8;
		struct xa *nv = realloc(l->v, cap * sizeof(*nv));
		if (!nv)
			return XATTR_ABORT;
		l->v = nv;
		l->cap = cap;
	}
	l->v[l->n].name = strdup(name);
	l->v[l->n].value = malloc(value_len ? value_len : 1);
	if (!l->v[l->n].name || !l->v[l->n].value)
		return XATTR_ABORT;
	memcpy(l->v[l->n].value, value, value_len);
	l->v[l->n].len = value_len;
	l->n++;
	return 0;
}

static void xa_free(struct xa_list *l)
{
	for (size_t i = 0; i < l->n; i++) {
		free(l->v[i].name);
		free(l->v[i].value);
	}
	free(l->v);
	memset(l, 0, sizeof(*l));
}

static int xa_cmp(const void *a, const void *b)
{
	return strcmp(((const struct xa *)a)->name, ((const struct xa *)b)->name);
}

static int has_xattrs(ext2_ino_t ino, struct ext2_inode_large *inode)
{
	(void)ino;
	if (ext2fs_file_acl_block(fs, (struct ext2_inode *)inode))
		return 1;
	if (EXT2_INODE_SIZE(fs->super) > EXT2_GOOD_OLD_INODE_SIZE &&
	    inode->i_extra_isize >= sizeof(inode->i_extra_isize) &&
	    (size_t)EXT2_GOOD_OLD_INODE_SIZE + inode->i_extra_isize + 4 <= sizeof(*inode)) {
		uint32_t magic;
		memcpy(&magic, (uint8_t *)inode + EXT2_GOOD_OLD_INODE_SIZE + inode->i_extra_isize, 4);
		return magic == EXT2_EXT_ATTR_MAGIC;
	}
	/* In-inode EAs past the struct we read: ask the library. */
	return EXT2_INODE_SIZE(fs->super) > sizeof(*inode);
}

static void encode_xattrs(struct out *o, ext2_ino_t ino, struct ext2_inode_large *inode)
{
	struct ext2_xattr_handle *h = NULL;
	struct xa_list l = {0};
	struct out tmp = {0};

	if (!has_xattrs(ino, inode) || ext2fs_xattrs_open(fs, ino, &h)) {
		out_u16(o, 0);
		return;
	}
	if (ext2fs_xattrs_read(h) == 0)
		(void)ext2fs_xattrs_iterate(h, xa_collect, &l);
	ext2fs_xattrs_close(&h);
	qsort(l.v, l.n, sizeof(*l.v), xa_cmp);
	for (size_t i = 0; i < l.n; i++) {
		size_t nl = strlen(l.v[i].name);
		if (strcmp(l.v[i].name, "system.data") == 0 || l.v[i].len > 65535)
			continue;
		if (tmp.n + nl + 3 + l.v[i].len > MAX_XATTRS - 1)
			break;
		out_put(&tmp, l.v[i].name, nl + 1);
		out_u16(&tmp, (uint16_t)l.v[i].len);
		out_put(&tmp, l.v[i].value, l.v[i].len);
	}
	out_u16(o, (uint16_t)tmp.n);
	out_put(o, tmp.p, tmp.n);
	free(tmp.p);
	xa_free(&l);
}

static errcode_t apply_xattrs(ext2_ino_t ino, const uint8_t *blob, size_t n)
{
	struct ext2_xattr_handle *h = NULL;
	struct xa_list cur = {0};
	errcode_t err = ext2fs_xattrs_open(fs, ino, &h);
	if (err)
		return err;
	err = ext2fs_xattrs_read(h);
	if (!err)
		err = ext2fs_xattrs_iterate(h, xa_collect, &cur);
	for (size_t i = 0; !err && i < cur.n; i++)
		if (strcmp(cur.v[i].name, "system.data") != 0)
			err = ext2fs_xattr_remove(h, cur.v[i].name);
	size_t off = 0;
	while (!err && off < n) {
		const uint8_t *nul = memchr(blob + off, 0, n - off);
		if (!nul || (size_t)(nul - blob) + 3 > n) {
			err = EXT2_ET_INVALID_ARGUMENT;
			break;
		}
		const char *name = (const char *)blob + off;
		size_t p = (size_t)(nul - blob) + 1;
		uint16_t vl;
		memcpy(&vl, blob + p, 2);
		p += 2;
		if (p + vl > n) {
			err = EXT2_ET_INVALID_ARGUMENT;
			break;
		}
		err = ext2fs_xattr_set(h, name, blob + p, vl);
		off = p + vl;
	}
	ext2fs_xattrs_close(&h);
	xa_free(&cur);
	return err;
}

/* ---- extents ---- */

struct ext_list {
	uint64_t *v; /* triples: file off, image off, len (bytes) */
	size_t n, cap;
};

static int ext_add(struct ext_list *l, uint64_t lblk, uint64_t pblk, uint64_t len)
{
	uint64_t bs = fs->blocksize;
	if (l->n > 0) {
		uint64_t *last = &l->v[(l->n - 1) * 3];
		if (last[0] + last[2] == lblk * bs && last[1] + last[2] == pblk * bs) {
			last[2] += len * bs;
			return 0;
		}
	}
	if (l->n == l->cap) {
		size_t cap = l->cap ? l->cap * 2 : 16;
		uint64_t *nv = realloc(l->v, cap * 3 * sizeof(uint64_t));
		if (!nv)
			return -1;
		l->v = nv;
		l->cap = cap;
	}
	l->v[l->n * 3] = lblk * bs;
	l->v[l->n * 3 + 1] = pblk * bs;
	l->v[l->n * 3 + 2] = len * bs;
	l->n++;
	return 0;
}

static int blk_iter_cb(ext2_filsys f, blk64_t *blocknr, e2_blkcnt_t blockcnt,
		       blk64_t ref_blk, int ref_offset, void *priv)
{
	(void)f;
	(void)ref_blk;
	(void)ref_offset;
	if (blockcnt >= 0 && *blocknr)
		if (ext_add(priv, (uint64_t)blockcnt, *blocknr, 1))
			return BLOCK_ABORT;
	return 0;
}

static errcode_t collect_extents(ext2_ino_t ino, struct ext2_inode_large *inode, struct ext_list *l)
{
	errcode_t err;
	if (inode->i_flags & EXT4_EXTENTS_FL) {
		ext2_extent_handle_t h;
		struct ext2fs_extent ex;
		err = ext2fs_extent_open2(fs, ino, (struct ext2_inode *)inode, &h);
		if (err)
			return err;
		err = ext2fs_extent_get(h, EXT2_EXTENT_ROOT, &ex);
		while (!err) {
			if ((ex.e_flags & EXT2_EXTENT_FLAGS_LEAF) && !(ex.e_flags & EXT2_EXTENT_FLAGS_UNINIT) && ex.e_len)
				if (ext_add(l, ex.e_lblk, ex.e_pblk, ex.e_len)) {
					err = EXT2_ET_NO_MEMORY;
					break;
				}
			err = ext2fs_extent_get(h, EXT2_EXTENT_NEXT_LEAF, &ex);
		}
		ext2fs_extent_free(h);
		if (err == EXT2_ET_EXTENT_NO_NEXT || err == EXT2_ET_EXTENT_NO_DOWN)
			err = 0;
		return err;
	}
	if (inode->i_flags & EXT4_INLINE_DATA_FL)
		return 0;
	return ext2fs_block_iterate3(fs, ino, BLOCK_FLAG_DATA_ONLY | BLOCK_FLAG_READ_ONLY, NULL, blk_iter_cb, l);
}

/* ---- entry encoding (the index entry layout, vid zero) ---- */

static errcode_t encode_entry(struct out *o, ext2_ino_t ino, const char *path, size_t pathlen)
{
	struct ext2_inode_large inode;
	struct ext_list ext = {0};
	char target[4097];
	size_t tlen = 0;
	errcode_t err = read_large(ino, &inode);
	uint32_t mode;
	uint64_t size;

	if (err)
		return err;
	if (inode.i_links_count == 0 || inode.i_dtime || inode.i_mode == 0)
		return EXT2_ET_FILE_NOT_FOUND;
	mode = inode.i_mode;
	size = EXT2_I_SIZE(&inode);
	if (LINUX_S_ISLNK(mode)) {
		if (size > 4096)
			size = 4096;
		if (ext2fs_is_fast_symlink((struct ext2_inode *)&inode)) {
			tlen = size < sizeof(inode.i_block) ? size : sizeof(inode.i_block);
			memcpy(target, inode.i_block, tlen);
		} else if (inode.i_flags & EXT4_INLINE_DATA_FL) {
			char buf[4096 + 64];
			size_t got = 0;
			if (ext2fs_inline_data_size(fs, ino, &got) == 0 && got <= sizeof(buf) &&
			    ext2fs_inline_data_get(fs, ino, (struct ext2_inode *)&inode, buf, &got) == 0) {
				tlen = got < size ? got : size;
				memcpy(target, buf, tlen);
			}
		} else {
			ext2_file_t f;
			unsigned int got = 0;
			if (ext2fs_file_open2(fs, ino, (struct ext2_inode *)&inode, 0, &f) == 0) {
				if (ext2fs_file_read(f, target, (unsigned int)size, &got) == 0)
					tlen = got;
				ext2fs_file_close(f);
			}
		}
		/* Never report a target with an embedded NUL. */
		char *z = memchr(target, 0, tlen);
		if (z)
			tlen = (size_t)(z - target);
	} else if (LINUX_S_ISREG(mode)) {
		err = collect_extents(ino, &inode, &ext);
		if (err) {
			free(ext.v);
			return err;
		}
	}
	int has_extra = FITS(&inode, i_mtime_extra) && inode.i_extra_isize > 0;

	out_str(o, path, pathlen);
	out_u8(o, entry_type(mode));
	out_u32(o, mode);
	out_u32(o, inode_uid(inode));
	out_u32(o, inode_gid(inode));
	out_u64(o, size);
	out_u64(o, (uint64_t)get_time((int32_t)inode.i_mtime, inode.i_mtime_extra, has_extra));
	out_u64(o, (uint64_t)get_time((int32_t)inode.i_ctime, inode.i_ctime_extra, has_extra));
	out_u64(o, ino);
	out_u32(o, inode.i_generation);
	out_u32(o, inode.i_links_count);
	uint8_t vid[16] = {0};
	out_put(o, vid, 16);
	out_str(o, target, tlen);
	encode_xattrs(o, ino, &inode);
	out_u32(o, (uint32_t)ext.n);
	for (size_t i = 0; i < ext.n * 3; i++)
		out_u64(o, ext.v[i]);
	free(ext.v);
	return 0;
}

/* ---- attrs ---- */

struct attrs {
	uint32_t mode, uid, gid;
	int64_t atime, mtime, ctime;
};

static void in_attrs(struct in *r, struct attrs *a)
{
	a->mode = in_u32(r);
	a->uid = in_u32(r);
	a->gid = in_u32(r);
	a->atime = (int64_t)in_u64(r);
	a->mtime = (int64_t)in_u64(r);
	a->ctime = (int64_t)in_u64(r);
}

static void put_attrs(struct ext2_inode_large *inode, const struct attrs *a, int keep_type)
{
	if (keep_type)
		inode->i_mode = (uint16_t)((inode->i_mode & LINUX_S_IFMT) | (a->mode & 07777));
	else
		inode->i_mode = (uint16_t)a->mode;
	inode->i_uid = (uint16_t)a->uid;
	ext2fs_set_i_uid_high(*inode, a->uid >> 16);
	inode->i_gid = (uint16_t)a->gid;
	ext2fs_set_i_gid_high(*inode, a->gid >> 16);
	set_times(inode, a->atime, a->mtime, a->ctime);
}

static errcode_t link_expand(ext2_ino_t parent, const char *name, ext2_ino_t ino, int ft)
{
	errcode_t err = ext2fs_link(fs, parent, name, ino, ft);
	if (err == EXT2_ET_DIR_NO_SPACE) {
		err = ext2fs_expand_dir(fs, parent);
		if (!err)
			err = ext2fs_link(fs, parent, name, ino, ft);
	}
	return err;
}

static errcode_t exists_in(ext2_ino_t parent, const char *name)
{
	ext2_ino_t x;
	errcode_t err = ext2fs_lookup(fs, parent, name, (int)strlen(name), NULL, &x);
	if (err == 0)
		return EXT2_ET_FILE_EXISTS;
	if (err == EXT2_ET_FILE_NOT_FOUND)
		return 0;
	return err;
}

/* Create a non-directory inode linked at parent/name. */
static errcode_t make_inode(ext2_ino_t parent, const char *name, const struct attrs *a, ext2_ino_t *out)
{
	struct ext2_inode_large inode;
	ext2_ino_t ino;
	errcode_t err;

	err = ext2fs_new_inode(fs, parent, (int)a->mode, NULL, &ino);
	if (err)
		return err;
	err = link_expand(parent, name, ino, ftype_of(a->mode));
	if (err)
		return err;
	memset(&inode, 0, sizeof(inode));
	inode.i_links_count = 1;
	inode.i_extra_isize = sizeof(struct ext2_inode_large) - EXT2_GOOD_OLD_INODE_SIZE;
	put_attrs(&inode, a, 0);
	inode.i_generation = new_generation();
	if (LINUX_S_ISREG(a->mode) && ext2fs_has_feature_extents(fs->super)) {
		ext2_extent_handle_t h;
		inode.i_flags &= ~EXT4_EXTENTS_FL;
		err = ext2fs_extent_open2(fs, ino, (struct ext2_inode *)&inode, &h);
		if (err)
			return err;
		ext2fs_extent_free(h);
	}
	err = ext2fs_write_new_inode(fs, ino, (struct ext2_inode *)&inode);
	if (!err)
		err = write_large(ino, &inode);
	if (err)
		return err;
	ext2fs_inode_alloc_stats2(fs, ino, +1, 0);
	*out = ino;
	return 0;
}

/* Drop one link; free everything once none is left (fuse2fs remove_inode). */
static errcode_t put_inode(ext2_ino_t ino)
{
	struct ext2_inode_large inode;
	errcode_t err = read_large(ino, &inode);
	if (err)
		return err;
	if (inode.i_links_count == 0)
		return 0;
	inode.i_links_count--;
	if (inode.i_links_count == 0)
		ext2fs_set_dtime(fs, (struct ext2_inode *)&inode);
	if (inode.i_links_count) {
		return write_large(ino, &inode);
	}
	err = ext2fs_free_ext_attr(fs, ino, &inode);
	if (!err && ext2fs_inode_has_valid_blocks2(fs, (struct ext2_inode *)&inode))
		err = ext2fs_punch(fs, ino, (struct ext2_inode *)&inode, NULL, 0, ~0ULL);
	if (!err)
		ext2fs_inode_alloc_stats2(fs, ino, -1, LINUX_S_ISDIR(inode.i_mode));
	errcode_t werr = write_large(ino, &inode);
	return err ? err : werr;
}

struct kid {
	char *name;
	ext2_ino_t ino;
	int ft;
	int bad; /* the name cannot be a path component (see name_ok) */
};

struct kids {
	struct kid *v;
	size_t n, cap;
	ext2_ino_t dotdot;
	int oom;
	int strict; /* leave out entries whose name is not name_ok */
};


static int kids_cb(ext2_ino_t dir, int entry, struct ext2_dir_entry *d, int offset,
		   int blocksize, char *buf, void *priv)
{
	struct kids *k = priv;
	int nl = ext2fs_dirent_name_len(d);
	(void)dir;
	(void)entry;
	(void)offset;
	(void)blocksize;
	(void)buf;
	if (d->inode == 0)
		return 0;
	if (nl == 1 && d->name[0] == '.')
		return 0;
	if (nl == 2 && d->name[0] == '.' && d->name[1] == '.') {
		k->dotdot = d->inode;
		return 0;
	}
	int bad = !name_ok(d->name, (size_t)nl);
	if (bad && k->strict)
		return 0;
	if (k->n == k->cap) {
		size_t cap = k->cap ? k->cap * 2 : 32;
		struct kid *nv = realloc(k->v, cap * sizeof(*nv));
		if (!nv) {
			k->oom = 1;
			return DIRENT_ABORT;
		}
		k->v = nv;
		k->cap = cap;
	}
	k->v[k->n].name = strndup(d->name, (size_t)nl);
	if (!k->v[k->n].name) {
		k->oom = 1;
		return DIRENT_ABORT;
	}
	k->v[k->n].ino = d->inode;
	k->v[k->n].ft = ext2fs_dirent_file_type(d);
	k->v[k->n].bad = bad;
	k->n++;
	return 0;
}

static void kids_free(struct kids *k)
{
	for (size_t i = 0; i < k->n; i++)
		free(k->v[i].name);
	free(k->v);
	memset(k, 0, sizeof(*k));
}

static errcode_t list_kids(ext2_ino_t dir, struct kids *k, int strict)
{
	memset(k, 0, sizeof(*k));
	k->strict = strict;
	errcode_t err = ext2fs_dir_iterate2(fs, dir, 0, NULL, kids_cb, k);
	if (!err && k->oom)
		err = EXT2_ET_NO_MEMORY;
	return err;
}

static errcode_t adjust_links(ext2_ino_t ino, int delta)
{
	struct ext2_inode_large inode;
	errcode_t err = read_large(ino, &inode);
	if (err)
		return err;
	if (delta < 0 && inode.i_links_count <= 1)
		return 0;
	inode.i_links_count = (uint16_t)(inode.i_links_count + delta);
	return write_large(ino, &inode);
}

static errcode_t remove_at(ext2_ino_t parent, const char *name, ext2_ino_t ino, int recursive, int depth)
{
	struct ext2_inode inode;
	errcode_t err = ext2fs_read_inode(fs, ino, &inode);
	if (err)
		return err;
	if (depth > 4096)
		return EXT2_ET_INVALID_ARGUMENT;
	if (LINUX_S_ISDIR(inode.i_mode)) {
		struct kids k;
		err = list_kids(ino, &k, 0);
		if (err)
			return err;
		if (k.n && !recursive) {
			kids_free(&k);
			return ENOTEMPTY;
		}
		/* An entry with a name no path can hold is unlinked by inode. */
		for (size_t i = 0; !err && i < k.n; i++)
			err = remove_at(ino, k.v[i].bad ? NULL : k.v[i].name, k.v[i].ino, 1, depth + 1);
		kids_free(&k);
		if (err)
			return err;
		err = ext2fs_unlink(fs, parent, name, ino, 0);
		if (!err)
			err = put_inode(ino);
		if (!err)
			err = put_inode(ino);
		if (!err)
			err = adjust_links(parent, -1);
		return err;
	}
	err = ext2fs_unlink(fs, parent, name, ino, 0);
	if (!err)
		err = put_inode(ino);
	return err;
}

/* Pick a goal block whose position mod 256 (1 MiB) equals phase, inside a
 * free run long enough for nblk blocks, searching from hint (the end of the
 * previous piece) so a long file does not rescan the bitmap from the start
 * for every piece. 0 means "anywhere". */
static blk64_t aligned_goal(uint64_t nblk, uint32_t phase, blk64_t hint)
{
	blk64_t per = (1u << 20) / fs->blocksize;
	blk64_t pblk = 0, plen = 0;
	blk64_t start = fs->super->s_first_data_block;
	if (nblk == 0)
		return 0;
	if (hint > start && hint < ext2fs_blocks_count(fs->super))
		start = hint;
	if (ext2fs_new_range(fs, EXT2_NEWRANGE_MIN_LENGTH, start, nblk + per - 1, NULL, &pblk, &plen) != 0 &&
	    (start == fs->super->s_first_data_block ||
	     ext2fs_new_range(fs, EXT2_NEWRANGE_MIN_LENGTH, fs->super->s_first_data_block,
			      nblk + per - 1, NULL, &pblk, &plen) != 0))
		return 0;
	blk64_t shift = ((blk64_t)phase + per - (pblk % per)) % per;
	return pblk + shift;
}

/* ------------------------------------------------------------------ */
/* journal replay (crash-consistent epochs from guests without freeze)  */

#define JBD2_MAGIC 0xc03b3998U
#define JBD2_DESCRIPTOR 1
#define JBD2_COMMIT 2
#define JBD2_SB_V1 3
#define JBD2_SB_V2 4
#define JBD2_REVOKE 5
#define JBD2_COMPAT_CHECKSUM 0x1
#define JBD2_INCOMPAT_REVOKE 0x1
#define JBD2_INCOMPAT_64BIT 0x2
#define JBD2_INCOMPAT_ASYNC_COMMIT 0x4
#define JBD2_INCOMPAT_CSUM_V2 0x8
#define JBD2_INCOMPAT_CSUM_V3 0x10
#define JBD2_INCOMPAT_FAST_COMMIT 0x20
#define JBD2_KNOWN_INCOMPAT                                                                                 \
	(JBD2_INCOMPAT_REVOKE | JBD2_INCOMPAT_64BIT | JBD2_INCOMPAT_ASYNC_COMMIT | JBD2_INCOMPAT_CSUM_V2 | \
	 JBD2_INCOMPAT_CSUM_V3 | JBD2_INCOMPAT_FAST_COMMIT)
#define JBD2_CSUM_V2V3 (JBD2_INCOMPAT_CSUM_V2 | JBD2_INCOMPAT_CSUM_V3)
#define JBD2_CRC32C_CHKSUM 4
#define JBD2_MIN_JOURNAL_BLOCKS 1024
#define JBD2_DEFAULT_FC_BLOCKS 256 /* when s_num_fc_blks is 0 */
#define JBD2_FLAG_ESCAPE 1
#define JBD2_FLAG_SAME_UUID 2
#define JBD2_FLAG_LAST_TAG 8
#define JBD2_SB_SIZE 1024    /* sizeof(journal_superblock_t) */
#define JBD2_SB_CSUM_OFF 0xFC /* s_checksum */
#define JBD2_COMMIT_HDR 64   /* sizeof(struct commit_header) */
#define EXT4_FC_TAG_HEAD 9

static uint32_t be32(const uint8_t *p) { return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3]; }
static void put_be32(uint8_t *p, uint32_t v) { p[0] = v >> 24; p[1] = v >> 16; p[2] = v >> 8; p[3] = v; }

#define JWIN_BLOCKS 256 /* 1 MiB at 4 KiB: one vold block */

/*
 * The log occupies journal blocks [first, last) and wraps at last. A
 * fast-commit journal keeps its last s_num_fc_blks blocks for fast commits:
 * the kernel sets last = s_maxlen - num_fc_blks and puts the fast-commit area
 * at [last + 1, s_maxlen] (fs/jbd2/journal.c, journal_load_superblock).
 */
struct jrnl {
	blk64_t *map;   /* journal block -> fs block */
	uint32_t total; /* journal blocks that may be read */
	uint32_t first, last;
	uint32_t fc_first, fc_last; /* fc_first > fc_last: no fast-commit area */
	uint32_t bs;
	uint32_t incompat;
	uint32_t csum_seed;
	uint8_t *buf;
	blk64_t *home; /* the journal's own fs blocks, sorted */
	uint32_t nhome;
	/*
	 * The read window: up to JWIN_BLOCKS journal blocks from win_start, at
	 * fs blocks [win_pstart, win_pstart + win_len), read in one frame. Each
	 * pass walks the log in order, and one frame per log block was one
	 * round trip to the host per block: a busy guest's log is tens of
	 * thousands of blocks, three passes over it, and its crash-consistent
	 * saves spent ~48 s here (prod, main2 2026-12-03). NULL: no window.
	 */
	uint8_t *win;
	uint32_t win_start, win_len;
	blk64_t win_pstart;
	/*
	 * exact: a logged block lands inside the journal itself (only a
	 * crafted journal does that). Every copy is then written in log order,
	 * as the kernel does, instead of only each block's last one.
	 */
	int exact;
};

static int jmap_cb(ext2_filsys f, blk64_t *blocknr, e2_blkcnt_t blockcnt, blk64_t ref_blk,
		   int ref_offset, void *priv)
{
	struct jrnl *j = priv;
	(void)f;
	(void)ref_blk;
	(void)ref_offset;
	if (blockcnt >= 0 && (uint64_t)blockcnt < j->total)
		j->map[blockcnt] = *blocknr;
	return 0;
}

static int jwin_has(const struct jrnl *j, uint32_t lblk)
{
	return j->win_len && lblk >= j->win_start && lblk - j->win_start < j->win_len;
}

static errcode_t jread(struct jrnl *j, uint32_t lblk, uint8_t *buf)
{
	if (lblk >= j->total || !j->map[lblk])
		return EXT2_ET_BAD_BLOCK_NUM;
	if (j->win && !jwin_has(j, lblk)) {
		/*
		 * The run of journal blocks from lblk that are contiguous on the
		 * fs, inside it, and inside the journal, in one frame. A frame
		 * that fails is read again as the one block asked for, so a bad
		 * block further on fails only the read that reaches it.
		 */
		blk64_t p = j->map[lblk];
		blk64_t fsblocks = ext2fs_blocks_count(fs->super);
		uint32_t n = 1;
		while (n < JWIN_BLOCKS && lblk + n < j->total && j->map[lblk + n] == p + n && p + n < fsblocks)
			n++;
		j->win_len = 0;
		if (n > 1 && io_channel_read_blk64(fs->io, p, (int)n, j->win) == 0) {
			j->win_start = lblk;
			j->win_len = n;
			j->win_pstart = p;
		}
	}
	if (j->win && jwin_has(j, lblk)) {
		memcpy(buf, j->win + (size_t)(lblk - j->win_start) * j->bs, j->bs);
		return 0;
	}
	return io_channel_read_blk64(fs->io, j->map[lblk], 1, buf);
}

/* jwrote drops the window when a block written home lies in it. */
static void jwrote(struct jrnl *j, blk64_t target)
{
	if (j->win_len && target >= j->win_pstart && target - j->win_pstart < j->win_len)
		j->win_len = 0;
}

static uint32_t jwrap(struct jrnl *j, uint32_t b)
{
	return b >= j->last ? b - (j->last - j->first) : b;
}

/* The replay cannot be trusted past this point: fail it, journal untouched. */
static errcode_t jfail(const char *msg)
{
	errmsg = msg;
	return EUCLEAN;
}

/*
 * jread for the replay: a block the journal does not have (a hole, past its
 * end) is the image's fault and fails it by name; a read that failed is the
 * host's, and its own error goes back to be retried.
 */
static errcode_t jget(struct jrnl *j, uint32_t lblk, uint8_t *buf, const char *what)
{
	errcode_t err = jread(j, lblk, buf);
	return err == EXT2_ET_BAD_BLOCK_NUM ? jfail(what) : err;
}

static size_t tag_size(uint32_t incompat)
{
	if (incompat & JBD2_INCOMPAT_CSUM_V3)
		return 16;
	size_t sz = 12; /* journal_block_tag_t */
	if (incompat & JBD2_INCOMPAT_CSUM_V2)
		sz += 2;
	return (incompat & JBD2_INCOMPAT_64BIT) ? sz : sz - 4;
}

/* The block-tail checksum of a descriptor or revoke block. */
static int jtail_csum_ok(const struct jrnl *j, uint8_t *b)
{
	if (!(j->incompat & JBD2_CSUM_V2V3))
		return 1;
	uint32_t provided = be32(b + j->bs - 4);
	put_be32(b + j->bs - 4, 0);
	uint32_t calc = ext2fs_crc32c_le(j->csum_seed, b, j->bs);
	put_be32(b + j->bs - 4, provided);
	return provided == calc;
}

/* A commit block's checksum, whole or (a torn write) over its header only. */
static int jcommit_csum_ok(const struct jrnl *j, uint8_t *b, uint8_t *scratch)
{
	if (!(j->incompat & JBD2_CSUM_V2V3))
		return 1;
	uint32_t provided = be32(b + 16);
	put_be32(b + 16, 0);
	uint32_t calc = ext2fs_crc32c_le(j->csum_seed, b, j->bs);
	put_be32(b + 16, provided);
	if (provided == calc)
		return 1;
	memset(scratch, 0, j->bs);
	memcpy(scratch, b, JBD2_COMMIT_HDR);
	put_be32(scratch + 16, 0);
	return provided == ext2fs_crc32c_le(j->csum_seed, scratch, j->bs);
}

static int jtag_csum_ok(const struct jrnl *j, const uint8_t *tag, const uint8_t *data, uint32_t seq)
{
	if (!(j->incompat & JBD2_CSUM_V2V3))
		return 1;
	uint8_t s[4];
	put_be32(s, seq);
	uint32_t c = ext2fs_crc32c_le(j->csum_seed, s, 4);
	c = ext2fs_crc32c_le(c, data, j->bs);
	if (j->incompat & JBD2_INCOMPAT_CSUM_V3)
		return be32(tag + 12) == c;
	return ((uint32_t)tag[4] << 8 | tag[5]) == (c & 0xffff);
}

/*
 * The revoke table: journal block -> latest revoking sequence, an
 * open-addressing hash. A guest writes the journal, and a revoke-heavy one
 * made the old linear table quadratic.
 */
struct revoke {
	uint64_t *blk; /* block + 1; 0 = empty slot */
	uint32_t *seq;
	size_t n, cap; /* cap is a power of two */
};

static size_t revoke_slot(const struct revoke *r, uint64_t blk)
{
	uint64_t h = blk * 0x9E3779B97F4A7C15ull;
	return (size_t)(h >> 17) & (r->cap - 1);
}

static void revoke_grow(struct revoke *r)
{
	struct revoke nr = {0};
	nr.cap = r->cap ? r->cap * 2 : 1024;
	nr.blk = calloc(nr.cap, sizeof(uint64_t));
	nr.seq = calloc(nr.cap, sizeof(uint32_t));
	if (!nr.blk || !nr.seq)
		die("oom");
	for (size_t i = 0; i < r->cap; i++) {
		if (!r->blk[i])
			continue;
		size_t j = revoke_slot(&nr, r->blk[i] - 1);
		while (nr.blk[j])
			j = (j + 1) & (nr.cap - 1);
		nr.blk[j] = r->blk[i];
		nr.seq[j] = r->seq[i];
		nr.n++;
	}
	free(r->blk);
	free(r->seq);
	*r = nr;
}

static void revoke_add(struct revoke *r, uint64_t blk, uint32_t seq)
{
	if (blk == UINT64_MAX)
		return; /* no such block; the key is blk + 1 */
	if ((r->n + 1) * 2 > r->cap)
		revoke_grow(r);
	size_t i = revoke_slot(r, blk);
	while (r->blk[i]) {
		if (r->blk[i] == blk + 1) {
			if ((int32_t)(seq - r->seq[i]) > 0)
				r->seq[i] = seq;
			return;
		}
		i = (i + 1) & (r->cap - 1);
	}
	r->blk[i] = blk + 1;
	r->seq[i] = seq;
	r->n++;
}

static int revoked(struct revoke *r, uint64_t blk, uint32_t seq)
{
	if (!r->cap)
		return 0;
	size_t i = revoke_slot(r, blk);
	while (r->blk[i]) {
		if (r->blk[i] == blk + 1)
			return (int32_t)(r->seq[i] - seq) >= 0;
		i = (i + 1) & (r->cap - 1);
	}
	return 0;
}

/* Whether blk is in r at all (the same table as a block -> newest seq map). */
static int seqmap_has(struct revoke *r, uint64_t blk)
{
	if (!r->cap)
		return 0;
	size_t i = revoke_slot(r, blk);
	while (r->blk[i]) {
		if (r->blk[i] == blk + 1)
			return 1;
		i = (i + 1) & (r->cap - 1);
	}
	return 0;
}

/*
 * The last copy of each logged block: fs block -> the journal block that
 * holds its last copy in the log (struct revoke's table, the journal block
 * in a 64-bit side array). Within one log (shorter than one lap) a journal
 * block holds at most one copy, so it names the copy whichever pass walks
 * to it: pass 1 walks from the tail, pass 2 from the tail or a replay mark.
 * The replay writes each block home once, from that copy. The kernel
 * writes every copy in log order, so the last one is what the block holds
 * after it; and a revoke covers every copy up to its sequence, so the last
 * copy is revoked exactly when all of them are. A busy guest logs the same
 * few hundred metadata blocks in thousands of transactions (prod, main2
 * 2026-12-03: 122 blocks rewritten by a replay of ~48 s).
 */
struct lastcopy {
	struct revoke t; /* seq unused */
	uint64_t *at;
};

static size_t lastcopy_find(struct lastcopy *l, uint64_t blk)
{
	size_t i = revoke_slot(&l->t, blk);
	while (l->t.blk[i] && l->t.blk[i] != blk + 1)
		i = (i + 1) & (l->t.cap - 1);
	return i;
}

static errcode_t lastcopy_put(struct lastcopy *l, uint64_t blk, uint64_t at)
{
	if (blk == UINT64_MAX)
		return 0;
	if ((l->t.n + 1) * 2 > l->t.cap) {
		struct lastcopy nl = {0};
		nl.t.cap = l->t.cap ? l->t.cap * 2 : 1024;
		nl.t.blk = calloc(nl.t.cap, sizeof(uint64_t));
		nl.at = calloc(nl.t.cap, sizeof(uint64_t));
		if (!nl.t.blk || !nl.at) {
			free(nl.t.blk);
			free(nl.at);
			return EXT2_ET_NO_MEMORY;
		}
		for (size_t i = 0; i < l->t.cap; i++) {
			if (!l->t.blk[i])
				continue;
			size_t k = lastcopy_find(&nl, l->t.blk[i] - 1);
			nl.t.blk[k] = l->t.blk[i];
			nl.at[k] = l->at[i];
			nl.t.n++;
		}
		free(l->t.blk);
		free(l->at);
		*l = nl;
	}
	size_t i = lastcopy_find(l, blk);
	if (!l->t.blk[i]) {
		l->t.blk[i] = blk + 1;
		l->t.n++;
	}
	l->at[i] = at;
	return 0;
}

static int lastcopy_is(struct lastcopy *l, uint64_t blk, uint64_t at)
{
	if (!l->t.cap)
		return 0;
	size_t i = lastcopy_find(l, blk);
	return l->t.blk[i] && l->at[i] == at;
}

/*
 * An incremental replay (a replay mark). Every crash cut of a running guest
 * replays its journal from the guest's own log tail, and the guest moves its
 * tail only as it checkpoints: each cut replayed again every transaction the
 * cuts before it had replayed. With a mark the host names where the last
 * replay of this mount ended (seq, blk) and, for every fs block that replay
 * left a logged version of in the image it committed, that version's
 * transaction (the carry). The log is then replayed from the mark only, and
 * the carry is judged as the whole replay would judge it:
 *
 *   - a carried block the new transactions log again is theirs (pass 2);
 *   - one whose transaction is now behind the guest's tail is no longer in
 *     the log, so the whole replay would leave it as the device has it;
 *   - one a revoke anywhere in the log revokes at its transaction is not
 *     replayed either;
 *   - every other one is: the whole replay writes the same version, which
 *     the image the mark belongs to already holds (eligible: the host lays
 *     it back from that image wherever the device has it otherwise).
 *
 * The mark is used only when the log still has transaction seq starting at
 * blk (and the journal is the same one: its uuid). Anything else (the guest
 * checkpointed past it, emptied or recreated its journal, a log that does
 * not walk to it) replays the whole log and carries nothing. A logged block
 * that lands inside the journal itself (only a hostile log does that) makes
 * the replay depend on its order over the whole log: a replay from a mark
 * refuses it (EAGAIN, the host replays the whole log), and a whole one makes
 * no mark.
 */
struct jinc {
	int on; /* a mark was sent */
	uint8_t uuid[16];
	uint32_t seq, blk;
	uint32_t ncarry;
	uint64_t *cblk;
	uint32_t *cseq;
	/* found by the replay */
	int found;           /* pass 0 met a transaction seq starting at blk */
	uint32_t found_blk;
	uint32_t end_blk;    /* where the first transaction not replayed starts */
	int used;            /* replayed from the mark */
	int next;            /* the replay's own mark is valid */
	int in_journal;      /* a logged block lands inside the journal */
	uint32_t tail_seq, end_seq;
	struct revoke wrote; /* pass 2 targets -> newest seq */
};

static int cmp_blk64(const void *a, const void *b)
{
	blk64_t x = *(const blk64_t *)a, y = *(const blk64_t *)b;
	return x < y ? -1 : x > y;
}

static int in_journal(const struct jrnl *j, uint64_t blk)
{
	uint32_t lo = 0, hi = j->nhome;
	while (lo < hi) {
		uint32_t mid = lo + (hi - lo) / 2;
		if (j->home[mid] == blk)
			return 1;
		if (j->home[mid] < blk)
			lo = mid + 1;
		else
			hi = mid;
	}
	return 0;
}

/*
 * One pass over the log starting at (start, seq), as the kernel's
 * do_one_pass (fs/jbd2/recovery.c). pass 0 finds the end, pass 1 collects
 * revokes, pass 2 writes data blocks home.
 *
 * The log ends where a block is not the next one expected (no magic, another
 * sequence, an unknown type) or at a commit block whose checksum fails: a
 * transaction the crash cut before its commit landed. Anything else (a log
 * block that cannot be read, a bad checksum inside a committed transaction,
 * a later pass ending elsewhere) fails the replay: the journal is left
 * needing recovery rather than marked clean over a partial replay.
 */
static errcode_t jpass(struct jrnl *j, int pass, uint32_t start, uint32_t seq, uint32_t *end_seq,
		       struct revoke *rv, struct lastcopy *lc, uint32_t *replayed, struct jinc *inc)
{
	uint32_t blk = start, start_seq = seq;
	if (pass == 0 && inc && inc->on && seq == inc->seq) {
		inc->found = 1;
		inc->found_blk = blk;
	}
	uint8_t *data = j->buf + j->bs;
	size_t tsz = tag_size(j->incompat);
	size_t tail = (j->incompat & JBD2_CSUM_V2V3) ? 4 : 0;
	int check_time = 0; /* a bad metadata checksum in pass 0, judged at the commit */
	uint64_t last_time = 0;
	/*
	 * Blocks this pass has walked. A valid log is shorter than one lap; a
	 * guest-written one need not be (descriptors without a commit, or a
	 * logged block that rewrites the log ahead of the replay), and nothing
	 * else would end the walk.
	 */
	uint32_t walked = 0, lap = j->last - j->first;

	for (;;) {
		if (pass > 0 && (int32_t)(seq - *end_seq) >= 0)
			break;
		if (++walked > lap)
			return jfail("journal replay: the log is longer than the journal");
		errcode_t rerr = jget(j, blk, j->buf, "journal replay: a log block is not in the journal");
		if (rerr)
			return rerr;
		if (be32(j->buf) != JBD2_MAGIC || be32(j->buf + 8) != seq)
			break;
		uint32_t type = be32(j->buf + 4);
		blk = jwrap(j, blk + 1);
		if (type == JBD2_DESCRIPTOR) {
			if (!jtail_csum_ok(j, j->buf)) {
				if (pass > 0)
					return jfail("journal replay: a descriptor block's checksum is bad");
				check_time = 1;
			}
			size_t off = 12;
			for (;;) {
				if (off + tsz > j->bs - tail)
					break;
				const uint8_t *t = j->buf + off;
				uint64_t target = be32(t);
				uint32_t flags;
				if (j->incompat & JBD2_INCOMPAT_CSUM_V3) {
					flags = be32(t + 4);
					if (j->incompat & JBD2_INCOMPAT_64BIT)
						target |= (uint64_t)be32(t + 8) << 32;
				} else {
					flags = (uint32_t)t[6] << 8 | t[7];
					if (j->incompat & JBD2_INCOMPAT_64BIT)
						target |= (uint64_t)be32(t + 8) << 32;
				}
				off += tsz;
				if (!(flags & JBD2_FLAG_SAME_UUID))
					off += 16;
				if (pass == 1) {
					/* blk: the journal block holding this copy. */
					if (in_journal(j, target))
						j->exact = 1;
					errcode_t perr = lastcopy_put(lc, target, blk);
					if (perr)
						return perr;
				}
				if (pass == 2 && !revoked(rv, target, seq)) {
					/*
					 * Every copy is read and checked, as before; only
					 * the last copy of a block is written home.
					 */
					errcode_t rerr = jget(j, blk, data, "journal replay: a logged block is not in the journal");
					if (rerr)
						return rerr;
					if (!jtag_csum_ok(j, t, data, seq))
						return jfail("journal replay: a logged block's checksum is bad");
					if (flags & JBD2_FLAG_ESCAPE)
						put_be32(data, JBD2_MAGIC);
					if (target >= ext2fs_blocks_count(fs->super))
						return jfail("journal replay: a logged block is past the end of the filesystem");
					if (inc) {
						if (in_journal(j, target)) {
							if (inc->used) {
								errmsg = "journal replay: a logged block lands inside the journal; the whole log is replayed";
								return EAGAIN;
							}
							inc->in_journal = 1;
						}
						revoke_add(&inc->wrote, target, seq);
					}
					if (j->exact || lastcopy_is(lc, target, blk)) {
						errcode_t err = io_channel_write_blk64(fs->io, target, 1, data);
						if (err)
							return err;
						jwrote(j, target);
					}
					(*replayed)++;
				}
				blk = jwrap(j, blk + 1);
				if (++walked > lap)
					return jfail("journal replay: the log is longer than the journal");
				if (flags & JBD2_FLAG_LAST_TAG)
					break;
			}
		} else if (type == JBD2_COMMIT) {
			if (pass > 0) {
				seq++;
				continue;
			}
			uint64_t t = (uint64_t)be32(j->buf + 48) << 32 | be32(j->buf + 52);
			if (check_time) {
				/* Not older than the log before it: a damaged transaction. */
				if (t >= last_time)
					return jfail("journal replay: a committed transaction has a bad checksum");
				break; /* a stale block of an older log: the end */
			}
			if (!jcommit_csum_ok(j, j->buf, data))
				break; /* the commit did not land whole: the log ends before it */
			last_time = t;
			seq++;
			/* The next transaction starts right after this commit block. */
			if (inc) {
				inc->end_blk = blk;
				if (inc->on && !inc->found && seq == inc->seq) {
					inc->found = 1;
					inc->found_blk = blk;
				}
			}
		} else if (type == JBD2_REVOKE) {
			if (pass == 2)
				continue;
			if (pass == 0 && !jtail_csum_ok(j, j->buf))
				check_time = 1;
			/*
			 * Its count is checked in the revoke pass only, which never
			 * reaches an uncommitted tail: as v6.8 does (mainline today checks it in
			 * the scan too, and refuses such a tail).
			 */
			if (pass == 1) {
				uint32_t used = be32(j->buf + 12);
				if (used > j->bs - tail)
					return jfail("journal replay: a revoke block is malformed");
				size_t rsz = (j->incompat & JBD2_INCOMPAT_64BIT) ? 8 : 4;
				for (size_t off = 16; off + rsz <= used; off += rsz) {
					uint64_t b = be32(j->buf + off);
					if (rsz == 8)
						b = b << 32 | be32(j->buf + off + 4);
					revoke_add(rv, b, seq);
				}
			}
		} else {
			break;
		}
	}
	if (pass == 0) {
		*end_seq = seq;
		if (inc && seq == start_seq)
			inc->end_blk = start; /* no transaction committed */
	}
	else if (seq != *end_seq)
		return jfail("journal replay: a later pass ended before the end of the log");
	return 0;
}

static uint16_t le16(const uint8_t *p) { return (uint16_t)(p[0] | p[1] << 8); }
static uint32_t le32(const uint8_t *p) { return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24; }

#define EXT4_FC_TAG_ADD_RANGE 1
#define EXT4_FC_TAG_DEL_RANGE 2
#define EXT4_FC_TAG_CREAT 3
#define EXT4_FC_TAG_LINK 4
#define EXT4_FC_TAG_UNLINK 5
#define EXT4_FC_TAG_INODE 6
#define EXT4_FC_TAG_PAD 7
#define EXT4_FC_TAG_TAIL 8

/* ext4_fc_value_len_isvalid */
static int fc_len_ok(uint16_t tag, int len)
{
	int isz = fs->super->s_rev_level ? fs->super->s_inode_size : 128;
	switch (tag) {
	case EXT4_FC_TAG_ADD_RANGE: return len == 16;
	case EXT4_FC_TAG_DEL_RANGE: return len == 12;
	case EXT4_FC_TAG_CREAT:
	case EXT4_FC_TAG_LINK:
	case EXT4_FC_TAG_UNLINK: return len - 8 >= 1 && len - 8 <= 255;
	case EXT4_FC_TAG_INODE: return len - 4 >= 128 && len - 4 <= isz;
	case EXT4_FC_TAG_PAD: return 1;
	case EXT4_FC_TAG_TAIL: return len >= 8;
	case EXT4_FC_TAG_HEAD: return len == 8;
	}
	return 0;
}

/*
 * What ext4's fast-commit scan (ext4_fc_replay_scan, run by the kernel after
 * the log when the journal has the fast-commit feature) finds in the area:
 * 0 when it holds nothing for end_seq, the transaction after the log; 1 when
 * it holds fast commits for end_seq that end in a valid tail; -1 when it
 * holds something for end_seq the kernel refuses (a head with no valid tail
 * behind it, fast-commit features it does not know, a block it cannot read);
 * -2 when the host failed a read (*ioerr).
 */
static int fc_scan(struct jrnl *j, uint32_t end_seq, errcode_t *ioerr)
{
	if (!(j->incompat & JBD2_INCOMPAT_FAST_COMMIT) || j->fc_first > j->fc_last)
		return 0;
	int valid = 0;    /* tags covered by a valid tail */
	uint32_t crc = 0; /* over the tags since the last tail */
	for (uint32_t b = j->fc_first; b <= j->fc_last; b++) {
		/*
		 * fc_last is s_maxlen, one past the journal: an area valid to its
		 * end fails the kernel's read there, and so the recovery. A read
		 * that failed is the host's: it goes back as itself (*ioerr).
		 */
		errcode_t rerr = jread(j, b, j->buf);
		if (rerr == EXT2_ET_BAD_BLOCK_NUM)
			return -1;
		if (rerr) {
			*ioerr = rerr;
			return -2;
		}
		const uint8_t *start = j->buf, *end = j->buf + j->bs;
		if (b == j->fc_first && le16(start) != EXT4_FC_TAG_HEAD)
			return 0;
		for (const uint8_t *cur = start; cur + 4 <= end;) {
			uint16_t tag = le16(cur), len = le16(cur + 2);
			const uint8_t *val = cur + 4;
			if (len > end - val || !fc_len_ok(tag, len))
				return valid ? 1 : -1;
			switch (tag) {
			case EXT4_FC_TAG_TAIL:
				crc = ext2fs_crc32c_le(crc, cur, 4 + 4); /* through fc_tid */
				if (le32(val) != end_seq || le32(val + 4) != crc)
					return valid ? 1 : -1;
				valid = 1;
				crc = 0;
				break;
			case EXT4_FC_TAG_HEAD:
				if (le32(val))
					return -1; /* fast-commit features: none are known */
				if (le32(val + 4) != end_seq)
					return valid ? 1 : 0;
				crc = ext2fs_crc32c_le(crc, cur, 4 + len);
				break;
			default:
				crc = ext2fs_crc32c_le(crc, cur, 4 + len);
				break;
			}
			cur = val + len;
		}
	}
	return valid ? 1 : 0;
}

/*
 * Replay the internal journal into the image and mark it clean. The log is
 * replayed as the kernel does. Fast commits are not (that is ext4's own
 * replay of inode and extent records): a journal whose fast-commit area holds
 * anything for the transaction after the log fails the replay before it
 * writes a block, retried, and its journal stays as the guest left it.
 */
static errcode_t replay_journal(uint32_t *replayed, struct jinc *inc)
{
	struct ext2_inode jinode;
	struct jrnl j = {0};
	struct revoke rv = {0};
	struct lastcopy lc = {0};
	uint8_t *sb;
	errcode_t err;
	uint32_t start, seq, end_seq = 0, dummy = 0, maxlen;

	*replayed = 0;
	if (!ext2fs_has_feature_journal(fs->super) || !fs->super->s_journal_inum)
		return 0;
	err = ext2fs_read_inode(fs, fs->super->s_journal_inum, &jinode);
	if (err)
		return err;
	j.bs = fs->blocksize;
	j.buf = malloc((size_t)j.bs * 2);
	sb = malloc(j.bs);
	if (!j.buf || !sb)
		return EXT2_ET_NO_MEMORY;
	j.total = (uint32_t)(EXT2_I_SIZE(&jinode) / j.bs);
	j.map = calloc(j.total ? j.total : 1, sizeof(blk64_t));
	if (!j.map) {
		err = EXT2_ET_NO_MEMORY;
		goto out;
	}
	err = ext2fs_block_iterate3(fs, fs->super->s_journal_inum, BLOCK_FLAG_DATA_ONLY | BLOCK_FLAG_READ_ONLY,
				    NULL, jmap_cb, &j);
	if (err)
		goto out;
	j.home = malloc((size_t)(j.total ? j.total : 1) * sizeof(blk64_t));
	if (!j.home) {
		err = EXT2_ET_NO_MEMORY;
		goto out;
	}
	for (uint32_t i = 0; i < j.total; i++)
		if (j.map[i])
			j.home[j.nhome++] = j.map[i];
	qsort(j.home, j.nhome, sizeof(blk64_t), cmp_blk64);
	/* Without the window it replays as before: slower, the same. */
	j.win = malloc((size_t)JWIN_BLOCKS * j.bs);
	err = jget(&j, 0, sb, "journal replay: the journal has no superblock");
	if (err)
		goto out;
	if (be32(sb) != JBD2_MAGIC || (be32(sb + 4) != JBD2_SB_V1 && be32(sb + 4) != JBD2_SB_V2)) {
		err = jfail("journal replay: the journal superblock has no journal magic");
		goto out;
	}
	if (be32(sb + 12) != j.bs) {
		err = jfail("journal replay: the journal's block size is not the filesystem's");
		goto out;
	}
	seq = be32(sb + 24);
	start = be32(sb + 28);
	if (inc)
		inc->tail_seq = inc->end_seq = seq;
	if (start == 0)
		goto clean; /* an empty log: no mark, nothing carried */
	/* The kernel's journal_check_superblock and journal_load_superblock. */
	maxlen = be32(sb + 16);
	j.first = be32(sb + 20);
	if (maxlen > j.total) {
		err = jfail("journal replay: the journal superblock is longer than the journal");
		goto out;
	}
	j.total = j.last = maxlen;
	j.fc_first = 1;
	j.fc_last = 0;
	if (j.first == 0 || j.first >= j.total) {
		err = jfail("journal replay: the journal's first log block is out of range");
		goto out;
	}
	if (be32(sb + 4) == JBD2_SB_V2) {
		uint32_t compat = be32(sb + 36);
		j.incompat = be32(sb + 40);
		if (be32(sb + 44) || (j.incompat & ~JBD2_KNOWN_INCOMPAT)) {
			/*
			 * What this helper can do, not what the journal is: a newer
			 * one may replay it, so it is not a named (final) refusal.
			 */
			errmsg = "journal replay: the journal has features this replay does not know";
			err = EOPNOTSUPP;
			goto out;
		}
		uint32_t num_fc = 0;
		if (j.incompat & JBD2_INCOMPAT_FAST_COMMIT)
			num_fc = be32(sb + 0x54) ? be32(sb + 0x54) : JBD2_DEFAULT_FC_BLOCKS;
		if (maxlen < JBD2_MIN_JOURNAL_BLOCKS || maxlen - JBD2_MIN_JOURNAL_BLOCKS < num_fc) {
			err = jfail("journal replay: the journal is too short");
			goto out;
		}
		if ((j.incompat & JBD2_CSUM_V2V3) == JBD2_CSUM_V2V3 ||
		    ((j.incompat & JBD2_CSUM_V2V3) && (compat & JBD2_COMPAT_CHECKSUM))) {
			err = jfail("journal replay: the journal has conflicting checksum features");
			goto out;
		}
		if (j.incompat & JBD2_CSUM_V2V3) {
			uint32_t provided = be32(sb + JBD2_SB_CSUM_OFF);
			put_be32(sb + JBD2_SB_CSUM_OFF, 0);
			uint32_t calc = ext2fs_crc32c_le(~0U, sb, JBD2_SB_SIZE);
			put_be32(sb + JBD2_SB_CSUM_OFF, provided);
			if (sb[0x50] != JBD2_CRC32C_CHKSUM || provided != calc) {
				err = jfail("journal replay: the journal superblock's checksum is bad");
				goto out;
			}
			j.csum_seed = ext2fs_crc32c_le(~0U, sb + 48, 16);
		}
		if (num_fc) {
			j.fc_last = maxlen;
			j.last = maxlen - num_fc;
			j.fc_first = j.last + 1;
		}
	}
	if (start < j.first || start >= j.last) {
		err = jfail("journal replay: the log start is out of range");
		goto out;
	}
	err = jpass(&j, 0, start, seq, &end_seq, &rv, &lc, &dummy, inc);
	if (err)
		goto out;
	/*
	 * Fast commits for end_seq are what the guest fsynced after its last
	 * full commit: acknowledged writes the log does not carry. Marking the
	 * journal clean without them would save an image missing them, so the
	 * replay fails here, before pass 2 writes anything, with the journal
	 * untouched. Not a named (final) refusal: the epoch is kept and its
	 * commit retried, never set aside or dropped. A damaged area for
	 * end_seq (fc < 0) fails the same way: the kernel refuses the whole
	 * recovery over it, and what it held cannot be told from what it lost.
	 */
	errcode_t fcerr = 0;
	int fc = fc_scan(&j, end_seq, &fcerr);
	if (fc == -2) {
		err = fcerr;
		goto out;
	}
	if (fc != 0) {
		errmsg = fc > 0 ? "journal replay: the journal holds fast commits, which this replay does not apply"
				: "journal replay: the journal's fast-commit area is damaged";
		err = EOPNOTSUPP;
		goto out;
	}
	/*
	 * A mark is used only for the same journal (v2 superblock, its uuid),
	 * 4 KiB blocks (the host's unit), and a log that still has its
	 * transaction where it says. The revokes are always collected over the
	 * whole log: they judge the carry as they judge every logged block.
	 */
	int v2 = be32(sb + 4) == JBD2_SB_V2;
	if (inc && inc->on && v2 && j.bs == 4096 && !memcmp(sb + 48, inc->uuid, 16) && inc->found &&
	    inc->found_blk == inc->blk)
		inc->used = 1;
	err = jpass(&j, 1, start, seq, &end_seq, &rv, &lc, &dummy, NULL);
	if (!err && inc && inc->used)
		err = jpass(&j, 2, inc->blk, inc->seq, &end_seq, &rv, &lc, replayed, inc);
	else if (!err)
		err = jpass(&j, 2, start, seq, &end_seq, &rv, &lc, replayed, inc);
	if (err)
		goto out;
	if (inc) {
		inc->end_seq = end_seq;
		inc->next = v2 && j.bs == 4096 && !inc->in_journal;
		if (inc->next)
			memcpy(inc->uuid, sb + 48, 16);
		/*
		 * The carry, judged as the whole replay judges each block: still in
		 * the log (at or after the tail), not revoked at its transaction,
		 * not logged again since the mark. What is not eligible is dropped
		 * (cseq = 0 marks it) and leaves the next mark.
		 */
		for (uint32_t i = 0; i < inc->ncarry; i++) {
			uint64_t b = inc->cblk[i];
			uint32_t t = inc->cseq[i];
			int ok = inc->used && b < ext2fs_blocks_count(fs->super) && (int32_t)(t - inc->tail_seq) >= 0 &&
				 (int32_t)(t - inc->seq) < 0 && !revoked(&rv, b, t) && !seqmap_has(&inc->wrote, b);
			if (!ok)
				inc->cblk[i] = UINT64_MAX;
		}
	}
	/*
	 * Mark the log empty as the kernel leaves it after recovery and a clean
	 * unmount (jbd2_journal_recover, journal_reset, jbd2_mark_journal_empty):
	 * the next transaction is end_seq + 1, s_start = 0, and the fast-commit
	 * feature cleared (ext4 sets it again at mount). Whatever the area still
	 * holds names an older transaction, which no later recovery expects.
	 */
	put_be32(sb + 24, end_seq + 1);
	put_be32(sb + 28, 0);
	if (be32(sb + 4) == JBD2_SB_V2)
		put_be32(sb + 40, j.incompat & ~JBD2_INCOMPAT_FAST_COMMIT);
	/*
	 * A checksummed journal's superblock carries a crc32c of itself: left
	 * stale, the kernel refuses the journal and the mount fails EBADMSG.
	 */
	if (j.incompat & JBD2_CSUM_V2V3) {
		put_be32(sb + JBD2_SB_CSUM_OFF, 0);
		put_be32(sb + JBD2_SB_CSUM_OFF, ext2fs_crc32c_le(~0U, sb, JBD2_SB_SIZE));
	}
	err = io_channel_write_blk64(fs->io, j.map[0], 1, sb);
	if (err)
		goto out;
clean:
	/*
	 * The replay may have rewritten the superblock itself, so clear
	 * needs_recovery on the on-disk copy rather than on fs->super.
	 */
	{
		uint8_t *blk0 = malloc(j.bs);
		struct ext2_super_block *raw;
		if (!blk0) {
			err = EXT2_ET_NO_MEMORY;
			goto out;
		}
		err = io_channel_read_blk64(fs->io, 0, 1, blk0);
		if (!err) {
			raw = (struct ext2_super_block *)(blk0 + (j.bs == 1024 ? 0 : 1024));
			if (j.bs == 1024)
				err = io_channel_read_blk64(fs->io, 1, 1, blk0);
			if (!err) {
				raw->s_feature_incompat &= ~EXT3_FEATURE_INCOMPAT_RECOVER;
				if (ext2fs_has_feature_metadata_csum(raw))
					ext2fs_superblock_csum_set(fs, raw);
				err = io_channel_write_blk64(fs->io, j.bs == 1024 ? 1 : 0, 1, blk0);
			}
		}
		free(blk0);
	}
	if (!err)
		err = io_channel_flush(fs->io);
out:
	free(j.map);
	free(j.home);
	free(j.buf);
	free(j.win);
	free(sb);
	free(rv.blk);
	free(rv.seq);
	free(lc.t.blk);
	free(lc.at);
	return err;
}

/* ------------------------------------------------------------------ */
/* statistics                                                           */

static uint64_t overhead_blocks(void)
{
	uint64_t total = 0;
	if (fs->super->s_overhead_clusters)
		return (uint64_t)fs->super->s_overhead_clusters * EXT2FS_CLUSTER_RATIO(fs);
	for (dgrp_t g = 0; g < fs->group_desc_count; g++) {
		blk64_t super = 0, old_desc = 0, new_desc = 0;
		blk_t used = 0;
		ext2fs_super_and_bgd_loc2(fs, g, &super, &old_desc, &new_desc, &used);
		total += used + 2 + fs->inode_blocks_per_group;
	}
	total += fs->super->s_first_data_block;
	if (ext2fs_has_feature_journal(fs->super) && fs->super->s_journal_inum) {
		struct ext2_inode j;
		if (ext2fs_read_inode(fs, fs->super->s_journal_inum, &j) == 0)
			total += EXT2_I_SIZE(&j) / fs->blocksize;
	}
	return total;
}

/* ------------------------------------------------------------------ */
/* commands                                                             */

enum {
	OP_OPEN = 1,
	OP_STAT = 2,
	OP_IGETN = 3,
	OP_READDIR = 4,
	OP_LOOKUP = 5,
	OP_GEOMETRY = 6,
	OP_MKDIR = 7,
	OP_CREATE = 8,
	OP_SYMLINK = 9,
	OP_MKNOD = 10,
	OP_SETATTR = 11,
	OP_REMOVE = 12,
	OP_RENAME = 13,
	OP_STATFS = 14,
	OP_FLUSH = 15,
	OP_FSCK = 16,
	OP_CLOSE = 17,
	OP_REPLAY = 18,
};

static int opened_rw;

static errcode_t need_rw(void)
{
	if (!fs)
		return EXT2_ET_INVALID_ARGUMENT;
	return opened_rw ? 0 : EXT2_ET_RO_FILSYS;
}

/*
 * Set the free totals in memory to the sums of the group descriptors' counts;
 * a session that writes flushes them. Linux changes a descriptor in the
 * transaction of the bitmap it counts, but writes the superblock's totals only
 * at a freeze or an unmount (and about once an hour) and sums them anew at
 * every mount (ext4_percpu_param_init), as e2fsck does before it checks
 * (check_if_skip). So an image taken without a freeze carries old totals, and
 * that is no damage. libext2fs only adds to the totals it read: without this
 * the old error stayed in every image built on that one, and FSCK refused it.
 * The descriptors are never put right: one that disagrees with its bitmap is
 * damage, which FSCK finds as a total that disagrees.
 */
static void count_free(void)
{
	blk64_t clusters = 0;
	ext2_ino_t inodes = 0;
	for (dgrp_t g = 0; g < fs->group_desc_count; g++) {
		clusters += ext2fs_bg_free_blocks_count(fs, g);
		inodes += ext2fs_bg_free_inodes_count(fs, g);
	}
	ext2fs_free_blocks_count_set(fs->super, EXT2FS_C2B(fs, clusters));
	fs->super->s_free_inodes_count = inodes;
}

/*
 * Whether the journal's log is empty, and the image then as complete as an
 * unmounted one. A thaw sets needs_recovery again at once, so an image cut
 * just after one (a resume and an unmount thaw too) has the flag over the
 * empty log its freeze left. The kernel recovers nothing from such a log
 * (jbd2_journal_recover), so neither does this.
 */
static int log_is_empty(void)
{
	blk64_t blk = 0;
	uint8_t *sb = malloc(fs->blocksize);
	int empty = sb && fs->super->s_journal_inum &&
		    !ext2fs_bmap2(fs, fs->super->s_journal_inum, NULL, NULL, 0, 0, NULL, &blk) && blk &&
		    !io_channel_read_blk64(fs->io, blk, 1, sb) &&
		    be32(sb) == JBD2_MAGIC && be32(sb + 28) == 0;
	free(sb);
	return empty;
}

static errcode_t cmd_open(struct in *r, struct out *o)
{
	uint8_t rw = in_u8(r);
	int flags = EXT2_FLAG_64BITS | EXT2_FLAG_SKIP_MMP;
	errcode_t err;

	if (fs)
		return EXT2_ET_INVALID_ARGUMENT;
	if (rw)
		flags |= EXT2_FLAG_RW;
	else
		flags |= EXT2_FLAG_IGNORE_CSUM_ERRORS;
	err = ext2fs_open2("image", NULL, flags, 0, 0, &img_io_manager, &fs);
	if (err) {
		fs = NULL;
		return err;
	}
	if (rw && ext2fs_has_feature_journal_needs_recovery(fs->super)) {
		if (!log_is_empty()) {
			errmsg = "image journal needs recovery";
			ext2fs_close_free(&fs);
			return EUCLEAN;
		}
		ext2fs_clear_feature_journal_needs_recovery(fs->super);
	}
	if (rw) {
		/*
		 * Like the kernel, leave the backup superblocks and descriptors
		 * alone: rewriting them on every flush would dirty one 1 MiB image
		 * block per backup group and turn a one-file commit into a dozen
		 * uploads.
		 */
		fs->flags |= EXT2_FLAG_MASTER_SB_ONLY;
		err = ext2fs_read_bitmaps(fs);
		if (err) {
			ext2fs_close_free(&fs);
			return err;
		}
	}
	count_free();
	opened_rw = rw;
	out_u64(o, ext2fs_blocks_count(fs->super));
	out_u32(o, fs->blocksize);
	out_put(o, fs->super->s_uuid, 16);
	out_u64(o, ext2fs_free_blocks_count(fs->super));
	out_u64(o, fs->super->s_inodes_count);
	out_u64(o, fs->super->s_free_inodes_count);
	out_u32(o, EXT2_INODE_SIZE(fs->super));
	return 0;
}

static errcode_t cmd_stat(struct in *r, struct out *o)
{
	size_t n;
	ext2_ino_t ino;
	char *path = in_str(r, &n);
	errcode_t err;
	if (!path)
		return EXT2_ET_INVALID_ARGUMENT;
	err = resolve(path, &ino);
	if (!err)
		err = encode_entry(o, ino, path, n);
	free(path);
	return err;
}

static errcode_t cmd_igetn(struct in *r, struct out *o)
{
	uint32_t n = in_u32(r);
	if (r->bad || n > (1u << 22))
		return EXT2_ET_INVALID_ARGUMENT;
	out_u32(o, n);
	for (uint32_t i = 0; i < n; i++) {
		uint32_t ino = in_u32(r);
		if (r->bad)
			return EXT2_ET_INVALID_ARGUMENT;
		if (ino < 1 || ino > fs->super->s_inodes_count) {
			out_u32(o, ENOENT);
			continue;
		}
		size_t mark = o->n;
		out_u32(o, 0);
		errcode_t err = encode_entry(o, ino, "", 0);
		if (err) {
			o->n = mark;
			out_u32(o, (uint32_t)to_errno(err));
		}
	}
	return 0;
}

static errcode_t cmd_readdir(struct in *r, struct out *o)
{
	uint32_t ino = in_u32(r);
	struct ext2_inode inode;
	struct kids k;
	errcode_t err;
	if (r->bad || ino < 1 || ino > fs->super->s_inodes_count)
		return EXT2_ET_INVALID_ARGUMENT;
	err = ext2fs_read_inode(fs, ino, &inode);
	if (err)
		return err;
	if (!LINUX_S_ISDIR(inode.i_mode))
		return EXT2_ET_NO_DIRECTORY;
	err = list_kids(ino, &k, 1);
	if (err)
		return err;
	out_u32(o, (uint32_t)k.n);
	for (size_t i = 0; i < k.n; i++) {
		out_u32(o, k.v[i].ino);
		out_u8(o, (uint8_t)k.v[i].ft);
		out_str(o, k.v[i].name, strlen(k.v[i].name));
	}
	kids_free(&k);
	return 0;
}

static errcode_t cmd_lookup(struct in *r, struct out *o)
{
	ext2_ino_t ino;
	char *path = in_str(r, NULL);
	errcode_t err;
	if (!path)
		return EXT2_ET_INVALID_ARGUMENT;
	err = resolve(path, &ino);
	free(path);
	if (!err)
		out_u32(o, ino);
	return err;
}

static errcode_t cmd_geometry(struct out *o)
{
	out_u32(o, fs->blocksize);
	out_u32(o, fs->super->s_inodes_per_group);
	out_u32(o, EXT2_INODE_SIZE(fs->super));
	out_u32(o, fs->inode_blocks_per_group);
	out_u32(o, fs->group_desc_count);
	for (dgrp_t g = 0; g < fs->group_desc_count; g++)
		out_u64(o, ext2fs_inode_table_loc(fs, g));
	return 0;
}

static errcode_t cmd_mkdir(struct in *r, struct out *o)
{
	size_t n;
	char *path = in_str(r, &n);
	struct attrs a;
	ext2_ino_t parent, child;
	const char *name;
	struct ext2_inode_large inode;
	errcode_t err;

	in_attrs(r, &a);
	if (!path || r->bad) {
		free(path);
		return EXT2_ET_INVALID_ARGUMENT;
	}
	err = need_rw();
	if (!err)
		err = resolve_parent(path, &parent, &name);
	if (!err)
		err = exists_in(parent, name);
	if (!err) {
		err = ext2fs_mkdir(fs, parent, 0, name);
		if (err == EXT2_ET_DIR_NO_SPACE) {
			err = ext2fs_expand_dir(fs, parent);
			if (!err)
				err = ext2fs_mkdir(fs, parent, 0, name);
		}
	}
	if (!err)
		err = ext2fs_lookup(fs, parent, name, (int)strlen(name), NULL, &child);
	if (!err)
		err = read_large(child, &inode);
	if (!err) {
		a.mode = LINUX_S_IFDIR | (a.mode & 07777);
		put_attrs(&inode, &a, 0);
		inode.i_generation = new_generation();
		err = write_large(child, &inode);
	}
	/* The dir block checksum is seeded by the generation: rewrite it. */
	if (!err && ext2fs_has_feature_metadata_csum(fs->super) && !(inode.i_flags & EXT4_INLINE_DATA_FL)) {
		char *block = NULL;
		blk64_t blk;
		err = ext2fs_new_dir_block(fs, child, parent, &block);
		if (!err)
			err = ext2fs_bmap2(fs, child, (struct ext2_inode *)&inode, NULL, 0, 0, NULL, &blk);
		if (!err)
			err = ext2fs_write_dir_block4(fs, blk, block, 0, child);
		ext2fs_free_mem(&block);
	}
	if (!err)
		err = encode_entry(o, child, path, n);
	free(path);
	return err;
}

static errcode_t cmd_create(struct in *r, struct out *o)
{
	size_t n;
	char *path = in_str(r, &n);
	struct attrs a;
	uint64_t size;
	uint32_t nruns;
	ext2_ino_t parent, ino = 0;
	const char *name;
	struct ext2_inode_large inode;
	errcode_t err;

	in_attrs(r, &a);
	size = in_u64(r);
	nruns = in_u32(r);
	if (!path || r->bad || nruns > (1u << 20)) {
		free(path);
		return EXT2_ET_INVALID_ARGUMENT;
	}
	a.mode = LINUX_S_IFREG | (a.mode & 07777);
	err = need_rw();
	if (!err)
		err = resolve_parent(path, &parent, &name);
	if (!err)
		err = exists_in(parent, name);
	if (!err)
		err = make_inode(parent, name, &a, &ino);
	if (!err)
		err = read_large(ino, &inode);
	if (!err)
		err = ext2fs_inode_size_set(fs, (struct ext2_inode *)&inode, size);
	if (!err)
		err = write_large(ino, &inode);
	/* Read every run first: a file that cannot fit fails at once with
	 * ENOSPC, instead of after the allocator has scattered it over every
	 * leftover fragment of a nearly full image, one small extent at a time
	 * (minutes for a 10 GiB file on a 10 GiB volume). */
	struct run { uint64_t lblk, nblk; uint32_t phase; } *runs = NULL;
	if (!err && nruns) {
		runs = calloc(nruns, sizeof *runs);
		if (!runs)
			err = EXT2_ET_NO_MEMORY;
	}
	uint64_t want = 0;
	for (uint32_t i = 0; !err && i < nruns; i++) {
		runs[i].lblk = in_u64(r);
		runs[i].nblk = in_u64(r);
		runs[i].phase = in_u32(r);
		if (r->bad)
			err = EXT2_ET_INVALID_ARGUMENT;
		want += runs[i].nblk;
	}
	if (!err && want > ext2fs_free_blocks_count(fs->super))
		err = EXT2_ET_BLOCK_ALLOC_FAIL;
	blk64_t hint = 0;
	for (uint32_t i = 0; !err && i < nruns; i++) {
		uint64_t lblk = runs[i].lblk, nblk = runs[i].nblk;
		uint32_t phase = runs[i].phase;
		if (nblk == 0)
			continue;
		blk64_t goal = phase == UINT32_MAX ? 0 : aligned_goal(nblk, phase, hint);
		/* ext2fs_fallocate ignores the goal when the file already has an
		 * extent to the left: it continues right after that extent's last
		 * block. Past a stretch of group metadata that lands off the 1 MiB
		 * grid, and nothing after it can share a block. So the free blocks
		 * between the left extent's end and the aligned goal are fenced off
		 * in the in-memory bitmap for the call, and released after. */
		blk64_t fence[512];
		unsigned nfence = 0;
		if (goal && lblk > 0) {
			blk64_t left = 0;
			/* The gap may span group metadata; only its free blocks are
			 * fenced: a run too short for the piece before the metadata and
			 * the part of the next run before the aligned goal, each under
			 * 1 MiB. */
			if (ext2fs_bmap2(fs, ino, NULL, NULL, 0, lblk - 1, NULL, &left) == 0 && left &&
			    goal > left + 1 && goal - (left + 1) < (1u << 16)) {
				for (blk64_t b = left + 1; b < goal && nfence < 512; b++) {
					if (!ext2fs_test_block_bitmap2(fs->block_map, b)) {
						ext2fs_mark_block_bitmap2(fs->block_map, b);
						fence[nfence++] = b;
					}
				}
			}
		}
		err = ext2fs_fallocate(fs, EXT2_FALLOCATE_FORCE_INIT, ino, NULL, goal, lblk, nblk);
		for (unsigned k = 0; k < nfence; k++)
			ext2fs_unmark_block_bitmap2(fs->block_map, fence[k]);
		if (goal)
			hint = goal + nblk;
	}
	free(runs);
	if (!err && ino) {
		/* fallocate rewrote the inode; the times must still be ours. */
		err = read_large(ino, &inode);
		if (!err) {
			set_times(&inode, a.atime, a.mtime, a.ctime);
			err = write_large(ino, &inode);
		}
	}
	if (err && ino) {
		/* Leave nothing half-made behind. */
		(void)ext2fs_unlink(fs, parent, name, ino, 0);
		(void)put_inode(ino);
	}
	if (!err)
		err = encode_entry(o, ino, path, n);
	free(path);
	return err;
}

static errcode_t cmd_symlink(struct in *r, struct out *o)
{
	size_t n;
	char *path = in_str(r, &n);
	char *target = in_str(r, NULL);
	struct attrs a;
	ext2_ino_t parent, ino;
	const char *name;
	struct ext2_inode_large inode;
	errcode_t err;

	in_attrs(r, &a);
	if (!path || !target || r->bad || !*target) {
		free(path);
		free(target);
		return EXT2_ET_INVALID_ARGUMENT;
	}
	err = need_rw();
	if (!err)
		err = resolve_parent(path, &parent, &name);
	if (!err)
		err = exists_in(parent, name);
	if (!err) {
		err = ext2fs_symlink(fs, parent, 0, name, target);
		if (err == EXT2_ET_DIR_NO_SPACE) {
			err = ext2fs_expand_dir(fs, parent);
			if (!err)
				err = ext2fs_symlink(fs, parent, 0, name, target);
		}
	}
	if (!err)
		err = ext2fs_lookup(fs, parent, name, (int)strlen(name), NULL, &ino);
	if (!err)
		err = read_large(ino, &inode);
	if (!err) {
		a.mode = LINUX_S_IFLNK | (a.mode & 07777);
		put_attrs(&inode, &a, 0);
		err = write_large(ino, &inode);
	}
	if (!err)
		err = encode_entry(o, ino, path, n);
	free(path);
	free(target);
	return err;
}

static errcode_t cmd_mknod(struct in *r, struct out *o)
{
	size_t n;
	char *path = in_str(r, &n);
	struct attrs a;
	ext2_ino_t parent, ino;
	const char *name;
	errcode_t err;

	in_attrs(r, &a);
	if (!path || r->bad) {
		free(path);
		return EXT2_ET_INVALID_ARGUMENT;
	}
	switch (a.mode & LINUX_S_IFMT) {
	case LINUX_S_IFIFO:
	case LINUX_S_IFSOCK:
	case LINUX_S_IFCHR:
	case LINUX_S_IFBLK:
		break;
	default:
		free(path);
		return EXT2_ET_INVALID_ARGUMENT;
	}
	err = need_rw();
	if (!err)
		err = resolve_parent(path, &parent, &name);
	if (!err)
		err = exists_in(parent, name);
	if (!err)
		err = make_inode(parent, name, &a, &ino);
	if (!err)
		err = encode_entry(o, ino, path, n);
	free(path);
	return err;
}

static errcode_t cmd_setattr(struct in *r, struct out *o)
{
	size_t n;
	char *path = in_str(r, &n);
	struct attrs a;
	ext2_ino_t ino;
	struct ext2_inode_large inode;
	errcode_t err;
	uint8_t set_xattrs;
	uint32_t xlen;
	const uint8_t *xblob;

	in_attrs(r, &a);
	set_xattrs = in_u8(r);
	xlen = in_u32(r);
	xblob = xlen ? in_take(r, xlen) : NULL;
	if (!path || r->bad || xlen > MAX_XATTRS || (xlen && !xblob)) {
		free(path);
		return EXT2_ET_INVALID_ARGUMENT;
	}
	err = need_rw();
	if (!err)
		err = resolve(path, &ino);
	if (!err && set_xattrs)
		err = apply_xattrs(ino, xblob, xlen);
	if (!err)
		err = read_large(ino, &inode);
	if (!err) {
		put_attrs(&inode, &a, 1);
		err = write_large(ino, &inode);
	}
	if (!err)
		err = encode_entry(o, ino, path, n);
	free(path);
	return err;
}

static errcode_t cmd_remove(struct in *r)
{
	char *path = in_str(r, NULL);
	uint8_t recursive = in_u8(r);
	ext2_ino_t parent, ino;
	const char *name;
	errcode_t err;

	if (!path || r->bad) {
		free(path);
		return EXT2_ET_INVALID_ARGUMENT;
	}
	err = need_rw();
	if (!err)
		err = resolve_parent(path, &parent, &name);
	if (!err)
		err = ext2fs_lookup(fs, parent, name, (int)strlen(name), NULL, &ino);
	if (!err)
		err = remove_at(parent, name, ino, recursive, 0);
	free(path);
	return err;
}

struct dotdot {
	ext2_ino_t to;
};

static int dotdot_cb(ext2_ino_t dir, int entry, struct ext2_dir_entry *d, int offset, int blocksize,
		     char *buf, void *priv)
{
	(void)dir;
	(void)entry;
	(void)offset;
	(void)blocksize;
	(void)buf;
	if (ext2fs_dirent_name_len(d) == 2 && d->name[0] == '.' && d->name[1] == '.') {
		d->inode = ((struct dotdot *)priv)->to;
		return DIRENT_CHANGED | DIRENT_ABORT;
	}
	return 0;
}

static errcode_t cmd_rename(struct in *r)
{
	char *src = in_str(r, NULL);
	char *dst = in_str(r, NULL);
	ext2_ino_t sparent, dparent, ino, x;
	const char *sname, *dname;
	struct ext2_inode inode;
	errcode_t err;

	if (!src || !dst || r->bad) {
		free(src);
		free(dst);
		return EXT2_ET_INVALID_ARGUMENT;
	}
	err = need_rw();
	if (!err)
		err = resolve_parent(src, &sparent, &sname);
	if (!err)
		err = ext2fs_lookup(fs, sparent, sname, (int)strlen(sname), NULL, &ino);
	if (!err)
		err = resolve_parent(dst, &dparent, &dname);
	if (!err)
		err = exists_in(dparent, dname);
	if (!err)
		err = ext2fs_read_inode(fs, ino, &inode);
	/* A dir must not move under itself. */
	if (!err && LINUX_S_ISDIR(inode.i_mode)) {
		x = dparent;
		for (int depth = 0; x != EXT2_ROOT_INO && depth < 4096; depth++) {
			struct kids k;
			if (x == ino) {
				err = EXT2_ET_INVALID_ARGUMENT;
				break;
			}
			err = list_kids(x, &k, 0);
			ext2_ino_t up = k.dotdot;
			kids_free(&k);
			if (err || !up)
				break;
			x = up;
		}
	}
	if (!err)
		err = link_expand(dparent, dname, ino, ftype_of(inode.i_mode));
	if (!err)
		err = ext2fs_unlink(fs, sparent, sname, ino, 0);
	if (!err && LINUX_S_ISDIR(inode.i_mode) && sparent != dparent) {
		struct dotdot dd = {.to = dparent};
		err = ext2fs_dir_iterate2(fs, ino, 0, NULL, dotdot_cb, &dd);
		if (!err)
			err = adjust_links(sparent, -1);
		if (!err)
			err = adjust_links(dparent, +1);
	}
	free(src);
	free(dst);
	return err;
}

static errcode_t cmd_statfs(struct out *o)
{
	out_u64(o, ext2fs_blocks_count(fs->super));
	out_u64(o, ext2fs_free_blocks_count(fs->super));
	out_u64(o, overhead_blocks());
	out_u64(o, fs->super->s_inodes_count);
	out_u64(o, fs->super->s_free_inodes_count);
	out_u32(o, EXT2_FIRST_INO(fs->super));
	out_u32(o, fs->blocksize);
	return 0;
}

static errcode_t cmd_fsck(void)
{
	struct ext2_inode root;
	/*
	 * ext2fs_check_desc marks every group's metadata in a bitmap of every
	 * block of the image, a bit array by default: 1 GiB at 32 TiB, 2 GiB at
	 * 64 TiB, on top of the block bitmap the session already holds. The
	 * host caps the helper at 2 GiB of address space (volfs.go), so from
	 * 32 TiB up the check failed with ENOMEM on a sound image. The marks
	 * are a few long runs per flex group, which a red-black tree of extents
	 * holds in kilobytes.
	 */
	int bitmap_type = fs->default_bitmap_type;
	fs->default_bitmap_type = EXT2FS_BMAP64_RBTREE;
	errcode_t err = ext2fs_check_desc(fs);
	fs->default_bitmap_type = bitmap_type;
	if (err) {
		errmsg = "group descriptors are inconsistent";
		return err;
	}
	if (!fs->block_map || !fs->inode_map) {
		err = ext2fs_read_bitmaps(fs);
		if (err)
			return err;
	}
	err = ext2fs_read_inode(fs, EXT2_ROOT_INO, &root);
	if (err)
		return err;
	if (!LINUX_S_ISDIR(root.i_mode)) {
		errmsg = "root is not a directory";
		return EUCLEAN;
	}
	blk64_t used = 0;
	err = ext2fs_count_used_clusters(fs, fs->super->s_first_data_block,
					 ext2fs_blocks_count(fs->super) - 1, &used);
	if (err)
		return err;
	/*
	 * In clusters: the count above is, and the superblock's free count is
	 * in blocks (a whole number of clusters). They differ on bigalloc
	 * images, which pt-volfs mkfs makes past 40 TiB.
	 */
	if (used + EXT2FS_B2C(fs, ext2fs_free_blocks_count(fs->super)) !=
	    EXT2FS_NUM_B2C(fs, ext2fs_blocks_count(fs->super) - fs->super->s_first_data_block)) {
		errmsg = "free block count disagrees with the bitmap";
		return EUCLEAN;
	}
	return 0;
}

/*
 * REPLAY: with no payload the reply is u32 replayed (version 2). A payload
 * asks for marks (struct jinc):
 *   u8 has_mark . [16 uuid . u32 seq . u32 blk . u32 n . n x (u64 blk . u32 seq)]
 * and the reply is
 *   u32 replayed . u8 flags (1 used the mark, 2 next mark valid) . u32 tail_seq
 *   . u32 end_seq . [16 uuid . u32 next_seq . u32 next_blk . u32 n . n x (u64 blk
 *   . u32 seq)] . u32 m . m x u64 eligible
 */
static errcode_t cmd_replay(struct in *r, struct out *o)
{
	uint32_t replayed = 0;
	errcode_t err;
	struct jinc inc = {0}, *incp = NULL;
	if (fs)
		return EXT2_ET_INVALID_ARGUMENT;
	if (r->n > 0) {
		incp = &inc;
		inc.on = in_u8(r) != 0;
		if (inc.on) {
			memcpy(inc.uuid, in_take(r, 16), 16);
			inc.seq = in_u32(r);
			inc.blk = in_u32(r);
			inc.ncarry = in_u32(r);
			if (r->bad || (uint64_t)inc.ncarry * 12 != r->n)
				return EINVAL;
			inc.cblk = malloc((size_t)(inc.ncarry ? inc.ncarry : 1) * sizeof(uint64_t));
			inc.cseq = malloc((size_t)(inc.ncarry ? inc.ncarry : 1) * sizeof(uint32_t));
			if (!inc.cblk || !inc.cseq) {
				free(inc.cblk);
				free(inc.cseq);
				return EXT2_ET_NO_MEMORY;
			}
			for (uint32_t i = 0; i < inc.ncarry; i++) {
				inc.cblk[i] = in_u64(r);
				inc.cseq[i] = in_u32(r);
			}
		}
		if (r->bad || r->n) {
			free(inc.cblk);
			free(inc.cseq);
			return EINVAL;
		}
	}
	err = ext2fs_open2("image", NULL, EXT2_FLAG_64BITS | EXT2_FLAG_SKIP_MMP | EXT2_FLAG_IGNORE_CSUM_ERRORS,
			   0, 0, &img_io_manager, &fs);
	if (err) {
		fs = NULL;
		return err;
	}
	err = replay_journal(&replayed, incp);
	/* Opened read-only: closing writes nothing back over the replay. */
	ext2fs_close_free(&fs);
	fs = NULL;
	if (!err)
		out_u32(o, replayed);
	if (!err && incp && !inc.used)
		for (uint32_t i = 0; i < inc.ncarry; i++)
			inc.cblk[i] = UINT64_MAX; /* a whole replay carries nothing over */
	if (!err && incp) {
		out_u8(o, (uint8_t)((inc.used ? 1 : 0) | (inc.next ? 2 : 0)));
		out_u32(o, inc.tail_seq);
		out_u32(o, inc.end_seq);
		uint32_t m = 0;
		for (uint32_t i = 0; i < inc.ncarry; i++)
			m += inc.cblk[i] != UINT64_MAX;
		if (inc.next) {
			out_put(o, inc.uuid, 16);
			out_u32(o, inc.end_seq);
			out_u32(o, inc.end_blk);
			out_u32(o, (uint32_t)(inc.wrote.n + m));
			for (size_t i = 0; i < inc.wrote.cap; i++)
				if (inc.wrote.blk[i]) {
					out_u64(o, inc.wrote.blk[i] - 1);
					out_u32(o, inc.wrote.seq[i]);
				}
			for (uint32_t i = 0; i < inc.ncarry; i++)
				if (inc.cblk[i] != UINT64_MAX) {
					out_u64(o, inc.cblk[i]);
					out_u32(o, inc.cseq[i]);
				}
		}
		out_u32(o, m);
		for (uint32_t i = 0; i < inc.ncarry; i++)
			if (inc.cblk[i] != UINT64_MAX)
				out_u64(o, inc.cblk[i]);
		if (o->oom)
			err = EXT2_ET_NO_MEMORY;
	}
	free(inc.cblk);
	free(inc.cseq);
	free(inc.wrote.blk);
	free(inc.wrote.seq);
	return err;
}

static int dispatch(uint8_t op, struct in *r, struct out *o)
{
	errcode_t err;
	errmsg = NULL;
	if (!fs && op != OP_OPEN && op != OP_REPLAY && op != OP_CLOSE)
		return EINVAL;
	switch (op) {
	case OP_OPEN: err = cmd_open(r, o); break;
	case OP_STAT: err = cmd_stat(r, o); break;
	case OP_IGETN: err = cmd_igetn(r, o); break;
	case OP_READDIR: err = cmd_readdir(r, o); break;
	case OP_LOOKUP: err = cmd_lookup(r, o); break;
	case OP_GEOMETRY: err = cmd_geometry(o); break;
	case OP_MKDIR: err = cmd_mkdir(r, o); break;
	case OP_CREATE: err = cmd_create(r, o); break;
	case OP_SYMLINK: err = cmd_symlink(r, o); break;
	case OP_MKNOD: err = cmd_mknod(r, o); break;
	case OP_SETATTR: err = cmd_setattr(r, o); break;
	case OP_REMOVE: err = cmd_remove(r); break;
	case OP_RENAME: err = cmd_rename(r); break;
	case OP_STATFS: err = cmd_statfs(o); break;
	case OP_FLUSH:
		err = need_rw();
		if (!err)
			err = ext2fs_flush(fs);
		if (!err)
			err = io_channel_flush(fs->io);
		break;
	case OP_FSCK: err = cmd_fsck(); break;
	case OP_REPLAY: err = cmd_replay(r, o); break;
	case OP_CLOSE:
		err = 0;
		if (fs) {
			err = ext2fs_close_free(&fs);
			fs = NULL;
		}
		break;
	default:
		return EINVAL;
	}
	if (err && !errmsg)
		errmsg = error_message(err);
	return to_errno(err);
}

static int serve(void)
{
	uint8_t *req = NULL;
	struct out o = {0};

	initialize_ext2_error_table();
	sandbox();
	for (;;) {
		uint32_t len;
		if (read_full(0, &len, 4) < 0)
			return 0;
		if (len < 1 || len > MAX_CMD)
			die("bad command frame");
		uint8_t *nreq = realloc(req, len);
		if (!nreq)
			die("oom");
		req = nreq;
		if (read_full(0, req, len) < 0)
			die("short command");
		struct in r = {.p = req + 1, .n = len - 1};
		o.n = 0;
		o.oom = 0;
		out_u32(&o, 0);
		out_u32(&o, 0);
		int e = dispatch(req[0], &r, &o);
		if (o.oom)
			e = ENOMEM;
		/* Every image write of this command lands before its reply. The
		 * flush frame's status only repeats an earlier image error, which
		 * the session's own flush reports; a dead image socket fails the
		 * command. */
		if (img_unacked) {
			errcode_t berr = img_frame(3, 0, 0, NULL, NULL);
			if (berr == EXT2_ET_SHORT_READ && !e) {
				errmsg = "image socket gone";
				e = EIO;
			}
		}
		if (e) {
			o.n = 8;
			const char *m = errmsg ? errmsg : "";
			out_str(&o, m, strlen(m) > 1024 ? 1024 : strlen(m));
		}
		uint32_t body = (uint32_t)(o.n - 4);
		int32_t ev = e;
		memcpy(o.p, &body, 4);
		memcpy(o.p + 4, &ev, 4);
		if (write_full(1, o.p, o.n) < 0)
			return 1;
		if (req[0] == OP_CLOSE && !e)
			return 0;
	}
}

/* ------------------------------------------------------------------ */
/* mkfs (canonical empty images; runs on trusted input only)            */

/*
 * The ext4 features of every volume, the same on every host whatever its
 * e2fsprogs and mke2fs.conf: "none" clears the profile's list first. These
 * are what Ubuntu 24.04's mke2fs.conf gave volumes before they were pinned.
 * The host's readers handle each one; fast_commit, inline_data, encrypt
 * and casefold, which they do not, are off.
 */
#define PT_VOLFS_FEATURES                                                  \
	"none,has_journal,ext_attr,resize_inode,dir_index,filetype,extent," \
	"64bit,flex_bg,sparse_super,large_file,huge_file,dir_nlink,"        \
	"extra_isize,metadata_csum"

static int mkfs(int argc, char **argv)
{
	const char *size = NULL, *out = NULL, *uuid = NULL;
	for (int i = 2; i + 1 < argc; i += 2) {
		if (!strcmp(argv[i], "--size"))
			size = argv[i + 1];
		else if (!strcmp(argv[i], "--out"))
			out = argv[i + 1];
		else if (!strcmp(argv[i], "--uuid"))
			uuid = argv[i + 1];
	}
	if (!size || !out) {
		fprintf(stderr, "usage: pt-volfs mkfs --size BYTES --out FILE [--uuid UUID]\n");
		return 2;
	}
	/*
	 * mke2fs falls back to its built-in profile when MKE2FS_CONFIG names no
	 * file, so neither /etc/mke2fs.conf nor the caller's environment can add
	 * a feature, a default mount option or anything else to the image.
	 * It must stay ahead of every mke2fs this function starts, a forked
	 * first attempt included: one run without it reads the host's
	 * mke2fs.conf, and the pinned features are lost without a word.
	 */
	if (setenv("MKE2FS_CONFIG", "/proc/self/pt-volfs-no-mke2fs.conf", 1) != 0) {
		perror("pt-volfs mkfs: setenv");
		return 1;
	}
	char *args[32];
	int n = 0;
	args[n++] = "mke2fs";
	args[n++] = "-q";
	args[n++] = "-F";
	args[n++] = "-t";
	args[n++] = "ext4";
	args[n++] = "-b";
	args[n++] = "4096";
	args[n++] = "-i";
	args[n++] = "16384";
	args[n++] = "-I";
	args[n++] = "256";
	args[n++] = "-m";
	args[n++] = "0";
	args[n++] = "-O";
	args[n++] = (char *)PT_VOLFS_FEATURES;
	args[n++] = "-E";
	/*
	 * The image is a fresh sparse file, so it reads as zeros already:
	 * assume_storage_prezeroed has mke2fs mark the inode tables zeroed
	 * without writing them, and the image comes out the same. Zeroing them
	 * (lazy_itable_init=0 alone) made the host allocate ~1.6% of the image
	 * (the inode tables at -i 16384) as zero extents on its scratch disk:
	 * 514 GB for a 40 TiB class, which the scratch disk did not have. An
	 * mke2fs older than 1.47.0 refuses the option and is run without it.
	 */
	int eopt = n;
	args[n++] = "lazy_itable_init=0,lazy_journal_init=0,nodiscard,root_owner=0:0,assume_storage_prezeroed=1";
	/*
	 * Past 40 TiB (the largest class made with the plain geometry, whose
	 * images stay as they are) the per-group metadata is what grows with the
	 * size: a group is 128 MiB of 4 KiB blocks, and each costs the guest's
	 * kernel ~250 bytes at mount (its descriptor and its allocator state)
	 * and the image a bitmap block every 16 groups. 10,000 TiB is 82M groups:
	 * ~20 GB of guest memory to mount, and the descriptors no longer fit in
	 * one group, so mke2fs spreads them over the whole disk (meta_bg), a
	 * block every 8 GiB. bigalloc allocates in clusters of 2^k blocks and a
	 * group is 32768 clusters: the cluster is the smallest that keeps the
	 * filesystem at 2^18 groups (as a 32 TiB one has) or fewer, so 1,000 TiB
	 * takes 128 KiB clusters and 10,000 TiB 2 MiB. sparse_super2 keeps two
	 * backup superblocks instead of one per power of 3, 5 and 7, and flex
	 * groups of 1024 put the bitmaps of 1024 groups together. A file takes
	 * a cluster of the filesystem's space at least; what is stored is still
	 * the 4 KiB blocks written.
	 */
	char cluster[32];
	unsigned long long fsblocks = strtoull(size, NULL, 10) / 4096;
	if (fsblocks > (40ULL << 40) / 4096) {
		int k = 0;
		while ((fsblocks >> 15 >> k) > (1ULL << 18) && k < 16)
			k++;
		snprintf(cluster, sizeof(cluster), "%llu", 4096ULL << k);
		args[n++] = "-O";
		args[n++] = "64bit,bigalloc,sparse_super2";
		args[n++] = "-C";
		args[n++] = cluster;
		args[n++] = "-G";
		args[n++] = "1024";
	}
	if (uuid) {
		args[n++] = "-U";
		args[n++] = (char *)uuid;
	}
	args[n++] = (char *)out;
	char blocks[32];
	snprintf(blocks, sizeof(blocks), "%lluk", strtoull(size, NULL, 10) / 1024);
	args[n++] = blocks;
	args[n] = NULL;
	int fd = open(out, O_WRONLY | O_CREAT | O_TRUNC, 0600);
	if (fd < 0 || ftruncate(fd, (off_t)strtoull(size, NULL, 10)) != 0) {
		perror("pt-volfs mkfs");
		return 1;
	}
	close(fd);
	pid_t pid = fork();
	if (pid < 0) {
		perror("pt-volfs mkfs: fork");
		return 1;
	}
	if (pid == 0) {
		int null = open("/dev/null", O_WRONLY);
		if (null >= 0)
			dup2(null, 2); /* an old mke2fs's complaint about the option */
		execvp("mke2fs", args);
		execv("/usr/sbin/mke2fs", args);
		execv("/sbin/mke2fs", args);
		_exit(127);
	}
	int status = 0;
	if (waitpid(pid, &status, 0) == pid && WIFEXITED(status) && WEXITSTATUS(status) == 0)
		return 0;
	args[eopt] = "lazy_itable_init=0,lazy_journal_init=0,nodiscard,root_owner=0:0";
	execvp("mke2fs", args);
	execv("/usr/sbin/mke2fs", args);
	execv("/sbin/mke2fs", args);
	perror("pt-volfs mkfs: exec mke2fs");
	return 1;
}

int main(int argc, char **argv)
{
	if (argc >= 2 && !strcmp(argv[1], "--version")) {
		const char *ver = "", *date = "";
		ext2fs_get_library_version(&ver, &date);
		printf("pt-volfs %s (libext2fs %s)\n", PT_VOLFS_VERSION, ver);
		return 0;
	}
	if (argc >= 2 && !strcmp(argv[1], "serve"))
		return serve();
	if (argc >= 2 && !strcmp(argv[1], "mkfs"))
		return mkfs(argc, argv);
	fprintf(stderr, "usage: pt-volfs --version | serve | mkfs --size BYTES --out FILE\n");
	return 2;
}
