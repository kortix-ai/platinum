package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// LM1 (security review 2026-10-22). Before the fix the context and git builds
// joined the tenant's `dockerfile` onto the context directory with no check, and
// podman (root) opened whatever that named. Reproduced on a Dev host: a
// `-f <ctx>/../../<root-only file>` was parsed ("no FROM statement found"), a
// missing path answered "no such file or directory" (an existence oracle), and
// a `Dockerfile` symlink shipped inside the context behaved the same.

// buildTree lays out a context dir with a sibling "outside" dir holding a file
// the build must never open, plus the symlinks a tarball or repo can carry.
func buildTree(t *testing.T) (ctx, outsideFile string) {
	t.Helper()
	base := t.TempDir()
	ctx = filepath.Join(base, "ctx")
	outside := filepath.Join(base, "outside")
	for _, d := range []string{ctx, outside, filepath.Join(ctx, "docker"), filepath.Join(ctx, "apps", "web")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	outsideFile = filepath.Join(outside, "host-file")
	write := func(p, s string) {
		if err := os.WriteFile(p, []byte(s), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(outsideFile, "FROM scratch\nRUN <<EOF\nhost content\nEOF\n")
	write(filepath.Join(ctx, "Dockerfile"), "FROM scratch\n")
	write(filepath.Join(ctx, "docker", "Dockerfile.prod"), "FROM scratch\n")
	link := func(target, name string) {
		if err := os.Symlink(target, filepath.Join(ctx, name)); err != nil {
			t.Fatal(err)
		}
	}
	link(outsideFile, "Dockerfile.link")               // file symlink out of the context
	link(outside, "outdir")                            // dir symlink out of the context
	link("docker/Dockerfile.prod", "Dockerfile.inner") // symlink that stays inside: fine
	link("apps", "pkgs")                               // dir symlink that stays inside: fine
	return ctx, outsideFile
}

func TestResolveBuildPathKeepsLegitDockerfiles(t *testing.T) {
	ctx, _ := buildTree(t)
	real, err := filepath.EvalSymlinks(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for rel, want := range map[string]string{
		"Dockerfile":                "Dockerfile",
		"./Dockerfile":              "Dockerfile",
		"docker/Dockerfile.prod":    "docker/Dockerfile.prod",
		"docker/../Dockerfile":      "Dockerfile",
		"Dockerfile.inner":          "docker/Dockerfile.prod",
		"apps/web/../../Dockerfile": "Dockerfile",          // monorepo subdir reaching the repo root
		"apps/web/Dockerfile":       "apps/web/Dockerfile", // missing: the git build falls back to nixpacks
		"pkgs/web/Dockerfile":       "apps/web/Dockerfile",
		"no/such/dir/Dockerfile":    "no/such/dir/Dockerfile",
	} {
		got, err := resolveBuildPath(ctx, rel, "dockerfile")
		if err != nil {
			t.Errorf("%q: refused a path inside the context: %v", rel, err)
			continue
		}
		if got != filepath.Join(real, want) {
			t.Errorf("%q: resolved to %q, want %q", rel, got, filepath.Join(real, want))
		}
	}
}

func TestResolveBuildPathRefusesEscapes(t *testing.T) {
	ctx, outsideFile := buildTree(t)
	for _, rel := range []string{
		"../outside/host-file",
		"../../../../../../etc/passwd",
		"docker/../../outside/host-file",
		"/etc/passwd",
		outsideFile,
		"Dockerfile.link",  // symlink to a host file
		"outdir/host-file", // through a symlinked directory
		"outdir/missing",   // missing leaf behind an escaping directory
		"..",
		"Dockerfile\x00.txt",
	} {
		if got, err := resolveBuildPath(ctx, rel, "dockerfile"); err == nil {
			t.Errorf("%q: accepted, resolved to %q — it must stay inside the build context", rel, got)
		}
	}
}

func TestResolveBuildPathGuardsSubdirThroughSymlinks(t *testing.T) {
	ctx, _ := buildTree(t)
	if _, err := resolveBuildPath(ctx, "outdir", "subdir"); err == nil {
		t.Fatal("a committed symlink to a directory outside the repo passed the subdir guard")
	}
	if got, err := resolveBuildPath(ctx, "apps/web", "subdir"); err != nil || !strings.HasSuffix(got, filepath.Join("apps", "web")) {
		t.Fatalf("legit subdir: got %q, %v", got, err)
	}
}

// The guard only helps if every site that hands a Dockerfile to podman or to
// expandHeredocs uses its result. A new build path that goes back to joining
// the raw field reopens LM1 on that path only.
func TestBuildSitesUseResolvedDockerfile(t *testing.T) {
	src, err := os.ReadFile("templates.go")
	if err != nil {
		t.Fatal(err)
	}
	text := string(src)
	for _, raw := range []string{"filepath.Join(ctxDir, df)", "filepath.Join(appDir, df)"} {
		if strings.Contains(text, raw) {
			t.Errorf("templates.go joins the tenant's dockerfile without resolveBuildPath: %s", raw)
		}
	}
	if n := strings.Count(text, `resolveBuildPath(`); n < 3 {
		t.Errorf("want the context dockerfile, git subdir and git dockerfile resolved (3 sites), found %d", n)
	}
}
