package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"syscall"
)

// A pending record lives beside its private data file. The open file's
// lock distinguishes a crashed writer from a second, still-live mount.
// Only an authenticated writable mount of the same API and volume ID
// scans this directory. Cache eviction never touches it.
type pendingWrite struct {
	Path    string
	Options PutOpts
}

func (v *Volume) stage(localOnly bool) (*os.File, error) {
	f, err := os.CreateTemp(v.stageDir, "wb-")
	if err != nil {
		return nil, err
	}
	if localOnly {
		// AppleDouble sidecars and Finder metadata never reach the volume.
		if err = os.Remove(f.Name()); err != nil {
			f.Close()
			return nil, err
		}
		return f, nil
	}
	if err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		os.Remove(f.Name())
		f.Close()
		return nil, err
	}
	return f, nil
}

func (wb *wbuf) record(a Attr) pendingWrite {
	cond := wb.version
	if wb.newFile {
		cond = "absent"
	}
	return pendingWrite{a.Path, PutOpts{Mode: a.Mode, MtimeMs: wb.mtimeMs, Cond: cond}}
}

// NFS reports stable writes. Sync the bytes and publish their recovery
// record before returning success, including for truncate and create.
func (wb *wbuf) persist(a Attr) error {
	if err := wb.f.Sync(); err != nil {
		return err
	}
	rec := wb.record(a)
	if rec == wb.saved {
		return nil
	}
	data, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	name := wb.f.Name() + ".json"
	tmp, err := os.CreateTemp(filepath.Dir(name), ".record-")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	_, err = tmp.Write(data)
	if err == nil {
		err = tmp.Sync()
	}
	if e := tmp.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	if err = os.Rename(tmp.Name(), name); err != nil {
		return err
	}
	dir, err := os.Open(filepath.Dir(name))
	if err != nil {
		return err
	}
	defer dir.Close()
	if err = dir.Sync(); err != nil {
		return err
	}
	wb.saved = rec
	return nil
}

func (wb *wbuf) forget() {
	if wb.saved.Path != "" {
		if err := os.Remove(wb.f.Name() + ".json"); err != nil && !errors.Is(err, os.ErrNotExist) {
			logf("remove pending record: %v", err)
		}
		wb.saved = pendingWrite{}
	}
}

func (v *Volume) upload(f *os.File, size int64, rec pendingWrite) (*Written, error) {
	o := rec.Options
	if o.Cond == "" || o.Cond == "*" {
		return nil, fmt.Errorf("cannot safely replace %s without its version", rec.Path)
	}
	if size > multipartMin {
		w, err := v.api.PutMultipart(v.ctx, rec.Path, size, func(off, n int64) io.Reader { return io.NewSectionReader(f, off, n) }, o)
		if !errors.Is(err, errNoMultipart) {
			return w, err
		}
	}
	return v.api.Put(v.ctx, rec.Path, size, func() (io.Reader, error) { return io.NewSectionReader(f, 0, size), nil }, o)
}

// A stale editor must never win by retrying unconditionally. Preserve
// both versions, even if the original name has since been deleted.
func (v *Volume) save(f *os.File, size int64, rec pendingWrite, exclusive bool) (*Written, bool, error) {
	w, err := v.upload(f, size, rec)
	var ae *APIError
	if exclusive || !errors.As(err, &ae) {
		return w, false, err
	}
	if ae.Status != 412 && ae.Code != "precondition_failed" && ae.Code != "path_exists" && ae.Code != "s3_ConditionalRequestConflict" {
		return w, false, err
	}
	original := rec.Path
	base := path.Base(original)
	if len(base) > 180 {
		base = "file"
	}
	rec.Path = path.Join(path.Dir(original), base+".ptfs-conflict-"+strings.TrimPrefix(filepath.Base(f.Name()), "wb-"))
	rec.Options.Cond = "absent"
	w, err = v.upload(f, size, rec)
	if err == nil {
		logf("write conflict on %q; saved your edit as %q", original, rec.Path)
	}
	return w, true, err
}

func (v *Volume) recoverWrites() error {
	entries, err := os.ReadDir(v.stageDir)
	if err != nil {
		return err
	}
	recovered := false
	for _, e := range entries {
		if !strings.HasPrefix(e.Name(), "wb-") || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		name := filepath.Join(v.stageDir, e.Name())
		ok, err := v.replay(name)
		if err != nil {
			return fmt.Errorf("recover %s: %w", name, err)
		}
		recovered = recovered || ok
	}
	if recovered {
		return v.Refresh()
	}
	return nil
}

func (v *Volume) replay(name string) (bool, error) {
	f, err := os.OpenFile(strings.TrimSuffix(name, ".json"), os.O_RDWR|syscall.O_NOFOLLOW, 0)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer f.Close()
	if err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); errors.Is(err, syscall.EWOULDBLOCK) {
		return false, nil
	} else if err != nil {
		return false, err
	}
	data, err := os.ReadFile(name)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var rec pendingWrite
	if err = json.Unmarshal(data, &rec); err != nil {
		return false, err
	}
	if rec.Path == "/" || rec.Path != cleanPath(rec.Path) {
		return false, fmt.Errorf("invalid recovery path")
	}
	st, err := f.Stat()
	if err != nil {
		return false, err
	}
	if _, _, err = v.save(f, st.Size(), rec, false); err != nil {
		return false, err
	}
	if err = os.Remove(name); err != nil {
		return false, err
	}
	logf("recovered pending write for %q", rec.Path)
	return true, os.Remove(f.Name())
}
