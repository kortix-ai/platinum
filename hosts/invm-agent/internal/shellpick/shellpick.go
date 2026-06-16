// Package shellpick resolves which shell binary a terminal (PTY) session should
// launch. It lives in its own package (no vsock/pty deps) so the selection logic
// — the heart of the "terminal survives a deleted /bin" fix — can be unit-tested
// on any platform; the invm-agent main package is Linux-only and can't run tests
// on a dev laptop.
package shellpick

import (
	"os"
	"os/exec"
)

// DefaultNames / DefaultAbsPaths are what the agent uses in production.
// On merged-usr images /bin is a symlink to /usr/bin, so `rm -rf /bin` removes
// the symlink while the real shell survives at /usr/bin — hence /usr/bin is
// tried before /bin in the absolute-path fallback.
var (
	DefaultNames    = []string{"bash", "sh"}
	DefaultAbsPaths = []string{"/usr/bin/bash", "/bin/bash", "/usr/bin/sh", "/bin/sh"}
)

// Resolve returns the path to a usable login shell. It first resolves each name
// via $PATH (so /usr/bin/bash is found even when the /bin symlink is gone), then
// falls back to the explicit absolute paths in order. If nothing resolves it
// returns the last absPath as a last-resort (the caller's exec will surface the
// ENOENT, matching the historical behaviour). Panics only if both slices empty.
func Resolve(names, absPaths []string) string {
	for _, name := range names {
		if p, err := exec.LookPath(name); err == nil {
			return p
		}
	}
	for _, p := range absPaths {
		if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
			return p
		}
	}
	if len(absPaths) > 0 {
		return absPaths[len(absPaths)-1]
	}
	return "/bin/sh"
}
