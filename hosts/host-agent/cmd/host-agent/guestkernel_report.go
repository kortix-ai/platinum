package main

import (
	"os"
	"sync"
	"time"
)

// The guest kernel this host boots VMs with, reported to the control plane on
// register and on every heartbeat (hosts.guest_kernel).
//
// A template's rootfs carries the modules of exactly one guest kernel — the
// builder's staged vmlinux — so it only boots on a host staging the same one.
// Templates are chunked to S3 and shared across hosts, and hosts installed from
// one control plane can stage different guest kernels (the installer falls back
// to each host's own kernel). Rig 2026-10-14: a template built on a 6.8.0-100
// host was placed on a 6.8.0-88 host and never reached vsock-ready. With this
// report the control plane places a template only where its kernel matches.
//
// Read from the image itself, the same authority the self-test and the build
// guard use (guestKverFromVmlinux). Cached on the file's size+mtime, so a
// re-staged vmlinux is picked up by the next beat without re-reading 66 MB
// every 5 s. "" when the image is missing or unreadable: the control plane
// treats an absent report as unknown, never as a match for anything specific.
var guestKernelCache struct {
	sync.Mutex
	size  int64
	mtime time.Time
	kver  string
}

func reportedGuestKernel() string {
	return guestKernelAt(canonicalKernelPath())
}

func guestKernelAt(path string) string {
	fi, err := os.Stat(path)
	if err != nil || !fi.Mode().IsRegular() {
		return ""
	}
	c := &guestKernelCache
	c.Lock()
	defer c.Unlock()
	if c.kver != "" && c.size == fi.Size() && c.mtime.Equal(fi.ModTime()) {
		return c.kver
	}
	kver, err := guestKverFromVmlinux(path)
	if err != nil {
		c.kver = ""
		return ""
	}
	c.size, c.mtime, c.kver = fi.Size(), fi.ModTime(), kver
	return kver
}
