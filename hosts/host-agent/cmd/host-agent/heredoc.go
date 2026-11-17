package main

// Dockerfile heredoc support.
//
// BuildKit accepts heredoc bodies inline in a Containerfile:
//
//	COPY --chown=app:app <<'GUIDE' /workspace/AGENTS.md
//	…file content…
//	GUIDE
//
// buildah 1.33.7 (podman 4.9.3, the newest Ubuntu 24.04 ships) does not. It
// takes the redirect literally and fails the build:
//
//	Error: building at STEP "COPY --chown=kortix:kortix <<'KORTIX_META_AGENT_GUIDE' /workspace/AGENTS.md":
//	copier: stat: "/<<KORTIX_META_AGENT_GUIDE": no such file or directory
//
// That is a deterministic parse failure — podman exit 125, identical on every
// attempt. On 2026-07-29 it burned a customer's meta-template build for ~9
// minutes, was classified transient, retried, and reported only "build failed".
// Docker builds the same file fine; we were the odd one out because we use
// podman, and no apt upgrade path exists on noble.
//
// So expand heredocs ourselves before podman sees the file: write each body to
// a real file in the build context and rewrite the instruction to reference it.
// The build then uses only syntax buildah 1.33 understands.
//
// COPY/ADD  →  the body becomes a context file, referenced in place. Multiple
//              heredocs on one instruction are supported and keep their order.
// RUN       →  the body becomes a script, COPY'd in and executed. A shebang is
//              honoured; without one it runs under the image's default shell,
//              which is what BuildKit does.
//
// Untouched if the file contains no heredocs, so this is a no-op for every
// build that works today.

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
)

// writeContextFileNoFollow creates ctxDir/name (name has no slash) as a new
// regular file. The build context is tenant-controlled (an extracted tarball or
// a git clone, both done as root, both keeping absolute symlinks), so a
// pre-planted `.pt-heredoc-1 -> /etc/cron.d/x` would otherwise turn the body
// write into a root write anywhere on the host. Whatever already sits at that
// name is removed first (os.Remove on a symlink removes the link itself), the
// directory must be a real directory, and the create is O_EXCL|O_NOFOLLOW, so it
// never writes through a link, even one raced in after the remove.
func writeContextFileNoFollow(ctxDir, name string, data []byte) error {
	if strings.ContainsRune(name, '/') || name == "" || name == "." || name == ".." {
		return fmt.Errorf("bad context file name %q", name)
	}
	st, err := os.Lstat(ctxDir)
	if err != nil {
		return err
	}
	if !st.IsDir() {
		return fmt.Errorf("build context %s is not a directory", ctxDir)
	}
	p := filepath.Join(ctxDir, name)
	if err := os.Remove(p); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("%s already exists in the build context and cannot be replaced: %w", name, err)
	}
	f, err := os.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0644)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}

// `<<TAG`, `<<'TAG'`, `<<"TAG"`, and the tab-stripping `<<-TAG`. Quoting in
// BuildKit controls variable expansion inside the body; we always materialise
// the body verbatim, which matches the quoted form. Unquoted heredocs whose
// body references build args would differ — see expandHeredocs' caller note.
var heredocRe = regexp.MustCompile(`<<(-?)(?:'([^']*)'|"([^"]*)"|([A-Za-z_][A-Za-z0-9_]*))`)

// A continued line ends in a backslash, so the instruction spans further lines.
func continues(s string) bool {
	t := strings.TrimRight(s, " \t")
	return strings.HasSuffix(t, `\`)
}

func instructionOf(line string) string {
	f := strings.Fields(strings.TrimSpace(line))
	if len(f) == 0 {
		return ""
	}
	return strings.ToUpper(f[0])
}

type heredoc struct {
	tag    string
	strip  bool // <<- : strip leading tabs from body and terminator
	marker string
}

// expandHeredocs rewrites dfPath in place so it contains no heredocs, writing
// any extracted bodies into ctxDir. Returns whether anything changed.
//
// dfPath must already live inside (or alongside) ctxDir — the generated files
// are placed in ctxDir and referenced by a path relative to it, because that is
// the only thing COPY can address.
func expandHeredocs(dfPath, ctxDir string) (bool, error) {
	raw, err := os.ReadFile(dfPath)
	if err != nil {
		return false, err
	}
	src := string(raw)
	if !strings.Contains(src, "<<") {
		return false, nil // fast path: the overwhelming majority of builds
	}

	lines := strings.Split(src, "\n")
	var out []string
	changed := false
	seq := 0

	for i := 0; i < len(lines); i++ {
		line := lines[i]
		instr := instructionOf(line)
		if instr != "COPY" && instr != "ADD" && instr != "RUN" {
			out = append(out, line)
			continue
		}

		// Gather the whole instruction, following backslash continuations, so a
		// heredoc declared on a continued line is still found.
		header := []string{line}
		for continues(lines[i]) && i+1 < len(lines) {
			i++
			header = append(header, lines[i])
		}
		joined := strings.Join(header, "\n")

		locs := heredocRe.FindAllStringSubmatch(joined, -1)
		if locs == nil {
			out = append(out, header...)
			continue
		}

		// Collect the declared heredocs in the order they appear.
		var docs []heredoc
		for _, m := range locs {
			tag := m[2] + m[3] + m[4] // exactly one of the three alternatives matched
			docs = append(docs, heredoc{tag: tag, strip: m[1] == "-", marker: m[0]})
		}

		// Read each body from the lines that follow, in declaration order.
		bodies := make([]string, len(docs))
		for d := range docs {
			var body []string
			closed := false
			for i+1 < len(lines) {
				i++
				cur := lines[i]
				probe := cur
				if docs[d].strip {
					probe = strings.TrimLeft(cur, "\t")
				}
				if strings.TrimRight(probe, " \t\r") == docs[d].tag {
					closed = true
					break
				}
				if docs[d].strip {
					cur = strings.TrimLeft(cur, "\t")
				}
				body = append(body, cur)
			}
			if !closed {
				return false, fmt.Errorf("unterminated heredoc <<%s in %s", docs[d].tag, filepath.Base(dfPath))
			}
			bodies[d] = strings.Join(body, "\n")
			if len(body) > 0 {
				bodies[d] += "\n"
			}
		}

		rewritten := joined
		var pre []string // instructions that must precede this one (RUN scripts)

		for d, doc := range docs {
			seq++
			rel := fmt.Sprintf(".pt-heredoc-%d", seq)
			if err := writeContextFileNoFollow(ctxDir, rel, []byte(bodies[d])); err != nil {
				return false, fmt.Errorf("write heredoc body: %w", err)
			}
			if instr == "RUN" {
				// BuildKit runs the body as a script. Reproduce that with a
				// COPY of the script plus an exec; honour a shebang if present,
				// otherwise use the image's default shell like BuildKit does.
				dst := "/tmp/" + rel
				pre = append(pre, fmt.Sprintf("COPY --chmod=0755 %s %s", rel, dst))
				runner := dst
				if !strings.HasPrefix(bodies[d], "#!") {
					runner = ". " + dst
				}
				rewritten = strings.Replace(rewritten, doc.marker,
					fmt.Sprintf("%s && rm -f %s", runner, dst), 1)
			} else {
				rewritten = strings.Replace(rewritten, doc.marker, rel, 1)
			}
		}

		// A bare `RUN <<EOF` leaves "RUN  . /tmp/… && rm -f …" — collapse the
		// double space so the emitted file reads like something a human wrote.
		rewritten = strings.ReplaceAll(rewritten, "RUN  ", "RUN ")

		out = append(out, pre...)
		out = append(out, rewritten)
		changed = true
	}

	if !changed {
		return false, nil
	}
	return true, os.WriteFile(dfPath, []byte(strings.Join(out, "\n")), 0644)
}
