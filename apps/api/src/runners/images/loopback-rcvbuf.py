#!/usr/bin/env python3
"""Loopback TCP receive buffers as on GitHub's runner (run-job.sh ci_loopback_rcvbuf).

    loopback-rcvbuf.py BYTES     attach: local TCP connections get SO_RCVBUF=BYTES
    loopback-rcvbuf.py --check BYTES   exit 1 unless a new loopback connection has it,
                                       one sized before connect() keeps its size, and
                                       one to 1.1.1.1:443 does not have it

The image's kernel (6.8) grows a receive buffer far faster than GitHub's
(6.17): a local reader that stops after reading queues 10-40 MB in its
socket where GitHub's queues about 1 MB, so a server's backpressure arrives
much later. No sysctl or route attribute bounds that for loopback alone
(a route's `window` caps the advertised window, not the queue behind it), so
this attaches a cgroup sock_ops program to the root cgroup: when a TCP
connection is established and both ends are local (127.0.0.0/8, or the same
address at both ends: ::1, the VM's own addresses), it sets SO_RCVBUF, as an
application can, which also turns autotuning off for that socket, unless
the socket's buffer is no longer tcp_rmem's default: an application that
sized it before connect()/listen() keeps its size. Every other connection,
the internet ones included, keeps autotuning up to tcp_rmem's 32 MB. The
program stays attached after this exits; running this again finds it (by
name) and attaches nothing more.

No dependencies: the program is a few BPF instructions assembled here and
loaded with the bpf(2) syscall through ctypes. Run as root.
"""
import ctypes, os, platform, socket, struct, sys

SYS_BPF = {'x86_64': 321, 'aarch64': 280}
BPF_PROG_LOAD, BPF_PROG_ATTACH, BPF_PROG_GET_FD_BY_ID, BPF_OBJ_GET_INFO_BY_FD, BPF_PROG_QUERY = 5, 8, 13, 15, 16
NAME = b'ci_lo_rcv'
BPF_PROG_TYPE_SOCK_OPS, BPF_CGROUP_SOCK_OPS, BPF_F_ALLOW_MULTI = 13, 3, 2
ACTIVE_ESTABLISHED, PASSIVE_ESTABLISHED = 4, 5
FN_SETSOCKOPT, FN_GETSOCKOPT, SOL_SOCKET, SO_RCVBUF = 49, 57, 1, 8
AF_INET, AF_INET6 = 2, 10  # Linux's, whatever this module is imported on
# struct bpf_sock_ops offsets (include/uapi/linux/bpf.h)
OP, FAMILY, REMOTE4, LOCAL4, REMOTE6, LOCAL6 = 0, 20, 24, 28, 32, 48


def program(rcvbuf: int, untouched: int = 131072) -> bytes:
    """untouched: SO_RCVBUF of a socket no one sized (tcp_rmem's default)."""
    p: list[list] = []
    labels: dict[str, int] = {}
    ins = lambda code, dst=0, src=0, off=0, imm=0: p.append([code, dst, src, off, imm])
    label = lambda name: labels.__setitem__(name, len(p))
    ins(0xbf, 6, 1)                                   # r6 = ctx
    ins(0x61, 2, 6, OP)                               # r2 = op
    ins(0x15, 2, 0, 'established', ACTIVE_ESTABLISHED)
    ins(0x55, 2, 0, 'out', PASSIVE_ESTABLISHED)
    label('established')
    ins(0x61, 2, 6, FAMILY)
    ins(0x15, 2, 0, 'v4', AF_INET)
    ins(0x55, 2, 0, 'out', AF_INET6)
    for i in range(4):                                # v6 (and v4-mapped): same address both ends
        ins(0x61, 3, 6, REMOTE6 + 4 * i)
        ins(0x61, 4, 6, LOCAL6 + 4 * i)
        ins(0x5d, 3, 4, 'out')
    ins(0x05, 0, 0, 'set')
    label('v4')                                       # same address both ends, or 127/8
    ins(0x61, 3, 6, REMOTE4)
    ins(0x61, 4, 6, LOCAL4)
    ins(0x1d, 3, 4, 'set')
    ins(0x57, 3, 0, 0, 0xff)                          # first octet (network order)
    ins(0x55, 3, 0, 'out', 127)
    label('set')                                      # unless the app already set a size:
    ins(0x62, 10, 0, -4, 0)                           # bpf_getsockopt(ctx, SOL_SOCKET, SO_RCVBUF, &v, 4)
    ins(0xbf, 1, 6)
    ins(0xb7, 2, 0, 0, SOL_SOCKET)
    ins(0xb7, 3, 0, 0, SO_RCVBUF)
    ins(0xbf, 4, 10)
    ins(0x07, 4, 0, 0, -4)
    ins(0xb7, 5, 0, 0, 4)
    ins(0x85, 0, 0, 0, FN_GETSOCKOPT)
    ins(0x55, 0, 0, 'out', 0)                         # helper failed: leave it alone
    ins(0x61, 2, 10, -4)
    ins(0x55, 2, 0, 'out', untouched)                 # set before connect()/listen(): keep it
    ins(0x62, 10, 0, -4, rcvbuf)                      # bpf_setsockopt(ctx, SOL_SOCKET, SO_RCVBUF, &v, 4)
    ins(0xbf, 1, 6)
    ins(0xb7, 2, 0, 0, SOL_SOCKET)
    ins(0xb7, 3, 0, 0, SO_RCVBUF)
    ins(0xbf, 4, 10)
    ins(0x07, 4, 0, 0, -4)
    ins(0xb7, 5, 0, 0, 4)
    ins(0x85, 0, 0, 0, FN_SETSOCKOPT)
    label('out')
    ins(0xb7, 0, 0, 0, 1)                             # return 1
    ins(0x95)
    out = b''
    for n, (code, dst, src, off, imm) in enumerate(p):
        if isinstance(off, str):
            off = labels[off] - n - 1
        out += struct.pack('<BBhi', code, dst | (src << 4), off, imm)
    return out


def bpf(cmd: int, attr: bytearray) -> int:
    libc = ctypes.CDLL(None, use_errno=True)
    # Room past attr: some commands write fields beyond the size passed
    # (BPF_PROG_QUERY's revision at offset 56).
    buf = ctypes.create_string_buffer(bytes(attr), max(len(attr), 256))
    r = libc.syscall(SYS_BPF[platform.machine()], cmd, buf, len(attr))
    attr[:] = buf.raw[:len(attr)]  # some commands answer in attr
    if r < 0:
        e = ctypes.get_errno()
        raise OSError(e, os.strerror(e))
    return r


def attached(cg: int) -> bool:
    """Our program (by name) is already attached to cgroup fd cg."""
    ids = (ctypes.c_uint32 * 64)()  # a cgroup holds at most 64 programs per attach type
    q = bytearray(40)
    struct.pack_into('<IIIIQI', q, 0, cg, BPF_CGROUP_SOCK_OPS, 0, 0, ctypes.addressof(ids), len(ids))
    try:
        bpf(BPF_PROG_QUERY, q)
    except OSError:
        return False
    for i in range(struct.unpack_from('<I', q, 24)[0]):
        try:
            fd = bpf(BPF_PROG_GET_FD_BY_ID, bytearray(struct.pack('<III', ids[i], 0, 0)))
        except OSError:
            continue  # detached meanwhile
        info = ctypes.create_string_buffer(256)
        try:
            bpf(BPF_OBJ_GET_INFO_BY_FD, bytearray(struct.pack('<IIQ', fd, len(info), ctypes.addressof(info))))
        except OSError:
            continue
        finally:
            os.close(fd)
        if info.raw[64:80].rstrip(b'\0') == NAME:  # struct bpf_prog_info.name
            return True
    return False


def attach(rcvbuf: int) -> bool:
    """False if it was attached already (a second run adds nothing)."""
    cg = os.open('/sys/fs/cgroup', os.O_RDONLY | os.O_DIRECTORY)
    if attached(cg):
        return False
    # A socket nobody sized has tcp_rmem's default; anything else was set by
    # the application before connect()/listen() and is left alone.
    untouched = int(open('/proc/sys/net/ipv4/tcp_rmem').read().split()[1])
    code = program(rcvbuf, untouched)
    insns = ctypes.create_string_buffer(code, len(code))
    lic = ctypes.create_string_buffer(b'GPL')
    log = ctypes.create_string_buffer(65536)
    attr = bytearray(128)
    struct.pack_into('<IIQQIIQ', attr, 0, BPF_PROG_TYPE_SOCK_OPS, len(code) // 8, ctypes.addressof(insns),
                     ctypes.addressof(lic), 1, len(log), ctypes.addressof(log))
    attr[48:48 + len(NAME)] = NAME
    try:
        fd = bpf(BPF_PROG_LOAD, attr)
    except OSError as e:
        sys.exit(f'loopback-rcvbuf: load failed: {e}\n{log.value.decode(errors="replace")}')
    a = bytearray(32)
    struct.pack_into('<IIII', a, 0, cg, fd, BPF_CGROUP_SOCK_OPS, BPF_F_ALLOW_MULTI)
    bpf(BPF_PROG_ATTACH, a)
    return True


def stored(size: int) -> int:
    """SO_RCVBUF as the kernel stores a setsockopt of size (doubled, within rmem_max)."""
    probe = socket.socket()
    probe.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, size)
    v = probe.getsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF)
    probe.close()
    return v


def check(rcvbuf: int) -> int:
    """Both ends of a fresh loopback connection have SO_RCVBUF=rcvbuf; a
    client that sized its buffer before connect() keeps its size; a
    connection leaving the VM keeps autotuning (skipped without egress)."""
    want, own = stored(rcvbuf), stored(4096)
    ok = True
    for fam, host in ((socket.AF_INET, '127.0.0.1'), (socket.AF_INET6, '::1')):
        try:
            l = socket.socket(fam)
            l.bind((host, 0))
        except OSError:
            continue  # no ::1 in this VM
        l.listen(2)
        c = socket.create_connection(l.getsockname()[:2])
        s, _ = l.accept()
        got = [x.getsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF) for x in (c, s)]
        print(f'loopback-rcvbuf: {host} SO_RCVBUF {got[0]} / {got[1]}, want {want}')
        ok = ok and got == [want, want]
        c2 = socket.socket(fam)
        c2.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
        c2.connect(l.getsockname()[:2])
        s2, _ = l.accept()
        mine = c2.getsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF)
        print(f'loopback-rcvbuf: {host} sized before connect: SO_RCVBUF {mine}, want {own}')
        ok = ok and mine == own
        for x in (c, s, c2, s2, l):
            x.close()
    try:
        e = socket.create_connection(('1.1.1.1', 443), timeout=5)
    except OSError as err:
        print(f'loopback-rcvbuf: 1.1.1.1:443 unreachable ({err}), external check skipped')
    else:
        ext = e.getsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF)
        e.close()
        print(f'loopback-rcvbuf: 1.1.1.1:443 SO_RCVBUF {ext}, want anything but {want}')
        ok = ok and ext != want
    return 0 if ok else 1


if __name__ == '__main__':
    args = sys.argv[1:]
    if not args or not args[-1].isdigit() or args[:-1] not in ([], ['--check']):
        sys.exit(__doc__)
    if args[0] == '--check':
        sys.exit(check(int(args[1])))
    if attach(int(args[0])):
        print(f'loopback-rcvbuf: SO_RCVBUF {args[0]} on local TCP connections')
    else:
        print('loopback-rcvbuf: already attached')
