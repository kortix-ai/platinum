package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"
)

// chIdentity names the installed cloud-hypervisor binary: its upstream release
// version (what `--version` and vmm.ping report, e.g. "52.0.0") and its sha256.
// Every Platinum build of one upstream release reports the same version, so the
// sha256 is what tells two builds apart (infra/ch/ch.pin pins it).
type chIdentity struct {
	Version string `json:"version"`
	SHA256  string `json:"sha256"`
}

var (
	chIdentityMu    sync.Mutex
	chIdentityKey   [3]int64
	chIdentityCache chIdentity
)

// installedCHIdentity reports the binary at chBinary now. deploy-hosts renames a
// new build over the path without restarting the agent first, and the manual
// copy runbook never restarts it, so the answer is keyed by the file's inode,
// size and mtime rather than computed once per process.
func installedCHIdentity() chIdentity {
	st, err := os.Stat(chBinary)
	if err != nil {
		return chIdentity{}
	}
	var ino int64
	if sys, ok := st.Sys().(*syscall.Stat_t); ok {
		ino = int64(sys.Ino)
	}
	key := [3]int64{ino, st.Size(), st.ModTime().UnixNano()}
	chIdentityMu.Lock()
	defer chIdentityMu.Unlock()
	if key == chIdentityKey && chIdentityCache.SHA256 != "" {
		return chIdentityCache
	}
	id := chIdentity{Version: chBinaryVersion(chBinary)}
	if f, err := os.Open(chBinary); err == nil {
		h := sha256.New()
		if _, err := io.Copy(h, f); err == nil {
			id.SHA256 = hex.EncodeToString(h.Sum(nil))
		}
		f.Close()
	}
	chIdentityKey, chIdentityCache = key, id
	return id
}

// chBinaryVersion runs `<bin> --version` ("cloud-hypervisor v52.0.0") and
// returns the bare version ("52.0.0"), the same form vmm.ping reports.
func chBinaryVersion(bin string) string {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, bin, "--version").Output()
	if err != nil {
		return ""
	}
	return normalizeCHVersion(string(out))
}

func normalizeCHVersion(s string) string {
	f := strings.Fields(strings.TrimSpace(s))
	if len(f) == 0 {
		return ""
	}
	return strings.TrimPrefix(f[len(f)-1], "v")
}

// runningCHVersion asks a live VMM which release it is. A VM launched before a
// CH roll keeps running the old binary, so the installed file says nothing
// about the process that is about to write a memory snapshot.
func runningCHVersion(apiSock string) string {
	out, err := chRemoteCtx(apiSock, 5*time.Second, "ping")
	if err != nil {
		return ""
	}
	var ping struct {
		Version      string `json:"version"`
		BuildVersion string `json:"build_version"`
	}
	if json.Unmarshal(out, &ping) != nil {
		return ""
	}
	if ping.Version != "" {
		return normalizeCHVersion(ping.Version)
	}
	return normalizeCHVersion(ping.BuildVersion)
}

// chSnapshotIncompatible reports whether a memory snapshot written by CH
// release snapVersion must not be handed to the installed CH. CH snapshots
// carry no version of their own and are not guaranteed to restore across
// releases; a mismatch can fail after the image is consumed or restore a
// corrupt guest. Snapshots from before this field existed (empty) were all
// written by the release the fleet has run since, so they restore as before.
func chSnapshotIncompatible(snapVersion, installedVersion string) bool {
	return snapVersion != "" && installedVersion != "" && snapVersion != installedVersion
}
