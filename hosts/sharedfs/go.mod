module github.com/kortix-ai/platinum/hosts/sharedfs

go 1.26.0

require (
	github.com/apple/foundationdb/bindings/go v0.0.0-20250221231555-5140696da2df
	github.com/hanwen/go-fuse/v2 v2.12.1
	github.com/jackc/pgx/v5 v5.7.1
	github.com/klauspost/compress v1.18.0
	github.com/kortix-ai/platinum/hosts/volfmt v0.0.0
	golang.org/x/sys v0.28.0
)

require (
	github.com/jackc/pgpassfile v1.0.0 // indirect
	github.com/jackc/pgservicefile v0.0.0-20240606120523-5a60cdf6a761 // indirect
	github.com/jackc/puddle/v2 v2.2.2 // indirect
	golang.org/x/crypto v0.27.0 // indirect
	golang.org/x/sync v0.10.0 // indirect
	golang.org/x/text v0.18.0 // indirect
)

// client2 needs node adoption, fd swaps and change hooks that upstream
// go-fuse does not have yet; the patched copy lives in third_party.
replace github.com/hanwen/go-fuse/v2 => ./third_party/go-fuse

// volume format 2 (shared with the block volumes) lives beside this module.
replace github.com/kortix-ai/platinum/hosts/volfmt => ../volfmt
