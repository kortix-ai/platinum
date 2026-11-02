package main

import "os"

// Opt-in user namespace for the template wrapper's package-install chroot:
// PT_BUILD_USERNS=1 in /etc/platinum/host.env (read per build).
//
// template-from-docker.sh chroots into every template's rootfs, whatever the
// build path (image, spec, uploaded context, git), and runs the image's own
// /bin/sh and package manager there as root. With the flag the wrapper runs that
// chroot as root of a fresh user namespace mapped onto an unprivileged host
// range, in a fresh PID namespace (_chroot_sh). Unset is byte-for-byte today's
// command line. The range is provisioned by infra/scripts/ensure-build-userns.sh.
//
// `podman build` RUN steps are unchanged: they still run rootful.
const buildUsernsEnv = "PT_BUILD_USERNS"

// builderUsernsArgs is what a template-from-docker.sh argv gains: --userns when
// PT_BUILD_USERNS is 1, nothing otherwise. The agent's environment already
// carries the variable to the wrapper, but maybeSudo runs a non-root agent's
// wrapper through sudo, whose env_reset drops it; the flag survives.
func builderUsernsArgs() []string {
	if os.Getenv(buildUsernsEnv) != "1" {
		return nil
	}
	return []string{"--userns"}
}
