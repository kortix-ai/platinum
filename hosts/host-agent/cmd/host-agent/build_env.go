package main

// Build variables: what an app's build gets in its environment, without the
// image keeping it.
//
// `podman build --build-arg` is the obvious way and the wrong one here. Buildah
// writes every build arg a RUN could see into that step's history entry
// ("|1 TOKEN=… /bin/sh -c …"), which is in the image config for whoever gets
// the image; a build arg is only visible in a stage that declares it; and the
// Containerfile guard (containerfile_guard.go) decides what a cache id can be
// on the fact that this host passes none.
//
// So the variables go in one file, mounted as a build secret into each RUN step
// and sourced before its command. A secret mount is never part of a layer. The
// command also carries a fingerprint of the variables, keyed by the control
// plane so it says nothing about them: buildah caches a step by its text, and a
// secret's content is not in it, so without the fingerprint a changed variable
// would be answered from the cache with the old one.
//
// What it does not reach: FROM, ENV, COPY and ARG lines (nothing runs there),
// and a RUN in the exec form (["prog", "arg"]), which has no shell to source
// with. The build log says when a step was passed over.

import (
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"unicode"
)

const (
	buildEnvSecretID = "pt-build-env"
	buildEnvTarget   = "/run/secrets/pt-build-env"
	// imagebuilder reads the file with a bufio.Scanner, which gives up on a line
	// of 64 KiB. A continued RUN is written back as one line.
	buildEnvMaxLine = 60 * 1024
)

var (
	buildEnvName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
	buildEnvKey  = regexp.MustCompile(`^[0-9a-f]{16,64}$`)
)

// buildEnv is a build's variables as the command carries them.
type buildEnv struct {
	Vars map[string]string
	// Key changes whenever a variable does (the control plane's keyed hash).
	Key string
	// Secrets names the ones the app marked secret.
	Secrets []string
}

// names is every variable's, in order, or an error for one no shell can export.
func (env buildEnv) names() ([]string, error) {
	names := slices.Sorted(maps.Keys(env.Vars))
	for _, k := range names {
		if !buildEnvName.MatchString(k) {
			return nil, fmt.Errorf("build variable %q is not a name a shell can export", k)
		}
	}
	return names, nil
}

// shell is the commands that export the variables.
func (env buildEnv) shell(names []string) string {
	var sh strings.Builder
	for _, k := range names {
		sh.WriteString("export " + k + "='" + strings.ReplaceAll(env.Vars[k], "'", `'\''`) + "'\n")
	}
	return sh.String()
}

// apply makes env available to every RUN step of the Containerfile at dfPath,
// which it rewrites, and returns the podman flags that carry it. workDir is the
// build's own directory: the variables' file goes there, outside the build
// context, and is deleted with it. Runs after expandHeredocs and before
// podmanBuildArgv, so the guard reads the file podman will.
func (env buildEnv) apply(dfPath, workDir string, say func([]byte)) ([]string, error) {
	if len(env.Vars) == 0 {
		return nil, nil
	}
	if !buildEnvKey.MatchString(env.Key) {
		return nil, fmt.Errorf("build variables without a fingerprint")
	}
	names, err := env.names()
	if err != nil {
		return nil, err
	}

	src, err := os.ReadFile(dfPath)
	if err != nil {
		return nil, fmt.Errorf("build variables: %w", err)
	}
	out, steps, passed := withBuildEnv(string(src), env.Key)
	if say != nil {
		note := fmt.Sprintf("\x1b[36m\u25b6\x1b[0m %d build variable(s) in the environment of %d RUN step(s)\n", len(names), steps)
		if passed > 0 {
			note += fmt.Sprintf("  %d RUN step(s) do not get them: only a step written as a shell command does\n", passed)
		}
		say([]byte(note))
	}
	if steps == 0 {
		return nil, nil
	}
	// In a directory made here, so nothing the tenant shipped can already be at
	// either name, and the Containerfile written back is never one of its links.
	if inBuildVM != nil {
		workDir = inBuildVM.memory
	}
	dir, err := os.MkdirTemp(workDir, "build-env-")
	if err != nil {
		return nil, fmt.Errorf("build variables: %w", err)
	}
	secret := filepath.Join(dir, "vars")
	if err := os.WriteFile(secret, []byte(env.shell(names)), 0o600); err != nil {
		return nil, fmt.Errorf("build variables: %w", err)
	}
	if err := writeContextFileNoFollow(filepath.Dir(dfPath), filepath.Base(dfPath), []byte(out)); err != nil {
		return nil, fmt.Errorf("build variables: %w", err)
	}
	return []string{"--secret", "id=" + buildEnvSecretID + ",src=" + secret}, nil
}

// withBuildEnv is the Containerfile with the variables sourced in each
// shell-form RUN: how many steps got them, and how many could not. It is read
// with the guard's parser (imagebuilder's rules) and written back one
// instruction a line, without comments.
func withBuildEnv(src, key string) (out string, steps, passed int) {
	ins, escape := containerfileInstructions(src)
	var b strings.Builder
	if escape != '\\' {
		b.WriteString("# escape=" + string(escape) + "\n")
	}
	shell := true // the stage's SHELL reads a POSIX command line
	for _, in := range ins {
		word, args := in.text, ""
		if i := strings.IndexFunc(in.text, unicode.IsSpace); i >= 0 {
			word, args = in.text[:i], in.text[i:]
		}
		switch strings.ToUpper(word) {
		case "FROM":
			shell = true
		case "SHELL":
			shell = posixShell(args)
		case "RUN":
			if line, ok := runWithBuildEnv(args, key); ok && shell && len(line) < buildEnvMaxLine {
				b.WriteString(line + "\n")
				steps++
				continue
			}
			passed++
		}
		b.WriteString(in.text + "\n")
	}
	return b.String(), steps, passed
}

// runWithBuildEnv is a RUN's arguments as a whole instruction with the
// variables sourced, or false for the exec form.
func runWithBuildEnv(args, key string) (string, bool) {
	cmd, flags := splitBuilderFlags(args)
	if strings.TrimSpace(cmd) == "" {
		return "", false
	}
	var exec []string
	if strings.HasPrefix(cmd, "[") && json.Unmarshal([]byte(cmd), &exec) == nil {
		return "", false
	}
	// The flags exactly as written: splitBuilderFlags unquotes them.
	written := strings.TrimSpace(strings.TrimSuffix(args, cmd))
	if len(flags) == 0 {
		written = ""
	} else {
		written += " "
	}
	// mode: a RUN after a USER line is not root and must read it too.
	return "RUN --mount=type=secret,id=" + buildEnvSecretID + ",target=" + buildEnvTarget + ",mode=0444 " + written +
		": build-env " + key + "; . " + buildEnvTarget + "; " + cmd, true
}

// posixShell reports whether a SHELL instruction names a shell that has `.` and
// `export`.
func posixShell(args string) bool {
	var argv []string
	if json.Unmarshal([]byte(strings.TrimSpace(args)), &argv) != nil || len(argv) == 0 {
		return false
	}
	switch path.Base(argv[0]) {
	case "sh", "bash", "dash", "ash", "ksh", "zsh":
		return true
	}
	return false
}
