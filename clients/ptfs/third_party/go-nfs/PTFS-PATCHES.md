# go-nfs v0.0.4, as clients/ptfs uses it

A copy of github.com/willscott/go-nfs v0.0.4 (Apache-2.0, LICENSE), wired in
by the `replace` in clients/ptfs/go.mod. Tests and examples are left out.

Changed here:

- `conn.go` `serve`: the requests of one connection are handled
  concurrently (up to 16), each frame read into memory first. Upstream
  handles them one at a time, and an NFS client sends every call on one
  connection, so one slow call (a request to the API that takes seconds)
  stopped every other on the mount, and a read could never overlap
  another.
