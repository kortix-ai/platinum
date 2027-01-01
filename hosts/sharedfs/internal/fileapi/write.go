package fileapi

// The write side: one shared-volume client (client2, the same code a host
// mount runs, without FUSE) per volume being written, opened on the first
// write and closed when idle. Its ops are a mount's ops: metad logs them
// and streams them to every live mount, so a sandbox sees a write made here
// exactly as it sees one from another sandbox. It is one writer of the
// volume for metad's admission (one client id per volume), and it runs
// without delegation leases, so nothing it writes waits in a local journal.

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/access"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/client2"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// writerCred: a writer's credential source, signed again once half its
// lifetime is gone (the client sends the new one to metad in band).
func (a *API) writerCred(vol string) func() string {
	var mu sync.Mutex
	var tok string
	var at time.Time
	return func() string {
		mu.Lock()
		defer mu.Unlock()
		if tok == "" || time.Since(at) > credTTL/2 {
			tok, at = a.mint("files-api", vol, access.RW), time.Now()
		}
		return tok
	}
}

// tmpPrefix names a file being written; it is renamed over its real name
// once complete, so no mount ever opens a half-written file.
const tmpPrefix = ".pt-put-"

type writer struct {
	c    *client2.Client // nil while opening (a.w.mu)
	refs int
	last time.Time

	ready chan struct{} // closed when the open ended: c set, or err
	err   error
}

type writers struct {
	mu       sync.Mutex
	vols     map[string]*writer
	draining map[string]bool
}

// errWritersFull: metad refused the client (the volume's writer cap).
var errWritersFull = errors.New("writers full")

// acquire returns the volume's client, opening it if needed; release it.
// The open runs on its own, outside a.w.mu: a volume whose session cannot
// be had (a metad backed up on it) answers errBusy after busyWait, leaves
// the open going for the next request, and holds up no other volume.
func (a *API) acquire(vol string) (*client2.Client, func(), error) {
	a.w.mu.Lock()
	if a.w.draining[vol] {
		a.w.mu.Unlock()
		return nil, nil, errBusy
	}
	if a.w.vols == nil {
		a.w.vols = map[string]*writer{}
	}
	w := a.w.vols[vol]
	if w != nil && w.c != nil && w.refs == 0 {
		if gone, _ := w.c.Gone(); gone { // the volume was deleted: open again (and be refused)
			w.c.Close()
			delete(a.w.vols, vol)
			w = nil
		}
	}
	if w == nil {
		w = &writer{ready: make(chan struct{})}
		a.w.vols[vol] = w
		go a.open(vol, w)
	}
	w.refs++
	a.w.mu.Unlock()
	release := func() {
		a.w.mu.Lock()
		w.refs--
		w.last = time.Now()
		a.w.mu.Unlock()
	}
	t := time.NewTimer(busyWait)
	defer t.Stop()
	select {
	case <-w.ready:
	case <-t.C:
		release()
		return nil, nil, errBusy
	}
	if w.err != nil {
		release()
		return nil, nil, w.err
	}
	return w.c, release, nil
}

// open starts vol's writer w; a failed open is forgotten (the next request
// opens again), and one dropped meanwhile is closed.
func (a *API) open(vol string, w *writer) {
	c, err := a.startWriter(vol)
	a.w.mu.Lock()
	cur := a.w.vols[vol] == w
	if err == nil && !cur {
		c.Close()
		err = errors.New("the volume's writer was dropped while opening")
	}
	if err != nil && cur {
		delete(a.w.vols, vol)
	}
	if err == nil {
		w.c = c
	}
	w.err = err
	a.w.mu.Unlock()
	close(w.ready)
}

func (a *API) startWriter(vol string) (*client2.Client, error) {
	cache := filepath.Join(a.cfg.Cache, vol)
	if err := os.MkdirAll(cache, 0o700); err != nil {
		return nil, err
	}
	cfg := client2.Config{
		Metad: a.cfg.Metad, HTTP: a.cfg.MetadHTTP, Vol: vol, Cache: cache,
		ID: "files-api/" + vol, Mountpoint: "/files-api",
		NoLeases: true, CTO: "strict", TLS: a.cfg.TLS,
	}
	if a.cfg.Keys != nil {
		cfg.Cred, cfg.CredPoll = a.writerCred(vol), credTTL/20
	}
	c, err := client2.New(cfg)
	if err != nil {
		return nil, err
	}
	if err := c.Start(); err != nil {
		c.Close()
		if strings.Contains(err.Error(), "writing mounts") {
			return nil, errWritersFull
		}
		return nil, err
	}
	return c, nil
}

// reap closes clients idle for longer than idle, and drops each one's data
// cache.
func (a *API) reap(idle time.Duration) {
	a.w.mu.Lock()
	done := map[string]*client2.Client{}
	for v, w := range a.w.vols {
		if w.c != nil && w.refs == 0 && time.Since(w.last) > idle {
			done[v] = w.c
			delete(a.w.vols, v)
		}
	}
	a.w.mu.Unlock()
	for v, c := range done {
		c.Close()
		a.dropDataCache(v)
	}
}

// dropDataCache removes a closed writer's data cache (<cache>/<vol>/data).
// The writer runs without leases, so everything it wrote is published, and
// the cache only serves reads while the writer is open. A writer's start
// throws away what an earlier one left there (client2 New), but a volume
// that is not written again kept its cache for good: the file API's cache
// grew by every byte ever written through it. Nothing is dropped while a
// writer of the volume is open or opening (the check and the rename hold
// a.w.mu, under which a new writer is registered before it starts).
func (a *API) dropDataCache(vol string) {
	dir := filepath.Join(a.cfg.Cache, vol, "data")
	old := fmt.Sprintf("%s.old.%d", dir, time.Now().UnixNano())
	a.w.mu.Lock()
	_, open := a.w.vols[vol]
	moved := !open && os.Rename(dir, old) == nil
	a.w.mu.Unlock()
	if moved {
		os.RemoveAll(old)
	}
}

func (a *API) closeWriters() {
	a.w.mu.Lock()
	defer a.w.mu.Unlock()
	for v, w := range a.w.vols {
		if w.c != nil {
			w.c.Close()
		}
		delete(a.w.vols, v)
	}
}

// errno helpers: client2 hands back metad's wire errno as a syscall.Errno,
// and its own as the platform's; accept both.
func isErr(e syscall.Errno, wireVal int, sys syscall.Errno) bool {
	return e != 0 && (int(e) == wireVal || e == sys)
}

func errnoError(e syscall.Errno, what string) error {
	switch {
	case isErr(e, wire2.ENOENT, syscall.ENOENT):
		return aerr(404, "path_not_found", what+": not found")
	case isErr(e, wire2.ENOTDIR, syscall.ENOTDIR):
		return aerr(409, "not_a_directory", what+": a parent is not a folder")
	case isErr(e, wire2.EISDIR, syscall.EISDIR):
		return aerr(409, "is_a_directory", what+": is a folder")
	case isErr(e, wire2.EEXIST, syscall.EEXIST):
		return aerr(409, "path_exists", what+": already exists")
	case isErr(e, wire2.ENOTEMPTY, syscall.ENOTEMPTY):
		return aerr(409, "not_empty", what+": the folder is not empty")
	case isErr(e, wire2.ENOSPC, syscall.ENOSPC):
		return aerr(507, "volume_full", what+": no space")
	case isErr(e, wire2.ETIMEDOUT, syscall.ETIMEDOUT):
		return aerr(503, "unavailable", what+": timed out")
	case isErr(e, wire2.EBUSY, syscall.EBUSY):
		return busyError(what + ": the volume is busy")
	}
	return aerr(502, "unavailable", fmt.Sprintf("%s: errno %d", what, int(e)))
}

// dirOf resolves the folder parts names, creating missing ones with mkdirs.
func dirOf(c *client2.Client, parts []string, mkdirs bool) (uint64, error) {
	dir := uint64(wire2.RootIno)
	for i, n := range parts {
		if hidden(n) {
			return 0, aerr(400, "bad_request", "the path names a reserved file")
		}
		in, e := c.LibLookup(dir, n)
		if isErr(e, wire2.ENOENT, syscall.ENOENT) && mkdirs {
			ino, e2 := c.LibMkdir(dir, n)
			if e2 == 0 {
				dir = ino
				continue
			}
			if !isErr(e2, wire2.EEXIST, syscall.EEXIST) {
				return 0, errnoError(e2, joinPath(parts[:i+1]))
			}
			in, e = c.LibServerLookup(dir, n)
		}
		if e != 0 {
			return 0, errnoError(e, joinPath(parts[:i+1]))
		}
		if in.Type != "d" {
			return 0, aerr(409, "not_a_directory", joinPath(parts[:i+1])+" is not a folder")
		}
		dir = in.Ino
	}
	return dir, nil
}

// putOpts: a write's conditions.
type putOpts struct {
	ModeSet bool
	// If: "" = any, "absent" = only if nothing has the name, else the
	// fingerprint (Entry.Fp) the file must still have.
	If      string
	MtimeMs int64 // 0 = now
	Mode    uint32
	Mkdirs  bool
	Size    int64 // -1 = unknown
}

func checkIf(cond string, cur *wire2.Inode, path string) error {
	switch {
	case cond == "":
		return nil
	case cond == "*":
		if cur == nil {
			return aerr(412, "precondition_failed", path+" does not exist", map[string]any{"current": nil})
		}
	case cond == "absent":
		if cur != nil {
			e := entryOf(path, cur)
			return aerr(412, "precondition_failed", path+" already exists", map[string]any{"current": e})
		}
	default:
		if cur == nil {
			return aerr(412, "precondition_failed", path+" no longer exists", map[string]any{"current": nil})
		}
		if e := entryOf(path, cur); e.Fp != cond {
			return aerr(412, "precondition_failed", path+" changed", map[string]any{"current": e})
		}
	}
	return nil
}

// put writes a whole file: into a temporary name, then renamed over the
// real one (RENAME_NOREPLACE when it must not exist), so readers see the
// old bytes or the new ones, never a part.
func (a *API) put(vol string, parts []string, body io.Reader, o putOpts) (Entry, error) {
	path := joinPath(parts)
	if len(parts) == 0 {
		return Entry{}, aerr(400, "bad_request", "the path must name a file, not the root")
	}
	name := parts[len(parts)-1]
	if hidden(name) {
		return Entry{}, aerr(400, "bad_request", "the path names a reserved file")
	}
	c, release, err := a.acquire(vol)
	if err != nil {
		return Entry{}, err
	}
	defer release()
	dir, err := dirOf(c, parts[:len(parts)-1], o.Mkdirs)
	if err != nil {
		return Entry{}, err
	}
	cur, e := c.LibServerLookup(dir, name)
	if e != 0 && !isErr(e, wire2.ENOENT, syscall.ENOENT) {
		return Entry{}, errnoError(e, path)
	}
	if e != 0 {
		cur = nil
	}
	if cur != nil && cur.Type == "d" {
		return Entry{}, aerr(409, "is_a_directory", path+" is a folder")
	}
	if err := checkIf(o.If, cur, path); err != nil {
		return Entry{}, err
	}
	mode := o.Mode
	if mode == 0 {
		mode = 0o644
	}
	// A small file under a name nothing has needs no temporary one: name,
	// bytes and attributes commit in one transaction, refused if the name
	// was taken meanwhile. The whole body is read first.
	if cur == nil && (o.If == "" || o.If == "absent") && !(o.ModeSet && o.Mode == 0) {
		head := make([]byte, wire2.InlineMax+1)
		n, rerr := io.ReadFull(body, head)
		head = head[:n]
		if (rerr == io.EOF || rerr == io.ErrUnexpectedEOF) && (o.Size < 0 || int64(n) == o.Size) {
			in, whole, e := c.LibCreateWhole(dir, name, mode, max(o.MtimeMs, 0)*1e6, head)
			if whole {
				c.LibForget(in.Ino)
				return entryOf(path, in), nil
			}
			if e != 0 && !isErr(e, wire2.EEXIST, syscall.EEXIST) {
				return Entry{}, errnoError(e, path)
			}
		}
		body = io.MultiReader(bytes.NewReader(head), body)
	}
	tmp := tmpPrefix + randHex(6) + "-" + name
	if len(tmp) > 255 {
		tmp = tmp[:255]
	}
	// a small body goes with the create and its mtime: one transaction
	ino, n, e := c.LibCreateFrom(dir, tmp, mode, max(o.MtimeMs, 0)*1e6, body)
	ok := false
	defer func() {
		if !ok && ino != 0 {
			c.LibUnlink(dir, tmp)
		}
	}()
	if e != 0 {
		return Entry{}, errnoError(e, path)
	}
	// Metad treats mode zero on create as the default. Correct it while
	// the inode is still private, before the rename publishes the file.
	if o.ModeSet && o.Mode == 0 {
		if _, errno := c.LibSetattr(ino, wire2.SetMode, 0, 0); errno != 0 {
			return Entry{}, errnoError(errno, path)
		}
	}
	if o.Size >= 0 && n != o.Size {
		return Entry{}, aerr(400, "bad_request", fmt.Sprintf("the body was %d bytes, not the %d declared", n, o.Size))
	}
	// The reply describes the version this write installs, read while the
	// inode is still private under its temporary name. The rename does not
	// change it, but once it lands another writer may replace the name and
	// free the inode before a read after it, which made a committed write
	// answer path_not_found.
	in, e := c.LibGetattr(ino)
	if e != 0 {
		return Entry{}, errnoError(e, path)
	}
	// the condition is checked in the rename's own transaction: "absent"
	// as RENAME_NOREPLACE, "*" or a fingerprint as the target's
	// precondition (IfDest), so two writers from one version cannot both
	// land
	var flags uint32
	if o.If == "absent" {
		flags = 1 // RENAME_NOREPLACE
	}
	if o.If != "" && o.If != "absent" {
		e = c.LibRenameIf(dir, tmp, dir, name, o.If)
	} else {
		e = c.LibRenameFlags(dir, tmp, dir, name, flags)
	}
	if e != 0 {
		if flags == 1 && isErr(e, wire2.EEXIST, syscall.EEXIST) {
			cur, _ := c.LibServerLookup(dir, name)
			return Entry{}, checkIf("absent", cur, path)
		}
		if flags == 0 && o.If != "" && isErr(e, wire2.ESTALE, syscall.ESTALE) {
			cur, le := c.LibServerLookup(dir, name)
			if le != 0 {
				cur = nil
			}
			if err := checkIf(o.If, cur, path); err != nil {
				return Entry{}, err
			}
			return Entry{}, aerr(412, "precondition_failed", path+" changed", map[string]any{"current": entryOf(path, cur)})
		}
		return Entry{}, errnoError(e, path)
	}
	ok = true
	c.LibForget(ino) // published: the writer's cache need not keep it
	return entryOf(path, in), nil
}

// dirAttrs: a folder's permission bits and modification time to set.
// ModeSet distinguishes 000 from an omitted mode. A converter sets them after the folder's children are written,
// since a child's create moves the folder's mtime.
type dirAttrs struct {
	ModeSet bool
	Mode    uint32
	MtimeMs int64
}

// mkdir: mkdir -p, then the attributes asked for on the last folder.
func (a *API) mkdir(vol string, parts []string, o dirAttrs) (Entry, error) {
	if len(parts) == 0 {
		return Entry{}, aerr(400, "bad_request", "the root always exists")
	}
	c, release, err := a.acquire(vol)
	if err != nil {
		return Entry{}, err
	}
	defer release()
	parent, err := dirOf(c, parts[:len(parts)-1], true)
	if err != nil {
		return Entry{}, err
	}
	name := parts[len(parts)-1]
	if hidden(name) {
		return Entry{}, aerr(400, "bad_request", "the path names a reserved file")
	}
	if _, e := c.LibMkdir(parent, name); e != 0 && !isErr(e, wire2.EEXIST, syscall.EEXIST) {
		return Entry{}, errnoError(e, joinPath(parts))
	}
	in, e := c.LibServerLookup(parent, name)
	if e != 0 {
		return Entry{}, errnoError(e, joinPath(parts))
	}
	if in.Type != "d" {
		return Entry{}, aerr(409, "path_exists", joinPath(parts)+" exists and is not a folder")
	}
	if in, err = setAttrs(c, in, o.Mode, o.MtimeMs, joinPath(parts), o.ModeSet); err != nil {
		return Entry{}, err
	}
	return entryOf(joinPath(parts), in), nil
}

// setAttrs applies a mode (permission bits) and an mtime (unix ms) when given.
func setAttrs(c *client2.Client, in *wire2.Inode, mode uint32, mtimeMs int64, path string, modeSet bool) (*wire2.Inode, error) {
	var set uint32
	if modeSet || mode != 0 {
		set |= wire2.SetMode
	}
	if mtimeMs > 0 {
		set |= wire2.SetMtime
	}
	if set == 0 {
		return in, nil
	}
	out, e := c.LibSetattr(in.Ino, set, mode, mtimeMs*1e6)
	if e != 0 {
		return nil, errnoError(e, path)
	}
	return out, nil
}

// symlink makes path a symbolic link to target, replacing a link already
// there (a file or folder there is path_exists). Missing parents are made.
func (a *API) symlink(vol string, parts []string, target string, mtimeMs int64) (Entry, error) {
	if len(parts) == 0 {
		return Entry{}, aerr(400, "bad_request", "the root is a folder")
	}
	name := parts[len(parts)-1]
	if hidden(name) {
		return Entry{}, aerr(400, "bad_request", "the path names a reserved file")
	}
	if target == "" || len(target) > 4095 {
		return Entry{}, aerr(400, "bad_request", "target must be 1 to 4095 bytes")
	}
	c, release, err := a.acquire(vol)
	if err != nil {
		return Entry{}, err
	}
	defer release()
	dir, err := dirOf(c, parts[:len(parts)-1], true)
	if err != nil {
		return Entry{}, err
	}
	path := joinPath(parts)
	if cur, e := c.LibServerLookup(dir, name); e == 0 {
		if cur.Type != "l" {
			return Entry{}, aerr(409, "path_exists", path+" exists and is not a symbolic link")
		}
		if cur.Target == target {
			if cur, err = setAttrs(c, cur, 0, mtimeMs, path, false); err != nil {
				return Entry{}, err
			}
			return entryOf(path, cur), nil
		}
		if e := c.LibUnlink(dir, name); e != 0 && !isErr(e, wire2.ENOENT, syscall.ENOENT) {
			return Entry{}, errnoError(e, path)
		}
	}
	if _, e := c.LibSymlink(dir, name, target); e != 0 {
		return Entry{}, errnoError(e, path)
	}
	in, e := c.LibServerLookup(dir, name)
	if e != 0 {
		return Entry{}, errnoError(e, path)
	}
	if in, err = setAttrs(c, in, 0, mtimeMs, path, false); err != nil {
		return Entry{}, err
	}
	return entryOf(path, in), nil
}

// setattr sets an existing entry's permission bits and/or modification
// time (zero = leave it): chmod and touch -m from a mount outside our
// hosts (clients/ptfs), which otherwise could only rewrite the whole file.
// A file's content and fingerprint do not change.
func (a *API) setattr(vol string, parts []string, mode uint32, mtimeMs int64) (Entry, error) {
	if mode == 0 && mtimeMs <= 0 {
		return Entry{}, aerr(400, "bad_request", "name mode and/or mtime_ms")
	}
	c, release, err := a.acquire(vol)
	if err != nil {
		return Entry{}, err
	}
	defer release()
	path := joinPath(parts)
	var in *wire2.Inode
	if len(parts) == 0 {
		var e syscall.Errno
		if in, e = c.LibGetattr(wire2.RootIno); e != 0 {
			return Entry{}, errnoError(e, path)
		}
	} else {
		parent, err := dirOf(c, parts[:len(parts)-1], false)
		if err != nil {
			return Entry{}, err
		}
		name := parts[len(parts)-1]
		cur, e := c.LibServerLookup(parent, name)
		if e != 0 || hidden(name) {
			if e == 0 {
				e = syscall.ENOENT
			}
			return Entry{}, errnoError(e, path)
		}
		in = cur
	}
	if in.Type == "l" && mode != 0 {
		return Entry{}, aerr(400, "bad_request", path+" is a symbolic link; a link has no mode of its own")
	}
	out, err := setAttrs(c, in, mode, mtimeMs, path, false)
	if err != nil {
		return Entry{}, err
	}
	return entryOf(path, out), nil
}

// remove deletes a file, a link or (recursive, or empty) a folder.
func (a *API) remove(vol string, parts []string, recursive bool, expected string) error {
	if len(parts) == 0 {
		return aerr(400, "bad_request", "the volume root cannot be removed")
	}
	c, release, err := a.acquire(vol)
	if err != nil {
		return err
	}
	defer release()
	parent, err := dirOf(c, parts[:len(parts)-1], false)
	if err != nil {
		return err
	}
	name := parts[len(parts)-1]
	in, e := c.LibServerLookup(parent, name)
	if e != 0 || hidden(name) {
		if e == 0 {
			e = syscall.ENOENT
		}
		return errnoError(e, joinPath(parts))
	}
	if in.Type != "d" {
		if e := c.LibUnlinkIf(parent, name, in.Ino, expected); e != 0 {
			if expected != "" && isErr(e, wire2.ESTALE, syscall.ESTALE) {
				return aerr(412, "precondition_failed", "file changed before unlink")
			}
			return errnoError(e, joinPath(parts))
		}
		return nil
	}
	if expected != "" {
		return aerr(412, "precondition_failed", "expected a file")
	}
	if recursive {
		if err := removeTree(c, in.Ino, joinPath(parts)); err != nil {
			return err
		}
	}
	if e := c.LibRmdir(parent, name); e != 0 {
		return errnoError(e, joinPath(parts))
	}
	return nil
}

func removeTree(c *client2.Client, dir uint64, path string) error {
	ents, e := c.LibReaddir(dir)
	if e != 0 {
		return errnoError(e, path)
	}
	for _, d := range ents {
		p := path + "/" + d.Name
		if d.Type == "d" {
			if err := removeTree(c, d.Ino, p); err != nil {
				return err
			}
			if e := c.LibRmdir(dir, d.Name); e != 0 && !isErr(e, wire2.ENOENT, syscall.ENOENT) {
				return errnoError(e, p)
			}
			continue
		}
		if e := c.LibUnlink(dir, d.Name); e != 0 && !isErr(e, wire2.ENOENT, syscall.ENOENT) {
			return errnoError(e, p)
		}
	}
	return nil
}

// move renames src to dst (RENAME_NOREPLACE unless overwrite), making dst's
// missing parent folders.
func (a *API) move(vol string, src, dst []string, overwrite bool) (Entry, error) {
	if len(src) == 0 || len(dst) == 0 {
		return Entry{}, aerr(400, "bad_request", "the volume root cannot be moved")
	}
	if hidden(dst[len(dst)-1]) {
		return Entry{}, aerr(400, "bad_request", "the path names a reserved file")
	}
	c, release, err := a.acquire(vol)
	if err != nil {
		return Entry{}, err
	}
	defer release()
	sp, err := dirOf(c, src[:len(src)-1], false)
	if err != nil {
		return Entry{}, err
	}
	// The destination's missing folders are made, as a block volume's move
	// and a PUT here do.
	dp, err := dirOf(c, dst[:len(dst)-1], true)
	if err != nil {
		return Entry{}, err
	}
	var flags uint32
	if !overwrite {
		flags = 1
	}
	if e := c.LibRenameFlags(sp, src[len(src)-1], dp, dst[len(dst)-1], flags); e != 0 {
		return Entry{}, errnoError(e, joinPath(dst))
	}
	in, e := c.LibServerLookup(dp, dst[len(dst)-1])
	if e != 0 {
		return Entry{}, errnoError(e, joinPath(dst))
	}
	return entryOf(joinPath(dst), in), nil
}
