package main

// A finished build step belongs to its cache scope (build_cache.go).
//
// podman finds a finished step again by the text of the steps up to it. Each stage of
// a Containerfile starts with a line that names the build's scope, so builds of that
// scope find its steps again.
//
// The steps a base image brings itself (ONBUILD) run before that line, so a build on
// such an image, or on one that is not in the store yet, looks no step up (--no-cache).
//
// podman takes a step from any image in the store, also from one a build pulled. So the
// line does not hold the scope's name, which can be worked out elsewhere, but
// stepScopeID: that name under a key only this host has. An owner who sees their own
// learns nothing about another's. It is cut from build logs, and a template is made of
// an image's files, without its labels.
//
// A LABEL, because it runs nothing, no step sees it, and it works on scratch. An ARG
// or ENV would be in the environment of every RUN.

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
)

const stepScopeLabel = "dev.platinum.build-cache-scope"

// stepScopeKeyFile is beside the host's API key, in a directory of root's. Without the
// file the next build makes another, and every scope starts cold.
var stepScopeKeyFile = func() string { return filepath.Join(filepath.Dir(hostKeyFile), "build-step-key") }

const stepScopeKeyBytes = 32

func stepScopeID(scope string) (string, error) {
	key, err := stepScopeKey()
	if err != nil {
		return "", err
	}
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(scope))
	return hex.EncodeToString(mac.Sum(nil)), nil
}

func stepScopeKey() ([]byte, error) {
	path := stepScopeKeyFile()
	key, err := readRegularNoFollow(path, stepScopeKeyBytes+1)
	if errors.Is(err, os.ErrNotExist) {
		if err = makeStepScopeKey(path); err == nil {
			key, err = readRegularNoFollow(path, stepScopeKeyBytes+1)
		}
	}
	if err != nil {
		return nil, fmt.Errorf("the host's build step key: %w", err)
	}
	if len(key) != stepScopeKeyBytes {
		return nil, fmt.Errorf("the host's build step key %s has %d bytes, want %d", path, len(key), stepScopeKeyBytes)
	}
	return key, nil
}

// makeStepScopeKey puts a whole key at path or none. Of two builds that make one, the
// first wins.
func makeStepScopeKey(path string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	key := make([]byte, stepScopeKeyBytes)
	if _, err := rand.Read(key); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".build-step-key-") // 0600
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(key)
	if err := errors.Join(err, f.Sync(), f.Close()); err != nil {
		return err
	}
	if err := os.Link(f.Name(), path); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	return nil
}

// scopedContainerfile writes a copy of the Containerfile the guard has just read,
// with the scope's lines, and returns its path and what the original holds. work is
// the build's own directory. The original stays as it is: a COPY can take it.
func scopedContainerfile(work, path, scope string) (scoped, src string, err error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return "", "", err
	}
	id, err := stepScopeID(scope)
	if err != nil {
		return "", "", err
	}
	out, err := withStepScope(string(b), id)
	if err != nil {
		return "", "", err
	}
	dir, err := os.MkdirTemp(work, "scoped-")
	if err != nil {
		return "", "", err
	}
	scoped = filepath.Join(dir, filepath.Base(path))
	// podman looks for these two beside the file it builds. A link, so that it reads
	// what it did before, as the same user; one that leads nowhere is not there.
	for _, ignore := range []string{".containerignore", ".dockerignore"} {
		if err := os.Symlink(path+ignore, scoped+ignore); err != nil {
			return "", "", err
		}
	}
	return scoped, string(b), os.WriteFile(scoped, []byte(out), 0o644)
}

// withStepScope is src with the line of the scope with this ID after every FROM and every other line
// as it was: one instruction a line, as withBuildEnv writes, could make a long
// continued RUN longer than the parser reads.
func withStepScope(src, id string) (string, error) {
	label := "LABEL " + stepScopeLabel + "=" + id
	ins, _ := containerfileInstructions(src)
	lines := strings.SplitAfter(src, "\n")
	var b strings.Builder
	var want []string
	next := 0 // the first line not written yet
	for _, in := range ins {
		want = append(want, in.text)
		if !isFrom(in.text) {
			continue
		}
		want = append(want, label)
		if in.open { // the file ends in its continuation, which would take the line in
			b.WriteString(strings.Join(lines[next:in.line-1], "") + in.text + "\n" + label + "\n")
			next = len(lines)
			continue
		}
		b.WriteString(strings.Join(lines[next:in.last], ""))
		if !strings.HasSuffix(lines[in.last-1], "\n") {
			b.WriteString("\n")
		}
		b.WriteString(label + "\n")
		next = in.last
	}
	b.WriteString(strings.Join(lines[next:], ""))

	// podman reads it as the guard read src, and the scope's lines.
	var got []string
	ins, _ = containerfileInstructions(b.String())
	for _, in := range ins {
		got = append(got, in.text)
	}
	if !slices.Equal(got, want) {
		return "", errors.New("the cache scope cannot be written after a FROM of this Containerfile")
	}
	return b.String(), nil
}

func isFrom(instruction string) bool {
	return strings.EqualFold(instructionWSRe.Split(strings.TrimSpace(instruction), 2)[0], "FROM")
}

// inspectBase is inspectBaseReal, a seam for tests.
var inspectBase = inspectBaseReal

// stepsAreScoped reports whether every step of the build comes after a line of the
// scope: each image it starts from is in the store and has no ONBUILD.
func stepsAreScoped(src string, podman []string) bool {
	refs, ok := baseImages(src)
	for _, ref := range refs {
		ok = ok && inspectBase(podman, ref)
	}
	return ok
}

// baseImages is the images the build starts from, without the stages of the file
// itself and those podman skips; false when one is not known here.
func baseImages(src string) (refs []string, ok bool) {
	ins, escape := containerfileInstructions(src)
	vars := collectVars(ins, escape)
	if vars.dynamicLine != 0 {
		return nil, false
	}
	i := -1
	for at, in := range ins {
		if !isFrom(in.text) {
			continue
		}
		i++
		if stageSkipped(vars.stages, i, ins[at+1:]) {
			continue
		}
		_, flags := splitBuilderFlags(instructionWSRe.Split(strings.TrimSpace(in.text)+" ", 2)[1])
		for w, world := range cfWorlds {
			if world["BUILDARCH"] != runtime.GOARCH {
				continue
			}
			for _, flag := range flags {
				platform, isPlatform := strings.CutPrefix(flag, "--platform=")
				if p := vars.fromImage(platform, w); !isPlatform || p != world["BUILDPLATFORM"] {
					return nil, false
				}
			}
			ref := vars.fromImage(vars.stages[i].image, w)
			if vars.stages[i].parent[w] < 0 && ref != "scratch" && !slices.Contains(refs, ref) {
				refs = append(refs, ref)
			}
		}
	}
	return refs, true
}

// stageSkipped: podman builds a stage only when the last one needs it. This says so
// only of a stage nothing after it can name.
func stageSkipped(stages []cfStage, i int, after []cfInstruction) bool {
	name := stages[i].name
	if i == len(stages)-1 || name != "" && name == stages[len(stages)-1].name {
		return false
	}
	for _, in := range after {
		text := strings.ToLower(in.text)
		if name != "" && strings.Contains(text, name) ||
			strings.Contains(text, "from") && (strings.Contains(text, strconv.Itoa(i)) || strings.ContainsAny(text, "$'\"\\`")) {
			return false
		}
	}
	return true
}

// inspectBaseReal reports whether ref is in the store, is the image podman build takes,
// and has no ONBUILD. podman inspect does not say the last. The image's config does,
// and its ID is that file's digest, so nothing else is taken for it.
func inspectBaseReal(podman []string, ref string) bool {
	cmd := lowPrioBuildCommand(maybeSudo(append(slices.Clone(podman), "image", "inspect", "--format",
		`{{.Id}} {{.Architecture}} {{index .GraphDriver.Data "UpperDir"}}`, "--", ref))...)
	out, err := cmd.Output()
	f := strings.Fields(string(out))
	if err != nil || len(f) != 3 || f[1] != runtime.GOARCH {
		return false
	}
	store := filepath.Dir(filepath.Dir(filepath.Dir(f[2]))) // <store>/overlay/<layer>/diff
	b, err := readRegularNoFollow(filepath.Join(store, "overlay-images", f[0],
		"="+base64.StdEncoding.EncodeToString([]byte("sha256:"+f[0]))), 16<<20)
	if err != nil || fmt.Sprintf("%x", sha256.Sum256(b)) != f[0] {
		return false
	}
	var image struct{ Config struct{ OnBuild []string } }
	return json.Unmarshal(b, &image) == nil && len(image.Config.OnBuild) == 0
}
