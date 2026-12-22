//go:build !linux

package main

import (
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
)

func openInJail(jailDir, rel string, flags uint64, mode uint32) (*os.File, error) {
	p := filepath.Join(jailDir, rel)
	if fi, err := os.Lstat(p); err == nil && fi.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("jailfs: %s is a symlink", rel)
	}
	return os.OpenFile(p, int(flags), os.FileMode(mode))
}

func openRegularInJail(jailDir, rel string, flags uint64, mode uint32) (*os.File, error) {
	f, err := openInJail(jailDir, rel, flags, mode)
	if err != nil {
		return nil, err
	}
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() {
		f.Close()
		return nil, fmt.Errorf("jailfs: %s is not a regular file", rel)
	}
	return f, nil
}

func verifyRegularInJail(jailDir, rel string) error {
	fi, err := os.Lstat(filepath.Join(jailDir, rel))
	if err != nil {
		return err
	}
	if !fi.Mode().IsRegular() {
		return fmt.Errorf("jailfs: %s is not a regular file", rel)
	}
	return nil
}

func writeFileInJail(jailDir, rel string, data []byte, perm uint32) error {
	f, err := openRegularInJail(jailDir, rel, uint64(os.O_CREATE|os.O_WRONLY|os.O_TRUNC), perm)
	if err != nil {
		return err
	}
	if len(data) > 0 {
		if _, err := f.Write(data); err != nil {
			f.Close()
			return err
		}
	}
	return f.Close()
}

func readFileInJailCapped(jailDir, rel string, maxBytes int64) ([]byte, error) {
	f, err := openRegularInJail(jailDir, rel, uint64(os.O_RDONLY), 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, maxBytes))
}

func truncateRegularInJail(jailDir, rel string, size int64) error {
	f, err := openRegularInJail(jailDir, rel, uint64(os.O_WRONLY), 0)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Truncate(size)
}

func verifySocketInJail(jailDir, name string) error {
	fi, err := os.Lstat(filepath.Join(jailDir, name))
	if err != nil {
		return err
	}
	if fi.Mode()&os.ModeSocket == 0 {
		return fmt.Errorf("jailfs: %s is not a socket", name)
	}
	return nil
}

func fchownChmodSocketInJail(jailDir, name string, gid int, mode uint32) error {
	if err := verifySocketInJail(jailDir, name); err != nil {
		return err
	}
	p := filepath.Join(jailDir, name)
	if err := os.Chown(p, -1, gid); err != nil {
		return err
	}
	return os.Chmod(p, os.FileMode(mode))
}

func verifyUnixPeerUID(_ net.Conn, _ int) error { return nil }
