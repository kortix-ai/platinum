module github.com/kortix-ai/platinum/hosts/host-agent

go 1.26.0

toolchain go1.26.10

require (
	github.com/getsentry/sentry-go v0.31.1
	// go-fuse serves the FUSE protocol for internal/nodefs (node share) over
	// a vsock seqpacket fd. v2.11.0 for its "/dev/fd/N" server mode; it
	// needs x/sys >= v0.28.0, hence that bump.
	github.com/hanwen/go-fuse/v2 v2.11.0
	github.com/klauspost/compress v1.18.7
	github.com/minio/minio-go/v7 v7.0.66
	golang.org/x/crypto v0.58.0
	golang.org/x/sys v0.49.0
)

require (
	github.com/dustin/go-humanize v1.0.1 // indirect
	github.com/google/uuid v1.5.0 // indirect
	github.com/json-iterator/go v1.1.12 // indirect
	github.com/klauspost/cpuid/v2 v2.2.6 // indirect
	github.com/minio/md5-simd v1.1.2 // indirect
	github.com/minio/sha256-simd v1.0.1 // indirect
	github.com/modern-go/concurrent v0.0.0-20180306012644-bacd9c7ef1dd // indirect
	github.com/modern-go/reflect2 v1.0.2 // indirect
	github.com/rs/xid v1.5.0 // indirect
	github.com/sirupsen/logrus v1.9.3 // indirect
	golang.org/x/net v0.62.0
	golang.org/x/text v0.43.0 // indirect
	gopkg.in/ini.v1 v1.67.0 // indirect
)

require (
	github.com/google/nftables v0.3.0
	github.com/mdlayher/netlink v1.7.3-0.20250113171957-fbb4dce95f42
)

require (
	github.com/godbus/dbus/v5 v5.1.0 // indirect
	github.com/google/go-cmp v0.6.0 // indirect
	github.com/mdlayher/socket v0.5.0 // indirect
	golang.org/x/sync v0.24.0 // indirect
)
