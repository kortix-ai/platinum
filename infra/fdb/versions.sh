# shellcheck shell=bash disable=SC2034 # sourced by infra/fdb/lib.sh; the variables are its interface
# FoundationDB release every metad box and the pt-sharedfs fdb build use.
# One version everywhere: the server and client packages on the boxes, and the
# libfdb_c and headers pt-sharedfs is built against (hosts/sharedfs, -tags fdb,
# fdb.APIVersion(730) in internal/metad/kv_fdb.go), which the build takes from
# the same clients package the boxes install. (The release's separate
# fdb-headers tarball is not enough: it lacks fdb_c_types.h.)
#
# 7.3.81: the newest 7.3 release in the official 7.3 release notes
# (documentation/sphinx/source/release-notes/release-notes-730.rst on
# release-7.3: "Same as 7.3.80 release with AVX enabled"). Over 7.3.79, the
# release the lab cluster was benchmarked on, 7.3.80 fixes a GRV proxy queue
# leak when tag throttling is enforced on the GRV proxies (the default) and
# turns 7.3.78's data distribution admission control off by default. GitHub
# flags every 7.3 release page from 7.3.72 on pre-release except 7.3.77 (read
# 2026-11-29). The AVX build needs AVX on the boxes (EPYC 8124P has it).
# Each sha256 is the asset digest GitHub reports, and equals the sum of our
# own download (2026-11-29). 7.3.81 itself has not been benchmarked: run the
# lab bench on it before the cutover (runbook, Bring-up).
# To bump: change FDB_VERSION and every sum, run infra/test/fdb-scripts.test.sh,
# upgrade the cluster first (docs/internal/sharedfs-fdb-runbook.md, Upgrade),
# then ship the rebuilt metad.
FDB_VERSION=7.3.81
FDB_RELEASE_URL=https://github.com/apple/foundationdb/releases/download/7.3.81
FDB_CLIENTS_DEB=foundationdb-clients_7.3.81-1_amd64.deb
FDB_CLIENTS_DEB_SHA256=28bb8291c6b32647d1149286cd2b6b5204360833a42e39e7799d80be57cbfa87
FDB_SERVER_DEB=foundationdb-server_7.3.81-1_amd64.deb
FDB_SERVER_DEB_SHA256=232370c0be6c185c8a2c3225f61a56d7fe37c7bb9a197f94a23ee0dda6820ef4
