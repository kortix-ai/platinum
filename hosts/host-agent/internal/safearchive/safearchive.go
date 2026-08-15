// Package safearchive extracts the small set of tar entry types Platinum needs
// without allowing an archive to write outside its destination. Callers must
// extract into a private staging directory; this package rejects archive-created
// symlink ancestors, hardlink escapes, device nodes, FIFOs, and expansion bombs.
package safearchive

import (
	"archive/tar"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/klauspost/compress/zstd"
)

type Limits struct {
	MaxEntries       int64
	MaxExpandedBytes int64
}

func DefaultLimits() Limits {
	return Limits{MaxEntries: 1_000_000, MaxExpandedBytes: 64 << 30}
}

func ExtractTarGzip(src io.Reader, destination string, limits Limits) error {
	gz, err := gzip.NewReader(src)
	if err != nil {
		return fmt.Errorf("open gzip stream: %w", err)
	}
	defer gz.Close()
	return ExtractTar(gz, destination, limits)
}

func ExtractTarZstd(src io.Reader, destination string, limits Limits) error {
	decoder, err := zstd.NewReader(src)
	if err != nil {
		return fmt.Errorf("open zstd stream: %w", err)
	}
	defer decoder.Close()
	return ExtractTar(decoder, destination, limits)
}

type pendingHardlink struct {
	name   string
	target string
	mode   os.FileMode
}

func ExtractTar(src io.Reader, destination string, limits Limits) error {
	if limits.MaxEntries <= 0 || limits.MaxExpandedBytes <= 0 {
		return errors.New("archive extraction limits must be positive")
	}
	root, err := prepareRoot(destination)
	if err != nil {
		return err
	}

	tr := tar.NewReader(src)
	var entries, expanded int64
	var hardlinks []pendingHardlink
	for {
		h, nextErr := tr.Next()
		if errors.Is(nextErr, io.EOF) {
			break
		}
		if nextErr != nil {
			return fmt.Errorf("read tar header: %w", nextErr)
		}
		entries++
		if entries > limits.MaxEntries {
			return fmt.Errorf("archive entry count exceeds limit %d", limits.MaxEntries)
		}
		name, pathErr := safeArchivePath(h.Name)
		if pathErr != nil {
			return pathErr
		}
		if name == "." {
			continue
		}
		full := filepath.Join(root, filepath.FromSlash(name))
		if err := ensureParents(root, filepath.Dir(full)); err != nil {
			return fmt.Errorf("prepare %q: %w", h.Name, err)
		}

		mode := os.FileMode(h.Mode) & 0o777
		switch h.Typeflag {
		case tar.TypeDir:
			if err := makeDirectory(full, mode); err != nil {
				return fmt.Errorf("create directory %q: %w", h.Name, err)
			}
		case tar.TypeReg, tar.TypeRegA:
			if h.Size < 0 || h.Size > limits.MaxExpandedBytes-expanded {
				return fmt.Errorf("archive expanded size exceeds limit %d", limits.MaxExpandedBytes)
			}
			expanded += h.Size
			if err := writeRegular(full, mode, h.Size, tr); err != nil {
				return fmt.Errorf("extract %q: %w", h.Name, err)
			}
		case tar.TypeSymlink:
			if _, err := safeSymlinkTarget(name, h.Linkname); err != nil {
				return fmt.Errorf("unsafe symlink %q: %w", h.Name, err)
			}
			if err := os.Symlink(h.Linkname, full); err != nil {
				return fmt.Errorf("create symlink %q: %w", h.Name, err)
			}
		case tar.TypeLink:
			target, err := safeArchivePath(h.Linkname)
			if err != nil || target == "." {
				return fmt.Errorf("unsafe hardlink %q target %q", h.Name, h.Linkname)
			}
			hardlinks = append(hardlinks, pendingHardlink{name: name, target: target, mode: mode})
		case tar.TypeXGlobalHeader, tar.TypeXHeader:
			// archive/tar normally consumes PAX headers internally. Accepting them
			// here is harmless and keeps this defensive for alternate readers.
			continue
		default:
			return fmt.Errorf("archive entry %q has unsupported type %d", h.Name, h.Typeflag)
		}
	}

	for _, link := range hardlinks {
		full := filepath.Join(root, filepath.FromSlash(link.name))
		target := filepath.Join(root, filepath.FromSlash(link.target))
		if err := ensureParents(root, filepath.Dir(full)); err != nil {
			return fmt.Errorf("prepare hardlink %q: %w", link.name, err)
		}
		if err := requireRegularWithoutSymlink(root, target); err != nil {
			return fmt.Errorf("unsafe hardlink %q: %w", link.name, err)
		}
		if err := os.Link(target, full); err != nil {
			return fmt.Errorf("create hardlink %q: %w", link.name, err)
		}
		_ = os.Chmod(full, link.mode)
	}
	return nil
}

func prepareRoot(destination string) (string, error) {
	abs, err := filepath.Abs(destination)
	if err != nil {
		return "", fmt.Errorf("resolve archive destination: %w", err)
	}
	if info, statErr := os.Lstat(abs); statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return "", fmt.Errorf("archive destination must be a real directory")
		}
	} else if !os.IsNotExist(statErr) {
		return "", fmt.Errorf("inspect archive destination: %w", statErr)
	} else if err := os.MkdirAll(abs, 0o700); err != nil {
		return "", fmt.Errorf("create archive destination: %w", err)
	}
	return filepath.Clean(abs), nil
}

func safeArchivePath(name string) (string, error) {
	if name == "" || strings.ContainsRune(name, '\x00') || strings.ContainsRune(name, '\\') || path.IsAbs(name) {
		return "", fmt.Errorf("unsafe archive path %q", name)
	}
	clean := path.Clean(name)
	if clean == ".." || strings.HasPrefix(clean, "../") {
		return "", fmt.Errorf("unsafe archive path %q", name)
	}
	return clean, nil
}

func safeSymlinkTarget(name, target string) (string, error) {
	if target == "" || strings.ContainsRune(target, '\x00') || strings.ContainsRune(target, '\\') || path.IsAbs(target) {
		return "", fmt.Errorf("invalid target %q", target)
	}
	resolved := path.Clean(path.Join(path.Dir(name), target))
	if resolved == ".." || strings.HasPrefix(resolved, "../") {
		return "", fmt.Errorf("target %q escapes destination", target)
	}
	return resolved, nil
}

func ensureParents(root, parent string) error {
	rel, err := filepath.Rel(root, parent)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return errors.New("parent escapes destination")
	}
	cur := root
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		if part == "" || part == "." {
			continue
		}
		cur = filepath.Join(cur, part)
		info, statErr := os.Lstat(cur)
		if os.IsNotExist(statErr) {
			if err := os.Mkdir(cur, 0o755); err != nil {
				return err
			}
			continue
		}
		if statErr != nil {
			return statErr
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("ancestor %q is not a real directory", cur)
		}
	}
	return nil
}

func makeDirectory(full string, mode os.FileMode) error {
	info, err := os.Lstat(full)
	if os.IsNotExist(err) {
		return os.Mkdir(full, mode)
	}
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return errors.New("path already exists and is not a real directory")
	}
	return os.Chmod(full, mode)
}

func writeRegular(full string, mode os.FileMode, size int64, src io.Reader) error {
	f, err := os.OpenFile(full, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	ok := false
	defer func() {
		_ = f.Close()
		if !ok {
			_ = os.Remove(full)
		}
	}()
	n, err := io.CopyN(f, src, size)
	if err != nil || n != size {
		return fmt.Errorf("copy %d bytes: wrote %d: %w", size, n, err)
	}
	if err := f.Sync(); err != nil {
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	ok = true
	return nil
}

func requireRegularWithoutSymlink(root, full string) error {
	if err := ensureParents(root, filepath.Dir(full)); err != nil {
		return err
	}
	info, err := os.Lstat(full)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return errors.New("target is not a regular file")
	}
	return nil
}
