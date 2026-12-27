package main

// The Containerfile guard (containerfile_guard.go): buildah 1.33.7 joins a
// cache mount's id under its cache dir without checking that it stays there
// (CVE-2024-9675), and every tenant's rootless build shares pt-builder's store.
// No podman here: these read Containerfiles the way buildah's parser does and
// assert what the host refuses before podman runs.

import (
	"bytes"
	"errors"
	"log"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
)

func refusalOf(t *testing.T, err error) *containerfileRefusal {
	t.Helper()
	var r *containerfileRefusal
	if !errors.As(err, &r) {
		t.Fatalf("want a containerfileRefusal, got %v", err)
	}
	return r
}

func TestContainerfileGuardRefusesCacheMountsThatLeaveTheCacheDir(t *testing.T) {
	cases := []struct {
		name string
		df   string
		line int    // the instruction's first line
		want string // in the reason
	}{
		{"id with ..", "FROM alpine\nRUN --mount=type=cache,id=../x,target=/c true\n", 2, `id "../x"`},
		{"source walking up", "FROM alpine\nRUN --mount=type=cache,source=a/../../b,target=/c true\n", 2, `source "a/../../b"`},
		{"bare src=..", "FROM alpine\nRUN --mount=type=cache,src=..,target=/c true\n", 2, `src ".."`},
		{"an ARG whose default walks up", "FROM alpine\nARG X=../..\nRUN --mount=type=cache,id=$X,target=/c true\n", 3, `id "../.." has a ".." path component`},
		{"a variable the file never sets", "FROM alpine\nRUN --mount=type=cache,id=${X},target=/c true\n", 2, "variable X in a --mount option is not set in this Dockerfile; set it with ARG or ENV"},
		{"keys in another case", "FROM alpine\nRUN --mount=TYPE=Cache,ID=../x,target=/c true\n", 2, `id "../x"`},
		{"flag name in another case", "FROM alpine\nRUN --MOUNT=type=cache,id=../x,target=/c true\n", 2, `id "../x"`},
		{"target before type", "FROM alpine\nRUN --mount=target=/c,id=../../x,type=cache true\n", 2, `id "../../x"`},
		{"flags split over continuation lines", "FROM alpine\nRUN --mount=type=bind,source=.,target=/src \\\n    --mount=type=cache,id=../x,target=/c \\\n    true\n", 2, `id "../x"`},
		{"split inside the flag itself", "FROM alpine\nRUN --mount=type=cache,\\\nid=../x,target=/c true\n", 2, `id "../x"`},
		{"only the second of two mounts is bad", "FROM alpine\nRUN --mount=type=cache,id=pip,target=/root/.cache/pip --mount=type=cache,id=../y,target=/y true\n", 2, `id "../y"`},
		{"lowercase run, indented", "FROM alpine\n   run --mount=type=cache,id=../x,target=/c true\n", 2, `id "../x"`},
		{"tab after RUN", "FROM alpine\nRUN\t--mount=type=cache,id=../x,target=/c true\n", 2, `id "../x"`},
		{"CRLF line endings", "FROM alpine\r\nRUN --mount=type=cache,id=../x,target=/c \\\r\n  true\r\n", 2, `id "../x"`},
		{"comment and blank lines inside the continuation", "FROM alpine\nRUN \\\n# a comment\n\n   # another\n  --mount=type=cache,id=../x,target=/c true\n", 2, `id "../x"`},
		{"quoted by the parser", "FROM alpine\nRUN --mount='type=cache,id=../x,target=/c' true\n", 2, `id "../x"`},
		{"later stage", "FROM alpine AS a\nRUN true\nFROM a\nRUN --mount=type=cache,id=../x,target=/c true\n", 4, `id "../x"`},
		{"ONBUILD RUN", "FROM alpine\nONBUILD RUN --mount=type=cache,id=../x,target=/c true\n", 2, `id "../x"`},
		{"type=cache given twice", "FROM alpine\nRUN --mount=type=bind,type=cache,id=../x,target=/c true\n", 2, `id "../x"`},
		{"absolute id walking up", "FROM alpine\nRUN --mount=type=cache,id=/../../x,target=/c true\n", 2, `id "/../../x"`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := refusalOf(t, checkContainerfileText(c.df))
			if r.line != c.line {
				t.Errorf("refused at line %d, want %d", r.line, c.line)
			}
			if !strings.Contains(r.reason, c.want) {
				t.Errorf("reason %q does not name %q", r.reason, c.want)
			}
			if msg := r.Error(); !strings.HasPrefix(msg, containerfileRefusedPrefix+": line ") || strings.ContainsAny(msg, "\r\n") {
				t.Errorf("error %q: want one line starting %q", msg, containerfileRefusedPrefix+": line ")
			}
		})
	}
}

// imagebuilder runs every RUN flag through ProcessWord after the parser has
// already unquoted it, and buildah splits the mount on commas only after that.
// A second layer of quotes or escapes is normalized as ProcessWord does and
// the result checked; a variable is given every value the file can give it.
func TestContainerfileGuardReadsTheSecondRoundOfQuotesAndVariables(t *testing.T) {
	for name, c := range map[string]struct{ df, want string }{
		"escaped quotes around ..":      {"FROM alpine\nRUN --mount=type=cache,id=\\'..\\'/x,target=/c true\n", `id "../x"`},
		"double backslash between dots": {"FROM alpine\nRUN --mount=type=cache,id=.\\\\./x,target=/c true\n", `id "../x"`},
		"single quotes inside double":   {"FROM alpine\nRUN --\"mount=type=cache,id='..'/x,target=/c\" true\n", `id "../x"`},
		"escaped double quotes":         {"FROM alpine\nRUN --mount=type=cache,id=\\\"..\\\"/x,target=/c true\n", `id "../x"`},
		// Not set anywhere in the file: the base image's ENV can set it.
		"unset variable in a bind mount":   {"FROM alpine\nRUN --mount=type=bind,source=$S,target=/x true\n", "variable S in a --mount option is not set in this Dockerfile; set it with ARG or ENV"},
		"unset variable in a secret mount": {"FROM alpine\nRUN --mount=type=secret,id=$S true\n", "variable S in a --mount option is not set"},
		"whole mount from a variable":      {"FROM alpine\nRUN --mount=$M true\n", "variable M in a --mount option is not set"},
		"unset HOME in a target":           {"FROM alpine\nRUN --mount=type=cache,target=$HOME/.cache true\n", "variable HOME in a --mount option is not set"},
		"unset with a default":             {"FROM alpine\nRUN --mount=type=cache,id=${X:-pip},target=/c true\n", "variable X in a --mount option is not set"},
		"unset with ?":                     {"FROM alpine\nRUN --mount=type=cache,id=${X:?needX},target=/c true\n", "variable X in a --mount option is not set"},
		"variable in the flag name":        {"FROM alpine\nARG X=u\nRUN --mo${X}nt=type=cache,id=../x,target=/c true\n", "name of RUN flag"},
		"flag name from a variable":        {"FROM alpine\nRUN --$F=type=cache,id=../x,target=/c true\n", "name of RUN flag"},
		"unterminated quote":               {"FROM alpine\nRUN --mount=type=cache,id=\\'pip,target=/c true\n", "cannot be read the way this builder reads it"},
	} {
		t.Run(name, func(t *testing.T) {
			if r := refusalOf(t, checkContainerfileText(c.df)); !strings.Contains(r.reason, c.want) {
				t.Errorf("reason %q does not name %q", r.reason, c.want)
			}
		})
	}
}

// A variable set in the file is tried with every value the file gives it,
// plus empty, and refused if ANY makes the mount leave the cache dir or
// rewrites which options the mount has.
func TestContainerfileGuardTriesEveryValueAVariableCanHold(t *testing.T) {
	for name, c := range map[string]struct {
		df, want string
	}{
		"an ENV value":                 {"FROM alpine\nENV CACHE=../../x\nRUN --mount=type=cache,id=${CACHE},target=/c true\n", `(with CACHE="../../x")`},
		"old-form ENV":                 {"FROM alpine\nENV CACHE ../../x\nRUN --mount=type=cache,id=$CACHE,target=/c true\n", `id "../../x"`},
		"two values that make ..":      {"FROM alpine\nARG D=.\nRUN --mount=type=cache,id=$D$D/x,target=/c true\n", `id "../x"`},
		"the empty default":            {"FROM alpine\nARG X\nRUN --mount=type=cache,id=${X:-../..},target=/c true\n", `id "../.."`},
		"a :+ word that adds the id":   {"FROM alpine\nARG X=1\nRUN --mount=type=cache${X:+,id=../x},target=/c true\n", `id "../x"`},
		"a value built from another":   {"FROM alpine\nARG UP=..\nARG ID=$UP/$UP\nRUN --mount=type=cache,id=$ID,target=/c true\n", `id "../.."`},
		"a quoted value":               {"FROM alpine\nARG ID=\"../x\"\nRUN --mount=type=cache,id=$ID,target=/c true\n", `id "../x"`},
		"a value adding a comma":       {"FROM alpine\nARG M=type=cache,target=/c\nRUN --mount=$M true\n", `variable M adds a ","`},
		"a value adding an option":     {"FROM alpine\nARG T=/c,id=../x\nRUN --mount=type=cache,target=$T true\n", `variable T adds a ","`},
		"a value naming an option":     {"FROM alpine\nARG K=id\nRUN --mount=type=cache,$K=../x,target=/c true\n", "variable K decides the name of a --mount option"},
		"a value adding the =":         {"FROM alpine\nARG V==../x\nRUN --mount=type=cache,id$V,target=/c true\n", "variable V decides the name of a --mount option"},
		"a value deciding the type":    {"FROM alpine\nARG T=cache\nRUN --mount=type=$T,id=../x,target=/c true\n", "variable T decides the mount type"},
		"self-reference from an ARG":   {"FROM alpine\nARG ID=../x\nENV ID=${ID}\nRUN --mount=type=cache,id=$ID,target=/c true\n", `id "../x"`},
		"value from an unset variable": {"FROM alpine\nENV C=$HOME/.cache\nRUN --mount=type=cache,target=$C true\n", "HOME is not set in this Dockerfile"},
		"a name built from a variable": {"FROM alpine\nARG N=ID\nARG ${N}=x\nARG ID=pip\nRUN --mount=type=cache,id=$ID,target=/c true\n", "name is built from a variable"},
		"a platform arg overridden":    {"FROM alpine\nARG TARGETARCH=../x\nRUN --mount=type=cache,id=$TARGETARCH,target=/c true\n", `id "../x"`},
	} {
		t.Run(name, func(t *testing.T) {
			if r := refusalOf(t, checkContainerfileText(c.df)); !strings.Contains(r.reason, c.want) {
				t.Errorf("reason %q does not name %q", r.reason, c.want)
			}
		})
	}
}

// A RUN flag or COPY --from reads its stage's own ARGs (declared on an earlier
// line of that stage) and ENV (the stage's, or the stage it is FROM). An ARG or
// ENV in another stage, or further down, does not reach it: at build time the
// name is unset there, so the base image's ENV is what sets it. The image here
// is an attacker's, whose ENV says X=../../../.. (or ONBUILD-free; the point is
// that the file alone does not set X where the RUN reads it).
func TestContainerfileGuardDoesNotLetAnotherStageSetAMountVariable(t *testing.T) {
	const notHere = "is not set by an ARG or ENV of its build stage before this line"
	for name, c := range map[string]struct{ df, want string }{
		"ENV in an earlier stage": {"FROM docker.io/library/busybox:1.36 AS a\nENV X=pip\nFROM docker.io/attacker/e:1\n" +
			"RUN --mount=type=cache,id=$X,target=/h ls /h\n", "variable X in a --mount option " + notHere},
		"ARG after the RUN": {"FROM docker.io/attacker/e:1\nRUN --mount=type=cache,id=$X,target=/h ls /h\nARG X=pip\n",
			"variable X in a --mount option " + notHere},
		"ENV after the RUN": {"FROM docker.io/attacker/e:1\nRUN --mount=type=cache,id=$X,target=/h ls /h\nENV X=pip\n",
			"variable X in a --mount option " + notHere},
		"ARG in a later stage": {"FROM docker.io/attacker/e:1\nRUN --mount=type=cache,id=$X,target=/h ls /h\nFROM alpine\nARG X=pip\n",
			"variable X in a --mount option " + notHere},
		"ARG of an earlier stage this one is FROM": {"FROM alpine AS a\nARG X=pip\nFROM a\nRUN --mount=type=cache,id=$X,target=/h ls /h\n",
			"variable X in a --mount option " + notHere},
		"global ARG not declared again in the stage": {"ARG X=pip\nFROM docker.io/attacker/e:1\nRUN --mount=type=cache,id=$X,target=/h ls /h\n",
			"variable X in a --mount option " + notHere},
		"a value read from another stage's ENV": {"FROM alpine AS a\nENV Y=pip\nFROM docker.io/attacker/e:1\nENV X=$Y\n" +
			"RUN --mount=type=cache,id=$X,target=/h ls /h\n", "Y is not set before it in its build stage, so it can come from the base image"},
		"COPY --from an earlier stage's ENV": {"FROM alpine AS a\nENV IMG=python:3.12\nFROM docker.io/attacker/e:1\nCOPY --from=$IMG /a /b\n",
			"variable IMG in COPY --from " + notHere},
		// A bare FROM still starts a stage: the ENV is in that one.
		"after a bare FROM": {"FROM alpine AS a\nFROM\nENV X=pip\nFROM docker.io/attacker/e:1\nRUN --mount=type=cache,id=$X,target=/h true\n",
			"variable X in a --mount option " + notHere},
		// The stage that names the value is not the one the RUN is in.
		"ENV of a stage the RUN is not FROM": {"FROM alpine AS a\nENV X=pip\nFROM alpine AS b\nFROM b\nRUN --mount=type=cache,id=$X,target=/h true\n",
			"variable X in a --mount option " + notHere},
	} {
		t.Run(name, func(t *testing.T) {
			if r := refusalOf(t, checkContainerfileText(c.df)); !strings.Contains(r.reason, c.want) {
				t.Errorf("reason %q does not name %q", r.reason, c.want)
			}
		})
	}
	// What does reach the RUN is what it checks, and no more.
	for name, df := range map[string]string{
		"an ARG of another stage never reaches it":   "FROM alpine AS a\nARG ID=pip\nRUN --mount=type=cache,id=$ID,target=/c true\nFROM alpine\nARG ID=../x\n",
		"ENV of the stage it is FROM":                "FROM alpine AS base\nENV X=pip\nFROM base AS build\nRUN --mount=type=cache,id=$X,target=/c true\n",
		"ENV two stages up":                          "FROM alpine AS a\nENV X=pip\nFROM a AS b\nFROM b\nRUN --mount=type=cache,id=$X,target=/c true\n",
		"global ARG declared again in the stage":     "ARG X=pip\nFROM alpine\nARG X\nRUN --mount=type=cache,id=$X,target=/c true\n",
		"the stage's later ENV replaces its earlier": "FROM alpine\nENV X=../..\nENV X=pip\nRUN --mount=type=cache,id=$X,target=/c true\n",
		"stage named through a global ARG":           "ARG V=a\nFROM alpine AS build-a\nENV X=pip\nFROM build-${V}\nRUN --mount=type=cache,id=$X,target=/c true\n",
	} {
		t.Run(name, func(t *testing.T) {
			if err := checkContainerfileText(df); err != nil {
				t.Fatalf("refused: %v", err)
			}
		})
	}
	// An ENV that does reach the RUN is checked with the value it has there.
	r := refusalOf(t, checkContainerfileText("FROM alpine AS a\nENV X=pip\nFROM a\nENV X=../../..\nRUN --mount=type=cache,id=$X,target=/c true\n"))
	if !strings.Contains(r.reason, `id "../../.."`) {
		t.Fatalf("reason %q", r.reason)
	}
}

// Variables the file sets to ordinary values, and the platform args, build.
func TestContainerfileGuardAllowsVariablesTheFileSets(t *testing.T) {
	for name, df := range map[string]string{
		"TARGETARCH in an apt cache id":    "FROM debian\nARG TARGETARCH\nRUN --mount=type=cache,id=apt-$TARGETARCH,target=/var/cache/apt,sharing=locked apt-get update\n",
		"TARGETPLATFORM never declared":    "FROM golang\nRUN --mount=type=cache,target=/root/.cache/go-build,id=build-$TARGETPLATFORM go build ./...\n",
		"TARGETARCH and TARGETVARIANT":     "FROM debian\nARG TARGETARCH TARGETVARIANT\nRUN --mount=type=cache,id=apt-${TARGETARCH}${TARGETVARIANT},target=/var/cache/apt apt-get update\n",
		"ARG id with a default":            "FROM node\nARG PNPM_STORE_ID=pnpm-store\nRUN --mount=type=cache,id=${PNPM_STORE_ID},target=/pnpm/store pnpm install\n",
		"ARG id without a default":         "FROM python\nARG RAILWAY_SERVICE_ID\nRUN --mount=type=cache,id=s/${RAILWAY_SERVICE_ID}-/root/.cache/pip,target=/root/.cache/pip pip install -r r.txt\n",
		"ENV target":                       "FROM python\nENV UV_CACHE_DIR=/opt/uv-cache\nRUN --mount=type=cache,target=$UV_CACHE_DIR uv sync\n",
		"ENV built from an ARG":            "FROM python\nARG PY=3.12\nENV PIP_CACHE=/root/.cache/pip-$PY\nRUN --mount=type=cache,id=pip-$PY,target=$PIP_CACHE pip install x\n",
		"default when empty":               "FROM python\nARG CACHE_ID\nRUN --mount=type=cache,id=${CACHE_ID:-pip},target=/root/.cache/pip pip install x\n",
		":+ on an unset variable":          "FROM alpine\nRUN --mount=type=cache,id=c${CI:+-ci},target=/c true\n",
		"uid from an ARG":                  "FROM python\nARG UID=1000\nRUN --mount=type=cache,target=/home/app/.cache,uid=${UID},gid=${UID} true\n",
		"quoted and escaped, normalized":   "FROM alpine\nRUN --mount=type=cache,id=\\\"pip\\\",target=\\'/root/.cache/pip\\' true\n",
		"$ with no name is a $":            "FROM alpine\nRUN --mount=type=cache,id=cost$,target=/c true\n",
		"variables in a non-mount flag":    "FROM alpine\nRUN --network=$NET true\n",
		"ARG then ENV of itself (airflow)": "FROM python\nARG AIRFLOW_UID=\"50000\"\nENV AIRFLOW_UID=${AIRFLOW_UID}\nRUN --mount=type=cache,target=/tmp/.cache/,uid=${AIRFLOW_UID} true\n",
		"PATH-style self reference":        "FROM node\nENV PNPM_HOME=/pnpm\nENV PATH=$PNPM_HOME:$PATH\nRUN --mount=type=cache,id=pnpm,target=$PNPM_HOME/store pnpm i\n",
	} {
		t.Run(name, func(t *testing.T) {
			if err := checkContainerfileText(df); err != nil {
				t.Fatalf("refused: %v", err)
			}
		})
	}
}

func TestContainerfileGuardRefusesTheOtherWaysOut(t *testing.T) {
	for name, c := range map[string]struct{ df, want string }{
		// The source joins lexically inside the stage, then follows its symlinks.
		"cache seeded from a stage": {"FROM alpine AS s\nFROM alpine\nRUN --mount=type=cache,from=s,source=link,target=/c true\n", "from="},
		// CVE-2024-9407: the value went into the mount options unchecked.
		"bind-propagation outside the list": {"FROM alpine\nRUN --mount=type=bind,source=.,target=/s,bind-propagation=rbind true\n", "bind-propagation"},
		// A tag expandHeredocs does not take; a heredoc-aware buildah would read
		// the next lines as its body, and a terminator ending in \ would hide the
		// RUN after it from this check.
		"unexpanded heredoc": {"FROM alpine\nRUN cat <<1Z\\\\ > /f\nbody\n1Z\\\nRUN --mount=type=cache,id=../x,target=/c true\n", "heredoc"},
		"NUL in an id":       {"FROM alpine\nRUN --mount=\"type=cache,id=a\x00b,target=/c\" true\n", "NUL"},
		"CR inside quotes":   {"FROM alpine\nRUN --mount=\"type=cache,id=a\rb,target=/c\" true\n", "NUL or a line break"},
	} {
		t.Run(name, func(t *testing.T) {
			if r := refusalOf(t, checkContainerfileText(c.df)); !strings.Contains(r.reason, c.want) {
				t.Errorf("reason %q does not name %q", r.reason, c.want)
			}
		})
	}
}

// buildah joins a cache's effective id (its id, else its target) under the
// cache dir and follows symlinks on the way. A RUN can leave a link inside a
// cache it mounts, so a cache inside one an earlier RUN mounted is a way out:
// the first file listed the build host's /var/lib/pt-builder and /var/platinum
// on Dev. The cache dir itself and buildah's lock tree are refused outright.
func TestContainerfileGuardRefusesNestedCacheIds(t *testing.T) {
	const inside = "lies inside the cache at"
	for name, c := range map[string]struct {
		df   string
		line int
		want string
	}{
		"the Dev reproduction": {"FROM docker.io/library/busybox:1.36\n" +
			"RUN --mount=type=cache,id=/root,target=/r ln -sfn / /r/.cache\n" +
			"RUN --mount=type=cache,id=/root/.cache,target=/host ls /host/var/lib/pt-builder\n", 3, `the cache at "/root/.cache" ` + inside + ` "/root", which the RUN on line 2 mounts`},
		"ids taken from the targets": {"FROM busybox\nRUN --mount=type=cache,target=/root ln -sfn / /root/.cache\n" +
			"RUN --mount=type=cache,target=/root/.cache ls /root/.cache\n", 3, `"/root/.cache" ` + inside + ` "/root"`},
		"an id, then a target":                 {"FROM busybox\nRUN --mount=type=cache,id=root,target=/r true\nRUN --mount=type=cache,target=/root/x true\n", 3, inside},
		"a target, then an id":                 {"FROM busybox\nRUN --mount=type=cache,target=/srv true\nRUN --mount=type=cache,id=srv/a/b,target=/x true\n", 3, `"/srv/a/b" ` + inside + ` "/srv"`},
		"an empty id falls back to the target": {"FROM busybox\nRUN --mount=type=cache,id=/root,target=/r true\nRUN --mount=type=cache,id=,target=/root/.cache true\n", 3, inside},
		"a relative target under WORKDIR":      {"FROM busybox\nWORKDIR /root\nRUN --mount=type=cache,id=/root,target=/r true\nRUN --mount=type=cache,target=.cache true\n", 4, `"/root/.cache" ` + inside},
		"WORKDIR of the stage it is FROM":      {"FROM busybox AS b\nWORKDIR /root\nRUN --mount=type=cache,id=/root,target=/r true\nFROM b\nRUN --mount=type=cache,target=.cache true\n", 5, inside},
		"through a variable":                   {"FROM busybox\nARG D=/root\nRUN --mount=type=cache,id=$D,target=/r true\nRUN --mount=type=cache,id=$D/.cache,target=/h true\n", 4, inside},
		"an earlier stage's RUN":               {"FROM busybox AS a\nRUN --mount=type=cache,id=/root,target=/r true\nFROM alpine\nRUN --mount=type=cache,id=/root/.cache/x,target=/h true\n", 4, inside},
		"deeper inside":                        {"FROM busybox\nRUN --mount=type=cache,id=a,target=/a true\nRUN --mount=type=cache,id=a/b/c/d,target=/h true\n", 3, inside},
		"the cache dir as id /":                {"FROM busybox\nRUN --mount=type=cache,id=/,target=/r true\n", 2, "the whole build cache directory"},
		"the cache dir as id .":                {"FROM busybox\nRUN --mount=type=cache,id=.,target=/r true\n", 2, "the whole build cache directory"},
		"the cache dir as target /":            {"FROM busybox\nRUN --mount=type=cache,target=/ true\n", 2, "the whole build cache directory"},
		"the cache dir as target .":            {"FROM busybox\nWORKDIR /\nRUN --mount=type=cache,target=. true\n", 3, "the whole build cache directory"},
		"buildah's lock tree":                  {"FROM busybox\nRUN --mount=type=cache,id=buildah-cache-lockfiles,target=/l true\n", 2, "keeps its cache locks"},
		"inside buildah's lock tree":           {"FROM busybox\nRUN --mount=type=cache,id=/buildah-cache-lockfiles/root,target=/l true\n", 2, "keeps its cache locks"},
	} {
		t.Run(name, func(t *testing.T) {
			r := refusalOf(t, checkContainerfileText(c.df))
			if r.line != c.line || !strings.Contains(r.reason, c.want) {
				t.Fatalf("refused at line %d: %q; want line %d naming %q", r.line, r.reason, c.line, c.want)
			}
		})
	}
	for name, df := range map[string]string{
		// compose and the docker CLI: the inner cache first, the outer later.
		"inner first, outer later":    "FROM golang\nRUN --mount=type=cache,target=/root/.cache/go-build go build\nRUN --mount=type=cache,target=/root/.cache golangci-lint run\n",
		"nested in one RUN":           "FROM golang\nRUN --mount=type=cache,target=/root/.cache --mount=type=cache,target=/root/.cache/go-build true\n",
		"the same id again":           "FROM python\nRUN --mount=type=cache,id=/root/.cache/pip,target=/a true\nRUN --mount=type=cache,target=/root/.cache/pip true\n",
		"siblings":                    "FROM python\nRUN --mount=type=cache,target=/root/.cache/pip true\nRUN --mount=type=cache,target=/root/.cache/uv true\n",
		"a prefix that is not a dir":  "FROM python\nRUN --mount=type=cache,id=pip,target=/a true\nRUN --mount=type=cache,id=pip-3.12/x,target=/b true\n",
		"one platform per build":      "FROM debian\nARG TARGETPLATFORM\nRUN --mount=type=cache,id=m-$TARGETPLATFORM,target=/a true\nRUN --mount=type=cache,id=m-$TARGETPLATFORM,target=/b true\n",
		"an ONBUILD outer cache":      "FROM busybox\nONBUILD RUN --mount=type=cache,id=/root,target=/r true\nRUN --mount=type=cache,id=/root/.cache,target=/h true\n",
		"a bind mount is not a cache": "FROM busybox\nRUN --mount=type=bind,target=/root true\nRUN --mount=type=cache,target=/root/.cache true\n",
	} {
		t.Run(name, func(t *testing.T) {
			if err := checkContainerfileText(df); err != nil {
				t.Fatalf("refused: %v", err)
			}
		})
	}
}

// The scan hands the host the paths the build's caches take: every RUN's (not
// ONBUILD's), relative to the cache dir, on every platform, each once.
func TestContainerfileScanListsTheCacheIds(t *testing.T) {
	scan, err := scanContainerfileText("FROM golang\nWORKDIR /src\nARG TARGETARCH\n" +
		"RUN --mount=type=cache,target=/root/.cache/go-build --mount=type=cache,id=mod-$TARGETARCH,target=/go/pkg/mod " +
		"--mount=type=bind,target=/x --mount=type=cache,target=node_modules true\n" +
		"ONBUILD RUN --mount=type=cache,id=onbuild,target=/o true\n")
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"mod-amd64", "mod-arm64", "root/.cache/go-build", "src/node_modules"}
	if !scan.cacheMounts || scan.unplaced || !reflect.DeepEqual(scan.ids, want) {
		t.Fatalf("scan %+v, want cache mounts with ids %q", scan, want)
	}
	if scan, err := scanContainerfileText("FROM alpine\nRUN --mount=type=bind,target=/x true\nONBUILD RUN --mount=type=cache,target=/c true\n"); err != nil || scan.cacheMounts {
		t.Fatalf("no cache mount in this build: %+v %v", scan, err)
	}
	// A relative target after a WORKDIR built from a variable has no known path.
	if scan, err := scanContainerfileText("FROM alpine\nWORKDIR $HOME\nRUN --mount=type=cache,target=c true\n"); err != nil || !scan.unplaced {
		t.Fatalf("unplaced cache: %+v %v", scan, err)
	}
}

// The escape directive changes what continues a line. Read it wrong in either
// direction and a RUN's flags land in some other instruction.
func TestContainerfileGuardFollowsTheEscapeDirective(t *testing.T) {
	// With escape=`, a trailing backslash ends nothing: line 4 is its own RUN.
	r := refusalOf(t, checkContainerfileText("# escape=`\nFROM alpine\nRUN echo hi \\\nRUN --mount=type=cache,id=../x,target=/c true\n"))
	if r.line != 4 {
		t.Fatalf("refused at line %d, want 4", r.line)
	}
	// …and a backtick continues it.
	if r := refusalOf(t, checkContainerfileText("# ESCAPE = `\nFROM alpine\nRUN `\n  --mount=type=cache,id=../x,target=/c true\n")); r.line != 3 {
		t.Fatalf("refused at line %d, want 3", r.line)
	}
	// A directive below the first line is a comment: the backslash still
	// continues, and the flags belong to the RUN on line 3.
	if r := refusalOf(t, checkContainerfileText("FROM alpine\n# escape=`\nRUN \\\n  --mount=type=cache,id=../x,target=/c true\n")); r.line != 3 {
		t.Fatalf("refused at line %d, want 3", r.line)
	}
	// A byte-order mark does not hide the directive.
	refusalOf(t, checkContainerfileText("\uFEFF# escape=`\nFROM alpine\nRUN echo \\\nRUN --mount=type=cache,id=../x,target=/c true\n"))
}

// What Dockerfiles in the wild do with cache mounts, and everything that only
// looks like a ".." mount, builds as before.
func TestContainerfileGuardAllowsOrdinaryMounts(t *testing.T) {
	for name, df := range map[string]string{
		// BuildKit's default id is the target path; absolute ids are common.
		"absolute id":                    "FROM python\nRUN --mount=type=cache,id=/root/.cache/pip,target=/root/.cache/pip pip install -r r.txt\n",
		"plain id":                       "FROM python\nRUN --mount=type=cache,id=pip,target=/root/.cache/pip,sharing=locked pip install x\n",
		"no id":                          "FROM node\nRUN --mount=type=cache,target=/root/.npm npm ci\n",
		"uid gid mode":                   "FROM node\nRUN --mount=type=cache,target=/home/node/.npm,uid=1000,gid=1000,mode=0755 npm ci\n",
		"bind":                           "FROM golang\nRUN --mount=type=bind,source=go.sum,target=go.sum --mount=type=bind,source=go.mod,target=go.mod go mod download\n",
		"bind from":                      "FROM alpine AS b\nFROM alpine\nRUN --mount=type=bind,from=b,source=/etc,target=/b true\n",
		"secret":                         "FROM node\nRUN --mount=type=secret,id=npmrc,target=/root/.npmrc npm ci\n",
		"tmpfs":                          "FROM alpine\nRUN --mount=type=tmpfs,target=/tmp true\n",
		"ssh":                            "FROM alpine\nRUN --mount=type=ssh git clone git@example.com:x/y\n",
		"propagation":                    "FROM alpine\nRUN --mount=type=bind,source=.,target=/s,bind-propagation=rprivate true\n",
		"network flag":                   "FROM alpine\nRUN --network=none true\n",
		"variable in --network":          "FROM alpine\nARG NET=none\nRUN --network=$NET true\n",
		".. in the command":              "FROM alpine\nRUN --mount=type=cache,id=pip,target=/root/.cache/pip cd .. && ls ../x && echo id=../x\n",
		"$ in the command":               "FROM alpine\nRUN --mount=type=cache,target=/c echo \"$HOME\" '$X' \\$Y\n",
		"mount text after the flags end": "FROM alpine\nRUN echo --mount=type=cache,id=../x\n",
		"a quoted word is not a flag":    "FROM alpine\nRUN \"--mount=type=cache,id=../x,target=/c\" true\n",
		"bare -- ends the flags":         "FROM alpine\nRUN -- --mount=type=cache,id=../x,target=/c\n",
		"mount text in a comment":        "FROM alpine\n# RUN --mount=type=cache,id=../x,target=/c true\nRUN true\n",
		"mount text in an ENV":           "FROM alpine\nENV X=\"--mount=type=cache,id=../x\"\n",
		"a dir named ...":                "FROM alpine\nRUN --mount=type=cache,id=.../x,target=/c true\n",
		"shell shift and here-string":    "FROM alpine\nRUN echo $((1 << 2)) && cat <<< \"x\"\n",
		"json form":                      "FROM alpine\nRUN --mount=type=cache,target=/c [\"sh\", \"-c\", \"ls ..\"]\n",
		"empty file":                     "",
	} {
		t.Run(name, func(t *testing.T) {
			if err := checkContainerfileText(df); err != nil {
				t.Fatalf("refused an ordinary Containerfile: %v", err)
			}
		})
	}
}

// The guard reads the file podman reads: after expandHeredocs. A heredoc body
// is a context file by then, so text in it is never taken for a RUN flag.
func TestContainerfileGuardReadsTheExpandedFile(t *testing.T) {
	dir := t.TempDir()
	df := filepath.Join(dir, "Dockerfile")
	src := "FROM alpine\n" +
		"RUN <<EOF\n" +
		"echo \"RUN --mount=type=cache,id=../x,target=/c true\"\n" +
		"RUN --mount=type=cache,id=../x,target=/c true\n" +
		"EOF\n" +
		"COPY <<'NOTE' /etc/note\n" +
		"--mount=type=cache,id=../x\n" +
		"NOTE\n" +
		"RUN --mount=type=cache,id=pip,target=/root/.cache/pip true\n"
	if err := os.WriteFile(df, []byte(src), 0o644); err != nil {
		t.Fatal(err)
	}
	if changed, err := expandHeredocs(df, dir); err != nil || !changed {
		t.Fatalf("expandHeredocs: changed=%v err=%v", changed, err)
	}
	if err := checkContainerfile(df); err != nil {
		t.Fatalf("a heredoc body was read as an instruction: %v", err)
	}
	// Unexpanded, the same file is refused: the guard must never run first.
	if checkContainerfileText(src) == nil {
		t.Fatal("the unexpanded file passed; it holds a heredoc this check cannot read as podman would")
	}
}

func TestContainerfileGuardRefusesACppContainerfile(t *testing.T) {
	p := filepath.Join(t.TempDir(), "Containerfile.in")
	if err := os.WriteFile(p, []byte("FROM alpine\n#define M --mount=type=cache,id=..\nRUN M/x true\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	r := refusalOf(t, checkContainerfile(p))
	if r.line != 0 || !strings.Contains(r.reason, "cpp") {
		t.Fatalf("got %v", r)
	}
	if got := r.Error(); !strings.HasPrefix(got, containerfileRefusedPrefix+": ") {
		t.Fatalf("error %q", got)
	}
}

// The flags are split as imagebuilder's extractBuilderFlags splits them.
func TestSplitBuilderFlagsMatchesTheParser(t *testing.T) {
	for _, c := range []struct {
		in    string
		flags []string
		rest  string
	}{
		{"--a=1 --b=2 cmd x", []string{"--a=1", "--b=2"}, "cmd x"},
		{"  --a='x y' cmd", []string{"--a=x y"}, "cmd"},
		{`--a="q\"q" cmd`, []string{`--a=q"q`}, "cmd"},
		{`--a=x\ y cmd`, []string{"--a=x y"}, "cmd"},
		{"--a=1 -- --b=2", []string{"--a=1"}, " --b=2"},
		{"-x --a=1", nil, "-x --a=1"},
		{"--a=1", []string{"--a=1"}, ""},
		{"--a=''", []string{"--a="}, ""},
		{"--a=1\t\v--b=2 c", []string{"--a=1", "--b=2"}, "c"},
		{"cmd --a=1", nil, "cmd --a=1"},
	} {
		rest, flags := splitBuilderFlags(c.in)
		if rest != c.rest || !reflect.DeepEqual(flags, c.flags) {
			t.Errorf("splitBuilderFlags(%q) = %q, %q; want %q, %q", c.in, rest, flags, c.rest, c.flags)
		}
	}
}

// podmanBuildArgv is the one place every Dockerfile build gets its podman
// command: a refused Containerfile gets no argv, and nothing is handed to
// pt-builder for it.
func TestPodmanBuildArgvRefusesBeforeAnythingRuns(t *testing.T) {
	work := t.TempDir()
	df := filepath.Join(work, "Dockerfile")
	if err := os.WriteFile(df, []byte("FROM alpine\nRUN --mount=type=cache,id=../../x,target=/c true\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv(buildGuardEnv, "")
	for _, rootless := range []string{"", "1"} {
		t.Setenv(buildRootlessEnv, rootless)
		launcherDir(t)
		chowned := recordChowns(t)
		got, done, err := podmanBuildArgv("tpl_test", testCacheScope, work, df, nil)
		done()
		if got != nil || refusalOf(t, err).line != 2 {
			t.Fatalf("rootless=%q: argv %q, err %v; want the refusal and no argv", rootless, got, err)
		}
		if len(*chowned) != 0 {
			t.Fatalf("rootless=%q: a refused build chowned %q", rootless, *chowned)
		}
	}
}

// A refusal is the tenant's input failing the same way on every host: it must
// not page (isTenantBuildInputFault), with or without build output.
func TestAContainerfileRefusalDoesNotPage(t *testing.T) {
	err := checkContainerfileText("FROM alpine\nRUN --mount=type=cache,id=../x,target=/c true\n")
	if err == nil {
		t.Fatal("not refused")
	}
	for _, logs := range []string{"", err.Error()} {
		if !isTenantBuildInputFault("template.build_from_context", err.Error(), res(logs)) {
			t.Fatalf("logs %q: a Containerfile refusal pages", logs)
		}
	}
	whole := (&containerfileRefusal{reason: "x"}).Error()
	if !isTenantBuildInputFault("template.build_from_git", whole, nil) {
		t.Fatal("a whole-file refusal pages")
	}
	// The prefix only counts as the host's own verdict, at the start of errMsg.
	if isTenantBuildInputFault("template.build_from_context", "podman build: exit status 125 — "+err.Error(), res("")) {
		t.Fatal("a podman failure mentioning the prefix was taken for a refusal")
	}
}

// corpusRefusal runs a corpus file through the build's own pipeline (heredoc
// expansion, then the guard) in a scratch context.
func corpusRefusal(t *testing.T, path string) error {
	t.Helper()
	src, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	df := filepath.Join(dir, "Dockerfile")
	if err := os.WriteFile(df, src, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := expandHeredocs(df, dir); err != nil {
		t.Fatalf("%s: expandHeredocs: %v", path, err)
	}
	return checkContainerfile(df)
}

// Public Dockerfiles that use RUN --mount (testdata/containerfile-corpus, a
// source URL at the top of each): uv, pnpm, npm, pip, Go, cargo, Maven,
// Composer, NuGet, apt, Next.js, Railway's documented id, Docker's own guides
// and reference, and multi-arch projects keying cache ids by TARGETPLATFORM or
// TARGETARCH. Prod's context builds are end users' own Dockerfiles; none of
// these may be refused.
func TestContainerfileGuardPassesThePublicCorpus(t *testing.T) {
	files, err := filepath.Glob("testdata/containerfile-corpus/*.Dockerfile")
	if err != nil {
		t.Fatal(err)
	}
	if len(files) < 25 {
		t.Fatalf("corpus has %d files, want at least 25", len(files))
	}
	for _, f := range files {
		t.Run(filepath.Base(f), func(t *testing.T) {
			src, _ := os.ReadFile(f)
			if !strings.Contains(string(src), "# source: http") || !strings.Contains(string(src), "--mount") {
				t.Fatalf("a corpus file needs a source URL and a RUN --mount")
			}
			if err := corpusRefusal(t, f); err != nil {
				t.Fatalf("refused: %v", err)
			}
		})
	}
}

// Real-world-shaped Dockerfiles that put ARG-declared variables (and platform
// args) in cache ids, the way moby, vllm, immich and airflow do.
func TestContainerfileGuardPassesArgVariablesInCacheIDs(t *testing.T) {
	files, err := filepath.Glob("testdata/containerfile-corpus/shaped/*.Dockerfile")
	if err != nil {
		t.Fatal(err)
	}
	if len(files) < 3 {
		t.Fatalf("want at least 3 shaped files, have %d", len(files))
	}
	for _, f := range files {
		t.Run(filepath.Base(f), func(t *testing.T) {
			src, _ := os.ReadFile(f)
			if !regexp.MustCompile(`--mount=type=cache,id=[^ ,]*\$`).Match(src) {
				t.Fatal("a shaped file must use a variable in a cache id")
			}
			if err := corpusRefusal(t, f); err != nil {
				t.Fatalf("refused: %v", err)
			}
		})
	}
}

// captureGuardLog sends the standard logger to a buffer for the test.
func captureGuardLog(t *testing.T) *bytes.Buffer {
	t.Helper()
	var buf bytes.Buffer
	old, flags := log.Writer(), log.Flags()
	log.SetOutput(&buf)
	log.SetFlags(0)
	t.Cleanup(func() { log.SetOutput(old); log.SetFlags(flags) })
	return &buf
}

// PT_BUILD_GUARD: enforce (the default, and anything that is not "observe")
// refuses; observe builds and writes one journal line with the reason.
func TestBuildGuardEnforceRefuses(t *testing.T) {
	work := t.TempDir()
	df := filepath.Join(work, "Dockerfile")
	if err := os.WriteFile(df, []byte("FROM alpine\nRUN --mount=type=cache,id=../../x,target=/c true\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	recordChowns(t)
	for _, mode := range []string{"", "enforce", "Observe", "observe-ish"} {
		t.Setenv(buildGuardEnv, mode)
		buf := captureGuardLog(t)
		got, done, err := podmanBuildArgv("tpl_enforce", testCacheScope, work, df, nil)
		done()
		if got != nil || refusalOf(t, err).line != 2 {
			t.Fatalf("%s=%q: argv %q err %v; want the refusal", buildGuardEnv, mode, got, err)
		}
		if want := "[build-guard] refused tpl_enforce: line 2: RUN --mount=type=cache: id \"../../x\""; !strings.HasPrefix(buf.String(), want) {
			t.Fatalf("%s=%q: journal %q, want it to start %q", buildGuardEnv, mode, buf.String(), want)
		}
	}
}

func TestBuildGuardObserveBuildsAndLogsOneLine(t *testing.T) {
	work := t.TempDir()
	df := filepath.Join(work, "Dockerfile")
	if err := os.WriteFile(df, []byte("FROM alpine\nRUN --mount=type=cache,id=../../x,target=/c true\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	recordChowns(t)
	withBuildCacheDirs(t)
	t.Setenv(buildGuardEnv, "observe")
	buf := captureGuardLog(t)
	got, done, err := podmanBuildArgv("tpl_observe", testCacheScope, work, df, nil)
	done()
	if err != nil || len(got) < 2 || got[len(got)-2] != "-f" || got[len(got)-1] != scopedCopy(t, got, df, testCacheScope) {
		t.Fatalf("observe: argv %q err %v; want the build to go ahead on %s", got, err, df)
	}
	lines := strings.Split(strings.TrimRight(buf.String(), "\n"), "\n")
	if len(lines) != 1 || !strings.HasPrefix(lines[0], "[build-guard] would refuse tpl_observe: line 2: RUN --mount=type=cache: id \"../../x\" has a \"..\" path component") {
		t.Fatalf("observe journal %q; want exactly one would-refuse line", buf.String())
	}
	// A whole-file refusal is observed the same way.
	in := filepath.Join(work, "Containerfile.in")
	if err := os.WriteFile(in, []byte("FROM alpine\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	buf.Reset()
	if _, done, err := podmanBuildArgv("tpl_observe", testCacheScope, work, in, nil); err != nil {
		t.Fatalf("observe .in: %v", err)
	} else {
		done()
	}
	if !strings.HasPrefix(buf.String(), "[build-guard] would refuse tpl_observe: a Containerfile whose name ends in .in") {
		t.Fatalf("observe .in journal %q", buf.String())
	}
	// Observe never hides a file the guard could not read, and a clean file
	// logs nothing.
	if _, _, err := podmanBuildArgv("tpl_observe", testCacheScope, work, filepath.Join(work, "missing"), nil); err == nil {
		t.Fatal("observe: a missing Containerfile was let through")
	}
	clean := plainContainerfile(t)
	buf.Reset()
	if _, done, err := podmanBuildArgv("tpl_observe", testCacheScope, work, clean, nil); err != nil || buf.Len() != 0 {
		t.Fatalf("observe on a clean file: err %v, journal %q", err, buf.String())
	} else {
		done()
	}
}

// Built images stay in the shared store tagged aec-build/<name>:<id>, and
// libimage looks a reference up locally before it pulls: FROM, COPY/ADD
// --from and a mount's from= must not name one, an image ID, or a transport
// that reads local storage.
func TestContainerfileGuardRefusesAnotherBuildsLocalImage(t *testing.T) {
	const id = "3f57d9401f8d42f986df300f0c69192fc41da28ccc8d797829467780db3dd741"
	for name, c := range map[string]struct{ df, want string }{
		"FROM":                      {"FROM aec-build/acme-app:123456\nRUN true\n", "FROM aec-build/acme-app:123456 names another build's local image; use a registry image"},
		"FROM via a global ARG":     {"ARG BASE=aec-build/other-app:42\nFROM ${BASE}\n", `FROM aec-build/other-app:42 names another build's local image; use a registry image (with BASE="aec-build/other-app:42")`},
		"FROM built from two ARGs":  {"ARG REPO=aec-build/x\nARG TAG=1\nFROM $REPO:$TAG AS base\n", "names another build's local image"},
		"FROM localhost/":           {"FROM localhost/aec-build/x:1\n", "FROM localhost/aec-build/x:1 names another build's local image"},
		"FROM mixed case":           {"FROM AEC-Build/X:1\n", "names another build's local image"},
		"localhost/ mixed case":     {"FROM LocalHost/Aec-Build/x\n", "names another build's local image"},
		"COPY --from":               {"FROM alpine\nCOPY --from=aec-build/x:1 /app /app\n", "COPY --from=aec-build/x:1 names another build's local image; use a registry image"},
		"COPY --from via ARG":       {"FROM alpine\nARG IMG=aec-build/x\nCOPY --chown=1:1 --from=$IMG /app /app\n", "COPY --from=aec-build/x names another build's local image"},
		"ADD --from":                {"FROM alpine\nADD --from=localhost/aec-build/x /a /b\n", "ADD --from=localhost/aec-build/x names another build's local image"},
		"bind mount from=":          {"FROM alpine\nRUN --mount=type=bind,from=aec-build/x:1,target=/x true\n", "RUN --mount from=aec-build/x:1 names another build's local image"},
		"cache mount from=":         {"FROM alpine\nRUN --mount=type=cache,from=localhost/aec-build/x,target=/c true\n", "names another build's local image"},
		"mount from= via ARG":       {"FROM alpine\nARG SRC=aec-build/x\nRUN --mount=from=$SRC,target=/x true\n", `RUN --mount from=aec-build/x names another build's local image; use a registry image (with SRC="aec-build/x")`},
		"ONBUILD COPY --from":       {"FROM alpine\nONBUILD COPY --from=aec-build/x /a /b\n", "names another build's local image"},
		"a full image ID":           {"FROM " + id + "\n", "FROM " + id + " names a local image by its ID; use a registry image"},
		"sha256: and an ID":         {"FROM sha256:" + id + "\n", "names a local image by its ID"},
		"a short ID":                {"FROM 3f57d9401f8d\n", "names a local image by its ID"},
		"COPY --from an ID":         {"FROM alpine\nCOPY --from=sha256:" + id + " /a /b\n", "names a local image by its ID"},
		"mount from= an ID":         {"FROM alpine\nRUN --mount=type=bind,from=" + id + ",target=/x true\n", "names a local image by its ID"},
		"an index past the stages":  {"FROM alpine\nCOPY --from=7 /a /b\n", "COPY --from=7 names a local image by its ID"},
		"the current stage's index": {"FROM alpine AS a\nFROM alpine\nCOPY --from=1 /a /b\n", "COPY --from=1 names a local image by its ID"},
		"containers-storage:":       {"FROM containers-storage:aec-build/x:1\n", "through the containers-storage: transport"},
		"oci-archive:":              {"FROM oci-archive:/var/lib/pt-builder/x.tar\n", "through the oci-archive: transport"},
		"COPY --from dir:":          {"FROM alpine\nCOPY --from=dir:/var/lib/pt-builder /a /b\n", "through the dir: transport"},
		"FROM an unset variable":    {"FROM ${BASE}\n", "variable BASE in FROM is not set in this Dockerfile; set it with ARG or ENV"},
		// docker:// names a registry, yet the rest is looked up locally first.
		"FROM docker://localhost/":  {"FROM docker://localhost/aec-build/x:T\n", "FROM docker://localhost/aec-build/x:T names another build's local image"},
		"FROM docker://aec-build/":  {"FROM docker://aec-build/x:T\n", "FROM docker://aec-build/x:T names another build's local image"},
		"COPY --from=docker://":     {"FROM alpine\nCOPY --from=docker://aec-build/x:T /a /b\n", "COPY --from=docker://aec-build/x:T names another build's local image"},
		"DOCKER:// in another case": {"FROM DOCKER://Localhost/Aec-Build/x:T\n", "names another build's local image"},
		"mount from=docker://":      {"FROM alpine\nRUN --mount=type=bind,from=docker://aec-build/x:T,target=/x true\n", "names another build's local image"},
		"docker:// and an image ID": {"FROM docker://sha256:" + id + "\n", "names a local image by its ID"},
	} {
		t.Run(name, func(t *testing.T) {
			r := refusalOf(t, checkContainerfileText(c.df))
			if !strings.Contains(r.reason, c.want) {
				t.Errorf("reason %q does not name %q", r.reason, c.want)
			}
		})
	}
	// The coordinator's wording, start to end of the reason.
	err := checkContainerfileText("FROM aec-build/acme-app:123456\n")
	if want := "Containerfile refused: line 1: FROM aec-build/acme-app:123456 names another build's local image; use a registry image"; err == nil || !strings.HasPrefix(err.Error(), want) {
		t.Fatalf("got %v, want it to start %q", err, want)
	}
}

// The tag a build commits its image under is not one another build can guess:
// 128 random bits, not the build's start time.
func TestLocalBuildTagIsRandom(t *testing.T) {
	re := regexp.MustCompile(`^aec-build/acme-app:[0-9a-f]{32}$`)
	seen := map[string]bool{}
	for i := 0; i < 1000; i++ {
		tag := localBuildTag("acme-app")
		if !re.MatchString(tag) || seen[tag] {
			t.Fatalf("tag %q: want aec-build/acme-app:<32 hex>, never repeated", tag)
		}
		seen[tag] = true
	}
	// The guard refuses every one of them as a FROM.
	if err := checkContainerfileText("FROM " + localBuildTag("acme-app") + "\n"); err == nil {
		t.Fatal("FROM a local build tag passed")
	}
}

func TestContainerfileGuardAllowsStagesAndRegistryImages(t *testing.T) {
	for name, df := range map[string]string{
		"named stage":            "FROM python:3.12 AS build\nRUN true\nFROM build AS test\nRUN --mount=type=bind,from=build,source=/a,target=/b true\nFROM alpine\nCOPY --from=build /a /b\nCOPY --from=Test /a /b\n",
		"stage index":            "FROM python:3.12 AS a\nFROM alpine\nCOPY --from=0 /x /y\nRUN --mount=type=bind,from=0,target=/x true\n",
		"a hex stage name":       "FROM alpine AS cafe\nFROM cafe\nCOPY --from=cafe /a /b\n",
		"docker.io library":      "FROM docker.io/library/python:3.12\n",
		"aec-build- in a name":   "FROM ghcr.io/x/aec-build-tools:1\n",
		"aec-build later":        "FROM ghcr.io/acme/aec-build/tools:1\nCOPY --from=registry.example.com/aec-build/x:1 /a /b\n",
		"a Docker Hub aec-build": "FROM docker.io/aec-build/x:1\nFROM aec-build-tools\n",
		"a digest":               "FROM python@sha256:3f57d9401f8d42f986df300f0c69192fc41da28ccc8d797829467780db3dd741\n",
		"docker:// a registry":   "FROM docker://docker.io/library/python:3.12\nCOPY --from=docker://ghcr.io/acme/tools:1 /a /b\n",
		"an ARG base":            "ARG BASE=python:3.12-slim\nFROM ${BASE} AS base\nARG GO=1.23\nFROM --platform=$BUILDPLATFORM golang:${GO}-alpine\n",
		"an ARG without default": "ARG BASE\nFROM ${BASE:-python:3.12}\n",
		"scratch":                "FROM scratch\nCOPY app /app\n",
		"COPY --from a registry": "FROM alpine\nCOPY --from=python:3.12 /usr/local/bin/python3 /x\nCOPY --from=docker.io/library/busybox:1 /bin/busybox /b\n",
		"mount from a registry":  "FROM alpine\nRUN --mount=type=bind,from=ghcr.io/acme/tools:1,source=/bin,target=/t true\n",
		// moby: buildah's ProcessWord cannot read ${VAR#pattern} and fails that
		// ARG, so the value never reaches the FROM.
		"an ARG buildah cannot read": "FROM alpine AS delve-supported\nARG TARGETPLATFORM\nARG DELVE_SUPPORTED=${TARGETPLATFORM#linux/amd64}\nFROM delve-${DELVE_SUPPORTED} AS delve\n",
	} {
		t.Run(name, func(t *testing.T) {
			if err := checkContainerfileText(df); err != nil {
				t.Fatalf("refused: %v", err)
			}
		})
	}
}

// PT_BUILD_GUARD=observe covers this rule like the others.
func TestBuildGuardObservesALocalImage(t *testing.T) {
	work := t.TempDir()
	df := filepath.Join(work, "Dockerfile")
	if err := os.WriteFile(df, []byte("FROM aec-build/acme-app:1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	recordChowns(t)
	withBuildCacheDirs(t)
	t.Setenv(buildGuardEnv, "observe")
	buf := captureGuardLog(t)
	if _, done, err := podmanBuildArgv("tpl_obs_img", testCacheScope, work, df, nil); err != nil {
		t.Fatalf("observe: %v", err)
	} else {
		done()
	}
	if want := "[build-guard] would refuse tpl_obs_img: line 1: FROM aec-build/acme-app:1 names another build's local image; use a registry image"; !strings.HasPrefix(buf.String(), want) {
		t.Fatalf("journal %q, want it to start %q", buf.String(), want)
	}
	t.Setenv(buildGuardEnv, "")
	if _, _, err := podmanBuildArgv("tpl_obs_img", testCacheScope, work, df, nil); err == nil {
		t.Fatal("enforce let FROM aec-build/... through")
	}
}
