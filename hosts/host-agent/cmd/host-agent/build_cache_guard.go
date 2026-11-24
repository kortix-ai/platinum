package main

// What the host does about links left in a build cache scope.
//
// buildah 1.33 places a cache mount at <cache dir>/<effective id> and MkdirAll's
// and bind-mounts that path, following every symlink on it
// (containerfile_guard.go's header). A RUN that mounts a cache can leave a link
// inside it, and the scope's cache dir outlives the build (build_cache.go): a
// later build of the same org whose cache lies inside that one follows the
// link out of the cache dir, to the build host's own files. The guard refuses
// that within one Containerfile; across builds it is the host's:
//
//   - sanitizeBuildCache, before podman runs, walks every effective id of the
//     file under the scope's cache dirs (and under buildah's lock tree there),
//     one component at a time without following anything, and removes a link
//     or any other non-directory where a directory belongs. A missing
//     component is left for buildah to create, as a real directory.
//   - claimBuildCache keeps the builds of one scope whose cache ids nest from
//     running at once, so another build cannot leave a link on this one's path
//     between the walk and the RUN that mounts it. Builds whose ids do not nest
//     cannot reach each other's paths and still run side by side; builds with
//     no cache mount never wait.
//
// Every build of a host gets its podman argv from this agent process
// (podmanBuildArgv), and a build left by an earlier agent is killed at start
// (buildorphan.go), so an in-process claim covers every build that can run.
//
// podman >= 5.2.5 (buildah 1.37.5) hashes the id, so no cache path lies inside
// another and this has nothing left to do.

import (
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
)

// buildCacheScopeDir is where a scope's TMPDIR is, as a base directory only
// root writes into (or, rootless, pt-builder's home, whose contents pt-builder
// owns anyway) and the components below it. buildah keeps its cache dir
// (buildah-cache-<uid>) in that TMPDIR.
func buildCacheScopeDir(rootless bool, scope string) (base string, rel []string) {
	if rootless {
		// pt-builder-podman.sh: TMPDIR=$home/tmp/s-<scope>
		return rootlessHome, []string{"tmp", "s-" + scope}
	}
	return rootfulBuildCacheBase(), []string{"s-" + scope}
}

// sanitizeBuildCache removes every symlink or other non-directory on the paths
// buildah will MkdirAll and bind-mount for ids, in each cache dir of the scope
// at base/rel: <buildah-cache-N>/<id> and <buildah-cache-N>/buildah-cache-
// lockfiles/<id>. It never follows a link (os.Root, one component at a time),
// never leaves base, and fails when a path cannot be examined or a component
// cannot be removed: the build must not run over a link it could not clear.
func sanitizeBuildCache(templateID, base string, rel []string, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	root, err := os.OpenRoot(base)
	if errors.Is(err, fs.ErrNotExist) {
		return nil // no scope has been made here yet
	}
	if err != nil {
		return err
	}
	defer root.Close()
	w := cacheWalk{templateID: templateID}
	scope, err := w.descend(root, base, rel)
	if err != nil || scope == nil {
		return err
	}
	defer scope.Close()
	scopePath := filepath.Join(append([]string{base}, rel...)...)
	d, err := scope.Open(".")
	if err != nil {
		return err
	}
	names, err := d.Readdirnames(-1)
	d.Close()
	if err != nil {
		return err
	}
	sort.Strings(names)
	for _, name := range names {
		// CacheParent: <TMPDIR>/buildah-cache-<rootless uid>.
		if !legacyBuildCacheRe.MatchString(name) {
			continue
		}
		parent, err := w.descend(scope, scopePath, []string{name})
		if err != nil {
			return err
		}
		if parent == nil {
			continue
		}
		at := filepath.Join(scopePath, name)
		for _, id := range ids {
			comps := strings.Split(id, "/")
			for _, p := range [][]string{comps, append([]string{cacheLockfileDir}, comps...)} {
				dir, err := w.descend(parent, at, p)
				if err != nil {
					parent.Close()
					return err
				}
				if dir != nil {
					dir.Close()
				}
			}
		}
		parent.Close()
	}
	return nil
}

type cacheWalk struct{ templateID string }

// descend walks comps down from r (at names it, for messages) and returns the
// last one opened as a Root, or nil when a component is missing or was removed
// here. Each component is Lstat'ed, never followed: a directory is entered
// (os.Root keeps even a link swapped in after the Lstat inside r), anything
// else is removed. The caller closes the result; r is not closed.
func (w cacheWalk) descend(r *os.Root, at string, comps []string) (*os.Root, error) {
	if len(comps) == 0 {
		return nil, errors.New("build cache: an empty path")
	}
	cur, owned := r, false
	release := func() {
		if owned {
			cur.Close()
		}
	}
	for _, c := range comps {
		if c == "" || c == "." || c == ".." || strings.ContainsRune(c, '/') {
			release()
			return nil, fmt.Errorf("build cache: %q under %s is not a plain name", c, at)
		}
		p := filepath.Join(at, c)
		fi, err := cur.Lstat(c)
		if errors.Is(err, fs.ErrNotExist) {
			release()
			return nil, nil
		}
		if err != nil {
			release()
			return nil, err
		}
		if !fi.IsDir() {
			err := cur.Remove(c)
			release()
			what := "file"
			if fi.Mode()&fs.ModeSymlink != 0 {
				what = "symlink"
			} else if t := fi.Mode().Type(); t != 0 {
				what = t.String() + " file"
			}
			switch {
			case err == nil:
				log.Printf("[build-guard] %s: removed %s, a %s on the path of a cache this build mounts", w.templateID, p, what)
			case !errors.Is(err, fs.ErrNotExist):
				return nil, fmt.Errorf("%s is a %s on the path of a cache this build mounts and could not be removed: %w", p, what, err)
			}
			return nil, nil
		}
		next, err := cur.OpenRoot(c)
		release()
		if err != nil {
			return nil, err
		}
		cur, owned, at = next, true, p
	}
	return cur, nil
}

// buildCacheClaims are, per cache scope, the builds with cache mounts that run
// or wait to, in the order they asked. A build runs once no build before it in
// its scope's list has a cache id nesting with one of its own.
var buildCacheClaims = struct {
	sync.Mutex
	cond  *sync.Cond
	scope map[string][]*cacheClaim
}{scope: map[string][]*cacheClaim{}}

func init() { buildCacheClaims.cond = sync.NewCond(&buildCacheClaims.Mutex) }

type cacheClaim struct {
	ids      []string
	unplaced bool
}

// nests reports whether one claim's caches can lie on the other's paths: an id
// of one inside an id of the other. A claim with a cache whose path is not
// known nests with every other.
func (c *cacheClaim) nests(o *cacheClaim) bool {
	if c.unplaced || o.unplaced {
		return true
	}
	for _, p := range c.ids {
		for _, q := range o.ids {
			if cacheIDInside(p, q) || cacheIDInside(q, p) {
				return true
			}
		}
	}
	return false
}

// claimBuildCache waits until no earlier build of scope that still runs or
// waits has a cache nesting with this one's, and holds the scope for this build
// until release (idempotent) is called: once podman has exited.
func claimBuildCache(templateID, scope string, scan *cfScan) (release func()) {
	c := &cacheClaim{ids: scan.ids, unplaced: scan.unplaced}
	b := &buildCacheClaims
	b.Lock()
	b.scope[scope] = append(b.scope[scope], c)
	waited := false
	for c.blocked(b.scope[scope]) {
		if !waited {
			log.Printf("[host-agent] build %s waits for a build of the same cache scope whose cache mounts nest with its own", templateID)
			waited = true
		}
		b.cond.Wait()
	}
	b.Unlock()
	if waited {
		log.Printf("[host-agent] build %s: the cache scope is free, building", templateID)
	}
	var once sync.Once
	return func() {
		once.Do(func() {
			b.Lock()
			list := b.scope[scope]
			for i, x := range list {
				if x == c {
					list = append(list[:i:i], list[i+1:]...)
					break
				}
			}
			if len(list) == 0 {
				delete(b.scope, scope)
			} else {
				b.scope[scope] = list
			}
			b.Unlock()
			b.cond.Broadcast()
		})
	}
}

// blocked reports whether a claim before c in list nests with it.
func (c *cacheClaim) blocked(list []*cacheClaim) bool {
	for _, x := range list {
		if x == c {
			return false
		}
		if x.nests(c) {
			return true
		}
	}
	return false
}
