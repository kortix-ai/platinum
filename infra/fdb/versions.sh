# shellcheck shell=bash disable=SC2034 # sourced by infra/fdb/lib.sh; the variables are its interface
# FoundationDB release every metad box and the pt-sharedfs fdb build use.
# One version everywhere: the server and client packages on the boxes, and the
# libfdb_c and headers pt-sharedfs is built against (hosts/sharedfs, -tags fdb,
# fdb.APIVersion(730) in internal/metad/kv_fdb.go), which the build takes from
# the same clients package the boxes install. (The release's separate
# fdb-headers tarball is not enough: it lacks fdb_c_types.h.)
#
# 7.3.79: the release the lab cluster was benchmarked on. It is listed in the
# official 7.3 release notes (documentation/sphinx/source/release-notes/
# release-notes-730.rst: "Same as 7.3.78 release with AVX enabled"), though
# GitHub flags its release page pre-release (of 7.3.72-7.3.81 only 7.3.77 is
# not; read 2026-11-29). Each sha256 is the asset digest GitHub reports,
# and equals the sum the lab checked on its own download.
# To bump: change FDB_VERSION and every sum, run infra/test/fdb-scripts.test.sh,
# upgrade the cluster first (docs/internal/sharedfs-fdb-runbook.md, Upgrade),
# then ship the rebuilt metad.
FDB_VERSION=7.3.79
FDB_RELEASE_URL=https://github.com/apple/foundationdb/releases/download/7.3.79
FDB_CLIENTS_DEB=foundationdb-clients_7.3.79-1_amd64.deb
FDB_CLIENTS_DEB_SHA256=52cc22565c42e7eb60c08f395a0626483735c311be0d80b7c035ac8e328e2fff
FDB_SERVER_DEB=foundationdb-server_7.3.79-1_amd64.deb
FDB_SERVER_DEB_SHA256=f85a4126a76919a4dd6194e69bc29200d0d4fa3d7b5261e7eb91c090b7fdba55
