module github.com/kortix-ai/platinum/hosts/invm-agent

go 1.26.0

toolchain go1.26.10

require (
	github.com/creack/pty v1.1.21
	// socket + x/sys are DIRECT deps since the agent_upgrade handover: the
	// inherited vsock listener has to be re-wrapped from a raw fd (socket.New),
	// and the fd itself is identified with SO_DOMAIN/SO_ACCEPTCONN and
	// re-flagged with fcntl (x/sys/unix). Both were already in the build as
	// transitive deps of mdlayher/vsock — same versions, no new code pulled in.
	github.com/mdlayher/socket v0.4.1
	github.com/mdlayher/vsock v1.2.1
	golang.org/x/sys v0.49.0
)

require (
	golang.org/x/net v0.62.0 // indirect
	golang.org/x/sync v0.24.0 // indirect
)
