package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// Write a Containerfile, expand it, hand back the result plus the context dir.
func expand(t *testing.T, df string) (string, string, bool) {
	t.Helper()
	dir := t.TempDir()
	p := filepath.Join(dir, "Dockerfile")
	if err := os.WriteFile(p, []byte(df), 0644); err != nil {
		t.Fatal(err)
	}
	changed, err := expandHeredocs(p, dir)
	if err != nil {
		t.Fatalf("expandHeredocs: %v", err)
	}
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return string(b), dir, changed
}

func body(t *testing.T, dir, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, rel))
	if err != nil {
		t.Fatalf("heredoc body %s: %v", rel, err)
	}
	return string(b)
}

// THE PROD CASE, byte for byte. 2026-07-29: this instruction failed a customer's
// meta-template build with
//
//	copier: stat: "/<<KORTIX_META_AGENT_GUIDE": no such file or directory
//
// after ~9 minutes, three times, reported only as "build failed".
func TestHeredoc_ProdCase_CopyWithChown(t *testing.T) {
	got, dir, changed := expand(t, `FROM ubuntu:24.04
COPY --chown=kortix:kortix <<'KORTIX_META_AGENT_GUIDE' /workspace/AGENTS.md
# Agent guide
be helpful
KORTIX_META_AGENT_GUIDE
RUN echo done
`)
	if !changed {
		t.Fatal("expected the file to be rewritten")
	}
	if strings.Contains(got, "<<") {
		t.Fatalf("heredoc survived expansion:\n%s", got)
	}
	// The flags and destination must be preserved exactly — only the redirect
	// is replaced, because --chown is what makes the file usable to the guest.
	if !strings.Contains(got, "COPY --chown=kortix:kortix .pt-heredoc-1 /workspace/AGENTS.md") {
		t.Fatalf("instruction not rewritten as expected:\n%s", got)
	}
	if b := body(t, dir, ".pt-heredoc-1"); b != "# Agent guide\nbe helpful\n" {
		t.Fatalf("body = %q", b)
	}
	// Everything after the terminator must survive untouched.
	if !strings.Contains(got, "RUN echo done") {
		t.Fatalf("trailing instruction lost:\n%s", got)
	}
}

func TestHeredoc_NoHeredoc_IsUntouched(t *testing.T) {
	in := "FROM alpine\nRUN echo hi\nCOPY a.txt /a.txt\n"
	got, _, changed := expand(t, in)
	if changed {
		t.Fatal("a file with no heredoc must not be rewritten")
	}
	if got != in {
		t.Fatalf("content changed:\n%q", got)
	}
}

// `<<` appears in shell (redirects, comparisons) — those must not be mistaken
// for heredocs, or we would corrupt working builds.
func TestHeredoc_ShellRedirectIsNotAHeredoc(t *testing.T) {
	in := "FROM alpine\nRUN echo $((1 << 3)) > /x\n"
	got, _, changed := expand(t, in)
	if changed || got != in {
		t.Fatalf("shift operator treated as heredoc:\n%s", got)
	}
}

func TestHeredoc_QuotingVariants(t *testing.T) {
	for _, decl := range []string{`<<'EOF'`, `<<"EOF"`, `<<EOF`} {
		got, dir, changed := expand(t, "FROM alpine\nCOPY "+decl+" /a\nx\nEOF\n")
		if !changed || strings.Contains(got, "<<") {
			t.Fatalf("%s not expanded:\n%s", decl, got)
		}
		if b := body(t, dir, ".pt-heredoc-1"); b != "x\n" {
			t.Fatalf("%s body = %q", decl, b)
		}
	}
}

// <<- strips leading TABS from the body and lets the terminator be indented.
func TestHeredoc_DashStripsLeadingTabs(t *testing.T) {
	_, dir, _ := expand(t, "FROM alpine\nCOPY <<-EOF /a\n\t\tindented\n\tEOF\n")
	if b := body(t, dir, ".pt-heredoc-1"); b != "indented\n" {
		t.Fatalf("body = %q, want tabs stripped", b)
	}
}

// Two heredocs on one COPY must keep declaration order — swapping them would
// silently write each file's content to the other's destination.
func TestHeredoc_MultiplePerInstruction_KeepOrder(t *testing.T) {
	got, dir, _ := expand(t, "FROM alpine\nCOPY <<'A' <<'B' /dst/\nfirst\nA\nsecond\nB\n")
	if !strings.Contains(got, "COPY .pt-heredoc-1 .pt-heredoc-2 /dst/") {
		t.Fatalf("order not preserved:\n%s", got)
	}
	if b := body(t, dir, ".pt-heredoc-1"); b != "first\n" {
		t.Fatalf("first body = %q", b)
	}
	if b := body(t, dir, ".pt-heredoc-2"); b != "second\n" {
		t.Fatalf("second body = %q", b)
	}
}

// RUN heredocs execute the body as a script. Without a shebang BuildKit uses
// the image's default shell, so we source it rather than exec it.
func TestHeredoc_RunWithoutShebang_IsSourced(t *testing.T) {
	got, dir, _ := expand(t, "FROM alpine\nRUN <<EOF\napk add curl\nEOF\n")
	if !strings.Contains(got, "COPY --chmod=0755 .pt-heredoc-1 /tmp/.pt-heredoc-1") {
		t.Fatalf("script not copied in:\n%s", got)
	}
	if !strings.Contains(got, "RUN . /tmp/.pt-heredoc-1 && rm -f /tmp/.pt-heredoc-1") {
		t.Fatalf("script not sourced:\n%s", got)
	}
	if b := body(t, dir, ".pt-heredoc-1"); b != "apk add curl\n" {
		t.Fatalf("body = %q", b)
	}
	// The COPY must come BEFORE the RUN or the script will not exist yet.
	if strings.Index(got, "COPY --chmod=0755") > strings.Index(got, "RUN . /tmp") {
		t.Fatalf("COPY emitted after RUN:\n%s", got)
	}
}

func TestHeredoc_RunWithShebang_IsExecuted(t *testing.T) {
	got, _, _ := expand(t, "FROM alpine\nRUN <<EOF\n#!/usr/bin/env python3\nprint(1)\nEOF\n")
	if !strings.Contains(got, "RUN /tmp/.pt-heredoc-1 && rm -f /tmp/.pt-heredoc-1") {
		t.Fatalf("shebang script should exec directly, not be sourced:\n%s", got)
	}
}

// A missing terminator must be a clear error, not a silently truncated build.
func TestHeredoc_Unterminated_IsAnError(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "Dockerfile")
	os.WriteFile(p, []byte("FROM alpine\nCOPY <<'EOF' /a\nno terminator here\n"), 0644)
	if _, err := expandHeredocs(p, dir); err == nil {
		t.Fatal("expected an error for an unterminated heredoc")
	} else if !strings.Contains(err.Error(), "unterminated heredoc <<EOF") {
		t.Fatalf("error should name the tag, got: %v", err)
	}
}

// A heredoc declared on a backslash-continued line still has to be found.
func TestHeredoc_OnContinuedLine(t *testing.T) {
	got, _, changed := expand(t, "FROM alpine\nCOPY --chown=a:b \\\n  <<'EOF' /dst\nhi\nEOF\n")
	if !changed || strings.Contains(got, "<<") {
		t.Fatalf("continued-line heredoc not expanded:\n%s", got)
	}
	if !strings.Contains(got, ".pt-heredoc-1 /dst") {
		t.Fatalf("unexpected rewrite:\n%s", got)
	}
}

// Bodies are verbatim: an inner line that merely resembles the terminator, or
// contains `<<`, must not end or re-trigger anything.
func TestHeredoc_BodyIsVerbatim(t *testing.T) {
	_, dir, _ := expand(t, "FROM alpine\nCOPY <<'EOF' /a\nEOFX\ncat <<INNER\nEOF\n")
	if b := body(t, dir, ".pt-heredoc-1"); b != "EOFX\ncat <<INNER\n" {
		t.Fatalf("body = %q", b)
	}
}

// End-to-end against a REAL podman: the same Dockerfile that podman refuses
// must build once expanded, and the file contents must actually land in the
// image. Opt-in (needs podman + network), run on a Linux build host:
//
//	PT_HEREDOC_E2E=1 ./host-agent.test -test.run TestHeredoc_E2E
//
// Unit tests prove the rewrite; only this proves buildah accepts the result.
func TestHeredoc_E2E_PodmanBuildsExpandedFile(t *testing.T) {
	if os.Getenv("PT_HEREDOC_E2E") != "1" {
		t.Skip("set PT_HEREDOC_E2E=1 (needs podman) to run")
	}
	if _, err := exec.LookPath("podman"); err != nil {
		t.Skip("podman not installed")
	}
	dir := t.TempDir()
	df := filepath.Join(dir, "Dockerfile")
	// The exact shape that failed in production on 2026-07-29.
	os.WriteFile(df, []byte(`FROM ubuntu:24.04
RUN useradd -m kortix
COPY --chown=kortix:kortix <<'KORTIX_META_AGENT_GUIDE' /workspace/AGENTS.md
# Agent guide
be helpful
KORTIX_META_AGENT_GUIDE
RUN <<SH
echo scripted > /tmp/ran.txt
SH
`), 0644)

	build := func(tag string) (string, error) {
		out, err := exec.Command("sudo", "podman", "build", "--network=host", "-t", tag, dir).CombinedOutput()
		return string(out), err
	}

	// Before: buildah takes the redirect literally.
	if out, err := build("pt-heredoc-before"); err == nil {
		t.Fatalf("expected podman to reject the heredoc, but it built:\n%s", out)
	} else if !strings.Contains(out, "no such file or directory") {
		t.Fatalf("failed for an unexpected reason:\n%s", out)
	}

	if _, err := expandHeredocs(df, dir); err != nil {
		t.Fatalf("expandHeredocs: %v", err)
	}

	tag := "pt-heredoc-after"
	out, err := build(tag)
	if err != nil {
		t.Fatalf("expanded Dockerfile still fails to build:\n%s", out)
	}
	defer exec.Command("sudo", "podman", "rmi", "-f", tag).Run()

	// The COPY body must be present, owned by the user the flag named — a
	// rewrite that dropped --chown would produce a root-owned unreadable file.
	got, err := exec.Command("sudo", "podman", "run", "--rm", "--network=host", tag,
		"sh", "-c", "cat /workspace/AGENTS.md; stat -c %U /workspace/AGENTS.md; cat /tmp/ran.txt").CombinedOutput()
	if err != nil {
		t.Fatalf("run: %v\n%s", err, got)
	}
	for _, want := range []string{"be helpful", "kortix", "scripted"} {
		if !strings.Contains(string(got), want) {
			t.Fatalf("image is missing %q:\n%s", want, got)
		}
	}
}
