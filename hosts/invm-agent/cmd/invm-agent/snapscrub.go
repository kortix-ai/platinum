package main

// The secret scrub prep_snapshot runs before the host copies the disk. A
// snapshot is disk-only, so a scrub has to reach every place on the disk the
// secret was written, not only the one a reader would think of first.
//
// Giga check snapshot.deep.scrub_flags_keep_secrets_out_of_clones, dev
// 2026-10-16: after `scrub_env` and `clear_ssh_keys`, a clone still had the env
// secret in /etc/pt-env (and so in its own exec env, which pt-init exports from
// that file at boot) and still had ~/.ssh/id_ed25519.

import (
	"bufio"
	"bytes"
	"io"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

// scrubCap is the agent_info tag of an agent whose scrub_env and
// clear_ssh_keys do what this file says. The host refuses a scrubbed snapshot
// of a guest without it: an older agent's scrub leaves the secret in place.
const scrubCap = "snap.scrub2"

// scrubRoot prefixes every path the scrub touches: "" in the guest, a fake
// root in tests.
var scrubRoot = ""

// envScrubFiles are the KEY=VALUE files a create-time env var is written to:
// /etc/pt-env by the host before boot (and again on every env update), and
// /etc/environment, which pt-init and pt-apply-env copy it to.
var envScrubFiles = []string{"/etc/pt-env", "/etc/environment"}

// s6EnvDir is s6-overlay's envdir, one file per variable, written by
// pt-apply-env. It is on the disk unless /run is a tmpfs.
const s6EnvDir = "/run/s6/container_environment"

// scrubEnvOnDisk drops every assignment of keys from the env files under root
// ("" in the guest), and their s6 envdir entries when those are on disk.
func scrubEnvOnDisk(root string, keys []string) error {
	drop := map[string]bool{}
	for _, k := range keys {
		if k = strings.TrimSpace(k); k != "" && !strings.ContainsAny(k, "=/\x00") {
			drop[k] = true
		}
	}
	if len(drop) == 0 {
		return nil
	}
	var firstErr error
	note := func(err error) {
		if err != nil && firstErr == nil {
			firstErr = err
		}
	}
	for _, p := range envScrubFiles {
		note(filterEnvFile(filepath.Join(root, p), drop))
	}
	dir := filepath.Join(root, s6EnvDir)
	var st unix.Statfs_t
	if unix.Statfs(dir, &st) == nil && st.Type != unix.TMPFS_MAGIC {
		for k := range drop {
			if err := os.Remove(filepath.Join(dir, k)); err != nil && !os.IsNotExist(err) {
				note(err)
			}
		}
	}
	return firstErr
}

// filterEnvFile rewrites path without the lines that assign a dropped key,
// keeping its mode. An absent file has nothing to scrub. The rewrite is a
// rename, so a reader never sees half a file.
func filterEnvFile(path string, drop map[string]bool) error {
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	lines := strings.SplitAfter(string(raw), "\n")
	kept := make([]string, 0, len(lines))
	changed := false
	for _, l := range lines {
		assign := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(l), "export "))
		if i := strings.IndexByte(assign, '='); i > 0 && drop[strings.TrimSpace(assign[:i])] {
			changed = true
			continue
		}
		kept = append(kept, l)
	}
	if !changed {
		return nil
	}
	st, err := os.Stat(path)
	if err != nil {
		return err
	}
	return replaceFileContents(path, []byte(strings.Join(kept, "")), st.Mode().Perm())
}

func replaceFileContents(path string, data []byte, mode os.FileMode) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".scrub-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Chmod(mode); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

// clearSSHKeysOnDisk empties every user's authorized_keys and removes their
// private keys: the id_* files ssh-keygen writes, and any other file in .ssh
// that holds a PEM or OpenSSH private key (a deploy key named after its repo).
// Public keys, known_hosts and config stay. The users are root, everyone in
// /etc/passwd with a real home, and every directory in /home.
func clearSSHKeysOnDisk(root string) error {
	var firstErr error
	note := func(err error) {
		if err != nil && !os.IsNotExist(err) && firstErr == nil {
			firstErr = err
		}
	}
	for _, home := range sshHomes(root) {
		dir := filepath.Join(home, ".ssh")
		ents, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, e := range ents {
			p := filepath.Join(dir, e.Name())
			if !e.Type().IsRegular() {
				continue
			}
			switch name := e.Name(); {
			case name == "authorized_keys" || name == "authorized_keys2":
				note(os.Truncate(p, 0))
			case strings.HasSuffix(name, ".pub"):
			case strings.HasPrefix(name, "id_") || holdsPrivateKey(p):
				note(os.Remove(p))
			}
		}
	}
	return firstErr
}

// sshHomes lists, under root, the home directories whose .ssh a scrub clears.
func sshHomes(root string) []string {
	seen := map[string]bool{}
	var out []string
	add := func(h string) {
		h = filepath.Clean(h)
		if h == "/" || h == "." || seen[h] {
			return
		}
		seen[h] = true
		out = append(out, filepath.Join(root, h))
	}
	add("/root")
	if f, err := os.Open(filepath.Join(root, "/etc/passwd")); err == nil {
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			if fields := strings.Split(sc.Text(), ":"); len(fields) >= 6 && strings.HasPrefix(fields[5], "/") {
				add(fields[5])
			}
		}
		f.Close()
	}
	if ents, err := os.ReadDir(filepath.Join(root, "/home")); err == nil {
		for _, e := range ents {
			if e.IsDir() {
				add("/home/" + e.Name())
			}
		}
	}
	return out
}

// holdsPrivateKey reads the head of a small file for a private-key armour line.
func holdsPrivateKey(p string) bool {
	f, err := os.Open(p)
	if err != nil {
		return false
	}
	defer f.Close()
	head, _ := io.ReadAll(io.LimitReader(f, 64<<10))
	return bytes.Contains(head, []byte("PRIVATE KEY-----"))
}
