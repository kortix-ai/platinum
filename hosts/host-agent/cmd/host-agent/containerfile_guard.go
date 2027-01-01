package main

// Refuse a Containerfile whose RUN --mount options buildah 1.33 mishandles.
//
// CVE-2024-9675. buildah 1.33.7 (internal/volumes GetCacheMount) places a cache
// mount at
//
//	filepath.Join(<cache dir>, filepath.Clean(id))
//
// and filepath.Clean keeps a leading "..", so `RUN --mount=type=cache,id=../..`
// bind-mounts a directory OUTSIDE the cache dir, read-write, into the RUN step.
// Builds run rootless as pt-builder (build_rootless.go) against one image store
// per host that every tenant's builds share, and the cache dir sits in that same
// home: such an id reaches other tenants' layers and in-flight build contexts,
// and anything else pt-builder can read or write. With from=<stage> the source
// is joined lexically inside the stage's root, but the mount then follows the
// symlinks the tenant left in that stage. Upstream fixed both in buildah 1.37.5
// (podman 5.2.5): the id is hashed and from= goes through copier.Eval. Ubuntu
// noble ships podman 4.9.3 / buildah 1.33.7 without either. Upgrading podman on
// the build hosts is the durable fix; until then the host refuses the input.
//
// Prod's context builds are mostly end users' own Dockerfiles, often written by
// an agent, so the guard refuses only what can actually leave the cache dir.
// On every RUN and ONBUILD RUN of the exact file podman will read
// (podmanBuildArgv runs this and then passes that file with -f), each --mount
// is read the way buildah reads it, and refused when:
//
//   - it is type=cache and its id, source or src has a ".." path component, or
//     any option holds NUL or a line break. An absolute id is fine: it is joined
//     UNDER the cache dir, and BuildKit's default id is the target path itself,
//     so Dockerfiles in the wild write id=/root/.cache/pip.
//   - a variable in it could make it so. imagebuilder runs every RUN flag
//     through ProcessWord (quotes, escapes, $VAR, ${VAR}, ${VAR:-w}, ${VAR:+w},
//     ${VAR:?w}) after the parser has unquoted it once, and buildah splits the
//     mount on commas only after that. ProcessWord is emulated here, and every
//     variable is given the value it has where the RUN reads it (cfVars.at):
//     its stage's ENV, or the ENV of the stage it is FROM, else an ARG of its
//     stage on an earlier line (the API passes no build args), on each
//     platform a build host can have. An ARG or ENV in another stage, or
//     further down, does not reach the RUN: there the name is unset and the
//     base image's ENV, which no Containerfile check can see, sets it, so a
//     variable no ARG or ENV sets where it is read is refused.
//   - a variable's value adds a ",", decides an option name or its "=", or
//     decides the mount type: that rewrites which options the mount has.
//   - it is type=cache with from=: its source resolves through the stage.
//   - bind-propagation= is not shared/rshared/private/rprivate/slave/rslave
//     (CVE-2024-9407, fixed in buildah 1.37.4: the value went straight into the
//     mount options).
//
// The same join follows symlinks: buildah MkdirAll's the source and bind-mounts
// it, and a RUN that mounts a cache can leave a link inside it. A cache whose
// path lies inside another's is then a way out, proven on Dev with
//
//	RUN --mount=type=cache,id=/root,target=/r ln -sfn / /r/.cache
//	RUN --mount=type=cache,id=/root/.cache,target=/host ls /host
//
// which listed the build host's /. A cache's path under the cache dir is its
// effective id: the id, or without one (or an empty one) the target, joined to
// the stage's WORKDIR when relative, cleaned, without its leading "/". buildah
// also MkdirAll's buildah-cache-lockfiles/<that path> under the same dir. So on
// every RUN (not ONBUILD) a cache mount is also refused when:
//
//   - its effective id is the cache dir itself ("/", ".", target=/): the RUN
//     could put a link anywhere under it;
//   - its effective id starts with buildah-cache-lockfiles: buildah's own lock
//     tree, which every cache's path is mirrored into;
//   - its effective id lies inside one that an EARLIER RUN of the file mounts:
//     buildah runs the stages one at a time in file order (podman build's
//     --jobs is 1), so only an earlier RUN can have left the link. Nested ids
//     in the other order, or in one RUN, are fine and common (compose and the
//     docker CLI mount /root/.cache/go-build, then /root/.cache).
//
// A link left by an earlier BUILD of the same org (the cache dir outlives it,
// build_cache.go) is the host's to remove, not this check's:
// sanitizeBuildCache walks every effective id of the file before podman runs,
// and claimBuildCache keeps builds whose ids nest from running at once.
//
// Every image reference is refused when it would resolve to a local image
// rather than a pull: FROM, COPY/ADD --from= and any --mount's from=, after
// the same variable resolution (FROM, which reads the ARGs before the first
// FROM and the platform args, is given every value an ARG or ENV before it
// assigns), unless it names an earlier stage of this file. Built images
// stay in the shared store tagged aec-build/<name>:<id> (localBuildTag), and
// libimage's LookupImage finds a local image before it pulls:
//
//   - aec-build/... or localhost/aec-build/..., in any case: another build's
//     image.
//   - an image ID: hex alone or sha256:<hex>, full or short. After the short
//     names, LookupImage tries the name as an ID prefix in local storage.
//   - a transport other than docker:// (containers-storage:, oci:,
//     oci-archive:, docker-archive:, dir:, docker-daemon:, sif:, tarball:,
//     ostree:), which reads local storage or files on the host.
//
// A docker:// prefix (any case) is taken off first: it names a registry, but
// with podman's default pull policy the rest is looked up locally all the same.
//
// and the whole file is refused for a heredoc expandHeredocs left in place (a
// builder that parses heredocs itself would take the following lines as the
// body while this check reads them as instructions) or a name ending in .in
// (buildah runs it through cpp, so the file it builds is not this file).
//
// The file is read the way imagebuilder's parser (the one buildah 1.33 uses)
// reads it: a "# escape=" directive on the first line, continued lines joined
// with the escape character dropped, comment and blank lines inside a
// continuation skipped, instruction names in any case, RUN flags split as
// extractBuilderFlags splits them, ARG and ENV as parseWords splits them.
// Nothing is rewritten: a refused build fails and names the line.
//
// PT_BUILD_GUARD=observe in host.env builds anyway and logs what would have been
// refused (guardContainerfile). Anything else, unset included, enforces.
//
// NOT covered, all from the base image, which only podman reads:
//   - ONBUILD triggers in its config: imagebuilder splices them in front of the
//     stage's own instructions (Builder.FromImage).
//   - its ENV overriding an ARG or platform arg of the same name: the RUN flags
//     are expanded against mergeEnv(args, env), and env wins. Refusing every
//     name only an ARG sets would refuse the multi-arch Dockerfiles that key
//     cache ids by $TARGETARCH (testdata/containerfile-corpus), and podman
//     image inspect cannot show ONBUILD (libimage ImageData.Config is the OCI
//     config) nor pin the image a later stage resolves, so both wait for
//     podman >= 5.2.5, which hashes the id.
//   - its WorkingDir, which a relative cache target with no id is joined to: it
//     is taken as "/" (a stage's own literal WORKDIRs are followed), and after
//     a WORKDIR built from a variable such a target is not checked for nesting
//     nor walked by sanitizeBuildCache.

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"os"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// containerfileRefusedPrefix starts every refusal. The control plane
// (apps/api/src/buildRetry.ts) and isTenantBuildInputFault key on it: the input
// is the tenant's, the same file fails the same way on every host, and it must
// not be retried or page anyone.
const containerfileRefusedPrefix = "Containerfile refused"

// buildGuardEnv is the operator's switch, read per build from the agent's
// environment (/etc/platinum/host.env), like the other PT_BUILD_* settings.
const buildGuardEnv = "PT_BUILD_GUARD"

// buildGuardObserve: PT_BUILD_GUARD=observe builds what the guard would refuse.
func buildGuardObserve() bool { return strings.TrimSpace(os.Getenv(buildGuardEnv)) == "observe" }

// containerfileRefusal is a Containerfile the host will not hand to podman.
type containerfileRefusal struct {
	line   int    // 1-based start line of the instruction; 0 for the file as a whole
	reason string // what is wrong and what to write instead
	instr  string // the instruction as the parser joined it
}

// detail is the refusal without its prefix: "line N: reason (in "…")".
func (r *containerfileRefusal) detail() string {
	if r.line == 0 {
		return r.reason
	}
	instr := r.instr
	if len(instr) > 200 {
		instr = instr[:200] + "…"
	}
	// strconv.Quote keeps the message on one line whatever the instruction holds.
	return fmt.Sprintf("line %d: %s (in %s)", r.line, r.reason, strconv.Quote(instr))
}

func (r *containerfileRefusal) Error() string {
	return containerfileRefusedPrefix + ": " + r.detail()
}

// guardContainerfile is the guard as a build runs it: the refusal under
// enforce (the default), nil and one journal line under observe. An error that
// is not a refusal (the file cannot be read) is returned either way. The scan
// is what the host needs from the file before podman runs (its cache ids); it
// is never nil when err is nil.
func guardContainerfile(templateID, path string) (*cfScan, error) {
	scan, err := scanContainerfile(path)
	var r *containerfileRefusal
	if !errors.As(err, &r) {
		return scan, err
	}
	if buildGuardObserve() {
		log.Printf("[build-guard] would refuse %s: %s", templateID, r.detail())
		return scan, nil
	}
	log.Printf("[build-guard] refused %s: %s", templateID, r.detail())
	return scan, err
}

// checkContainerfile refuses the Containerfile at path when buildah 1.33 would
// mount something outside its cache dir for it. It reads the file as it stands
// on disk, so it runs after expandHeredocs, just before podman.
func checkContainerfile(path string) error {
	_, err := scanContainerfile(path)
	return err
}

// scanContainerfile is checkContainerfile with what the host needs from the
// file (cfScan; nil only when the file could not be read).
func scanContainerfile(path string) (*cfScan, error) {
	if strings.HasSuffix(path, ".in") {
		return &cfScan{}, &containerfileRefusal{reason: "a Containerfile whose name ends in .in is run through cpp by this builder, " +
			"so it is not built as written; rename it (for example to Dockerfile)"}
	}
	src, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read the Containerfile to check it: %w", err)
	}
	return scanContainerfileText(string(src))
}

// checkContainerfileText is checkContainerfile on the file's contents.
func checkContainerfileText(src string) error {
	_, err := scanContainerfileText(src)
	return err
}

// cfScan is what the build host needs to know about a Containerfile's cache
// mounts beyond the verdict: sanitizeBuildCache walks ids, claimBuildCache
// keeps builds whose ids nest apart.
type cfScan struct {
	// cacheMounts: a RUN of this build (not an ONBUILD trigger) has a cache
	// mount without from=.
	cacheMounts bool
	// ids is every effective id (containerfile_guard.go's header) those mounts
	// can take, for every value their variables can hold: cleaned, relative to
	// the cache dir, sorted, each once.
	ids []string
	// unplaced: some mount's path is not a known path below the cache dir: a
	// relative target after a WORKDIR built from a variable, or (passed only
	// under PT_BUILD_GUARD=observe) the cache dir itself or an id with "..".
	unplaced bool
}

// scanContainerfileText checks every instruction and returns the first
// refusal. It reads the whole file even past one, so that under observe the
// scan still has every cache id of the build that goes ahead.
func scanContainerfileText(src string) (*cfScan, error) {
	ins, escape := containerfileInstructions(src)
	vars := collectVars(ins, escape)
	st := &cfStages{names: map[string]bool{}, idx: -1, workdirs: map[string]cfWorkdir{}, ids: map[string]bool{}}
	var first error
	for _, in := range ins {
		if err := checkInstruction(in, in.text, vars, st, false); err != nil && first == nil {
			first = err
		}
	}
	scan := &cfScan{cacheMounts: st.cacheMounts, unplaced: st.unplaced}
	for id := range st.ids {
		scan.ids = append(scan.ids, id)
	}
	sort.Strings(scan.ids)
	return scan, first
}

// cfStages is the build stages declared so far: each FROM ... AS <name>, and
// how many FROMs there have been; idx is the index of the stage being read
// (cfVarOp.stage), which an ONBUILD FROM does not start; its WORKDIR; and the
// cache mounts of the RUNs read so far.
type cfStages struct {
	names map[string]bool
	count int
	idx   int

	// wd is the current stage's working directory (cfWorkdir), and workdirs
	// each named stage's last one, which a stage FROM it starts with.
	wd        cfWorkdir
	stageName string // the current stage's name, lowercased ("" if unnamed)
	workdirs  map[string]cfWorkdir

	// runs is every RUN read so far with a cache mount, in file order.
	runs        []cfCacheRun
	cacheMounts bool
	ids         map[string]bool
	unplaced    bool
}

// cfWorkdir is a stage's WORKDIR as imagebuilder keeps it: an absolute path,
// or unknown once a WORKDIR was built from a variable. A stage FROM an image
// starts at "/" (the image's own WorkingDir is not visible here).
type cfWorkdir struct {
	path    string
	unknown bool
}

// cfCacheRun is one RUN's cache mounts: every effective id they can take, on
// each platform (cfWorlds).
type cfCacheRun struct {
	line     int
	ids      []map[string]bool
	cache    bool // it has a cache mount (without from=)
	unplaced bool // one whose path is not known (cfScan.unplaced)
}

// isStage reports whether ref names an earlier stage: by name, or (where
// allowed) by the index of a stage before the current one. Any other number
// is not a stage: buildah would look it up as an image (an ID prefix).
func (st *cfStages) isStage(ref string, allowIndex bool) bool {
	if st.names[strings.ToLower(ref)] {
		return true
	}
	if !allowIndex || ref == "" || strings.Trim(ref, "0123456789") != "" {
		return false
	}
	n, err := strconv.Atoi(ref)
	return err == nil && n < st.count-1
}

// localTransports are the image transports (containers/image alltransports)
// that read local storage or host files instead of a registry.
var localTransports = map[string]bool{
	"containers-storage": true, "oci": true, "oci-archive": true, "docker-archive": true, "dir": true,
	"docker-daemon": true, "sif": true, "tarball": true, "ostree": true,
}

// localBuildTag is the tag a Dockerfile build commits its image under in the
// shared store: aec-build/<name>:<128 random bits, hex>. The guard refuses any
// reference to it; the tag is also not one another build could guess (it was
// UnixNano % 1e9, the build's start time).
func localBuildTag(name string) string {
	var b [16]byte
	rand.Read(b[:]) // never fails (crypto/rand, Go 1.24+)
	return "aec-build/" + name + ":" + hex.EncodeToString(b[:])
}

// localImageRef says how ref would resolve to a local image or file instead of
// a registry pull, or "" when it would be pulled.
func localImageRef(ref string) string {
	r := strings.ToLower(strings.TrimSpace(ref))
	// docker:// names a registry, but libimage still looks the rest of the
	// name up in local storage first (pull policy missing).
	for strings.HasPrefix(r, "docker://") {
		r = strings.TrimPrefix(r, "docker://")
	}
	if r == "" {
		return ""
	}
	if i := strings.IndexByte(r, ':'); i > 0 && localTransports[r[:i]] {
		return fmt.Sprintf("reads a local image or file through the %s: transport", r[:i])
	}
	if strings.HasPrefix(r, "aec-build/") || strings.HasPrefix(r, "localhost/aec-build/") {
		return "names another build's local image"
	}
	if id := strings.TrimPrefix(r, "sha256:"); id != "" && strings.Trim(id, "0123456789abcdef") == "" {
		return "names a local image by its ID"
	}
	return ""
}

// withValues is " (with X="v", ...)" for the variables an assignment used.
func withValues(names []string, a map[string]string) string {
	if len(names) == 0 {
		return ""
	}
	parts := make([]string, len(names))
	for i, n := range names {
		parts[i] = fmt.Sprintf("%s=%q", n, a[n])
	}
	return " (with " + strings.Join(parts, ", ") + ")"
}

// cfWordVars is what the variables of one word can hold, as options returns
// it: the values to try for each, or the variable that cannot be checked.
type cfWordVars struct {
	opts    map[string][]string
	names   []string
	bad     string // the variable that cannot be checked
	unknown string
	unset   bool // bad is not set where the word is read
}

// fromVars is what the variables of a FROM word can hold: every value an ARG
// or ENV before the line gives them, and the platform values.
func fromVars(vars *cfVars, segs []swSeg, line int) []cfWordVars {
	opts, names, bad, unknown := vars.options(segs, line)
	return []cfWordVars{{opts: opts, names: names, bad: bad, unknown: unknown, unset: unknown != "" && vars.candidates(bad, line) == nil}}
}

// stageVars is what the variables of a word read by a RUN flag or COPY --from
// of stage at line hold, one cfWordVars per platform (cfWorlds).
func stageVars(vars *cfVars, segs []swSeg, stage, line int) []cfWordVars {
	out := make([]cfWordVars, len(cfWorlds))
	for w := range cfWorlds {
		o := &out[w]
		o.opts, o.names, o.bad, o.unknown, o.unset = vars.optionsAt(segs, stage, line, w)
	}
	return out
}

// checkImageRef refuses an image reference (label + ref reads like the
// instruction: "FROM ", "COPY --from=") that resolves to a local image, for
// any value its variables can take.
func checkImageRef(in cfInstruction, label string, segs []swSeg, worlds []cfWordVars, vars *cfVars, st *cfStages, allowIndex bool) error {
	refuse := func(format string, args ...any) error {
		return &containerfileRefusal{line: in.line, instr: in.text, reason: fmt.Sprintf(format, args...)}
	}
	what := strings.TrimRight(label, " =")
	for _, wv := range worlds {
		if wv.bad != "" {
			return refuse("%s", vars.varRefusal(wv.bad, what, wv.unknown, wv.unset))
		}
	}
	for _, wv := range worlds {
		if err := checkImageRefValues(label, segs, wv, st, allowIndex, refuse); err != nil {
			return err
		}
	}
	return nil
}

// checkImageRefValues is checkImageRef for one set of values.
func checkImageRefValues(label string, segs []swSeg, wv cfWordVars, st *cfStages, allowIndex bool, refuse func(string, ...any) error) error {
	what := strings.TrimRight(label, " =")
	names := wv.names
	var bad error
	if !forEachAssignment(names, wv.opts, maxCombinations, func(a map[string]string) bool {
		out, ok := evalShellWord(segs, func(n string) string { return a[n] })
		if !ok {
			return true
		}
		ref := string(runesOf(out))
		if st.isStage(ref, allowIndex) {
			return true
		}
		if why := localImageRef(ref); why != "" {
			bad = refuse("%s%s %s; use a registry image%s", label, ref, why, withValues(names, a))
			return false
		}
		return true
	}) {
		return refuse("the variables in %s can take more than %d combinations of values; write it out", what, maxCombinations)
	}
	return bad
}

// splitFlag parses a flag the way ProcessWord reads it and splits it at the
// first "=" written in the Dockerfile. ok is false when a variable comes
// before that "=", so it could decide which flag this is.
func splitFlag(flag string) (name string, value []swSeg, hasValue, ok bool, err error) {
	segs, err := parseShellWord(latin1Runes(flag))
	if err != nil {
		return "", nil, false, false, err
	}
	var n []rune
	for _, s := range segs {
		switch {
		case hasValue:
			value = append(value, s)
		case s.isVar:
			return "", nil, false, false, nil
		default:
			for j, r := range s.lit {
				if r == '=' {
					hasValue = true
					if rest := s.lit[j+1:]; len(rest) > 0 {
						value = append(value, swSeg{lit: rest})
					}
					break
				}
				n = append(n, r)
			}
		}
	}
	return string(n), value, hasValue, true, nil
}

// cfInstruction is one logical instruction: its first and last physical line and
// the text the parser dispatches on. open: src ends in its continuation.
type cfInstruction struct {
	line int
	text string
	last int
	open bool
}

var (
	// imagebuilder's tokenEscapeCommand, matched against the lowercased line.
	escapeDirectiveRe = regexp.MustCompile("^#[ \t]*escape[ \t]*=[ \t]*(.).*$")
	// imagebuilder's tokenWhitespace: what separates an instruction from its
	// arguments.
	instructionWSRe = regexp.MustCompile("[\t\v\f\r ]+")
	// BuildKit's heredoc word (parser.ParseHeredoc), which imagebuilder applies
	// to every whitespace-separated word of a RUN, COPY or ADD.
	heredocWordRe = regexp.MustCompile(`^(\d*)<<(-?)([^<]*)$`)
)

// containerfileInstructions splits src into instructions as imagebuilder's
// parser.Parse does (bufio.ScanLines, BOM, escape directive, continuations,
// comments), and returns the escape character in effect. It never consumes
// heredoc bodies; checkInstruction refuses any heredoc still there instead.
func containerfileInstructions(src string) ([]cfInstruction, byte) {
	lines := strings.Split(src, "\n")
	if lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1] // ScanLines emits no token after a final newline
	}
	for i := range lines {
		lines[i] = strings.TrimSuffix(lines[i], "\r") // ScanLines drops one CR before LF
	}

	escape := byte('\\')
	directives, escapeSeen := true, false
	// Parser directives are read until the first line that is not one.
	directive := func(tok string) {
		if !directives {
			return
		}
		if m := escapeDirectiveRe.FindStringSubmatch(strings.ToLower(tok)); m != nil && !escapeSeen {
			escapeSeen = true
			if m[1] == "`" || m[1] == `\` {
				escape = m[1][0]
			} // anything else fails the build in buildah itself
			return
		}
		directives = false
	}
	// tokenComment is `^#.*$`: a line starting with # is emptied.
	trimComment := func(s string) string {
		if strings.HasPrefix(s, "#") {
			return ""
		}
		return s
	}
	// lineContinuationRegex: the escape character, then only blanks and tabs.
	trimContinuation := func(s string) (string, bool) {
		t := strings.TrimRight(s, " \t")
		if strings.HasSuffix(t, string(escape)) {
			return t[:len(t)-1], false
		}
		return s, true
	}

	var out []cfInstruction
	for i := 0; i < len(lines); i++ {
		tok := lines[i]
		if i == 0 {
			tok = strings.TrimPrefix(tok, "\xef\xbb\xbf") // utf8bom
		}
		tok = strings.TrimLeftFunc(tok, unicode.IsSpace)
		directive(tok)
		tok = trimComment(tok)
		start := i + 1
		line, end := trimContinuation(tok)
		if end && line == "" {
			continue
		}
		for !end && i+1 < len(lines) {
			i++
			raw := lines[i]
			directive(raw)
			raw = trimComment(raw)
			// isEmptyContinuationLine: blank, or a comment however indented.
			if trimComment(strings.TrimLeftFunc(raw, unicode.IsSpace)) == "" {
				continue
			}
			var c string
			c, end = trimContinuation(raw)
			line += c
		}
		out = append(out, cfInstruction{line: start, text: line, last: i + 1, open: !end})
	}
	return out, escape
}

// splitBuilderFlags takes the leading --flags off an instruction's arguments,
// following imagebuilder's extractBuilderFlags byte for byte: a word ends at
// whitespace, ' and " quote, a backslash takes the next byte literally, and the
// flags stop at the first word that does not start with "--" or at a bare "--".
// extractBuilderFlags appends each byte as a rune; latin1Runes does the same
// before ProcessWord sees the flag.
func splitBuilderFlags(line string) (rest string, flags []string) {
	const (
		inSpaces = iota
		inWord
		inQuote
	)
	phase := inSpaces
	var word []byte
	var quote byte
	blankOK := false
	for pos := 0; pos <= len(line); pos++ {
		var ch byte
		if pos != len(line) {
			ch = line[pos]
		}
		if phase == inSpaces {
			if pos == len(line) {
				break
			}
			if unicode.IsSpace(rune(ch)) {
				continue
			}
			if ch != '-' || pos+1 == len(line) || line[pos+1] != '-' {
				return line[pos:], flags
			}
			phase = inWord
		}
		if pos == len(line) {
			if string(word) != "--" && (blankOK || len(word) > 0) {
				flags = append(flags, string(word))
			}
			break
		}
		if phase == inWord {
			if unicode.IsSpace(rune(ch)) {
				phase = inSpaces
				if string(word) == "--" {
					return line[pos:], flags
				}
				if blankOK || len(word) > 0 {
					flags = append(flags, string(word))
				}
				word, blankOK = nil, false
				continue
			}
			if ch == '\'' || ch == '"' {
				quote, blankOK, phase = ch, true, inQuote
				continue
			}
			if ch == '\\' {
				if pos+1 == len(line) {
					continue
				}
				pos++
				ch = line[pos]
			}
			word = append(word, ch)
			continue
		}
		// inQuote
		if ch == quote {
			phase = inWord
			continue
		}
		if ch == '\\' {
			if pos+1 == len(line) {
				phase = inWord
				continue
			}
			pos++
			ch = line[pos]
		}
		word = append(word, ch)
	}
	return "", flags
}

// latin1Runes is a flag as extractBuilderFlags hands it on: one rune per byte.
func latin1Runes(s string) []rune {
	r := make([]rune, len(s))
	for i := 0; i < len(s); i++ {
		r[i] = rune(s[i])
	}
	return r
}

// parseWords splits ARG and ENV arguments as imagebuilder's parseWords does:
// at unquoted whitespace, quotes and escape sequences kept for ProcessWord.
func parseWords(rest string, escape rune) []string {
	const (
		inSpaces = iota
		inWord
		inQuote
	)
	var words []string
	phase := inSpaces
	word := ""
	quote := rune(0)
	blankOK := false
	var ch rune
	var w int
	for pos := 0; pos <= len(rest); pos += w {
		if pos != len(rest) {
			ch, w = utf8.DecodeRuneInString(rest[pos:])
		}
		if phase == inSpaces {
			if pos == len(rest) {
				break
			}
			if unicode.IsSpace(ch) {
				continue
			}
			phase = inWord
		}
		if pos == len(rest) {
			if blankOK || len(word) > 0 {
				words = append(words, word)
			}
			break
		}
		if phase == inWord {
			if unicode.IsSpace(ch) {
				phase = inSpaces
				if blankOK || len(word) > 0 {
					words = append(words, word)
				}
				word, blankOK = "", false
				continue
			}
			if ch == '\'' || ch == '"' {
				quote, blankOK, phase = ch, true, inQuote
			}
			if ch == escape {
				if pos+w == len(rest) {
					continue
				}
				word += string(ch)
				pos += w
				ch, w = utf8.DecodeRuneInString(rest[pos:])
			}
			word += string(ch)
			continue
		}
		// inQuote
		if ch == quote {
			phase = inWord
		}
		if ch == escape && quote != '\'' {
			if pos+w == len(rest) {
				phase = inWord
				continue
			}
			pos += w
			word += string(ch)
			ch, w = utf8.DecodeRuneInString(rest[pos:])
		}
		word += string(ch)
	}
	return words
}

// ---- imagebuilder's ProcessWord, as data -----------------------------------

const swEOF rune = -1

// swSeg is one piece of a word as ProcessWord reads it: literal text, or a
// variable reference with an optional :+ :- :? modifier and its word.
type swSeg struct {
	isVar bool
	lit   []rune
	name  string
	mod   rune
	word  []swSeg
}

type swParser struct {
	r   []rune
	pos int
}

func (p *swParser) peek() rune {
	if p.pos >= len(p.r) {
		return swEOF
	}
	return p.r[p.pos]
}

func (p *swParser) next() rune {
	ch := p.peek()
	if ch != swEOF {
		p.pos++
	}
	return ch
}

func addLit(out []swSeg, ch rune) []swSeg {
	if n := len(out); n > 0 && !out[n-1].isVar {
		out[n-1].lit = append(out[n-1].lit, ch)
		return out
	}
	return append(out, swSeg{lit: []rune{ch}})
}

// parseShellWord reads w as imagebuilder's ProcessWord does (shell_parser.go).
func parseShellWord(w []rune) ([]swSeg, error) {
	p := &swParser{r: w}
	return p.word(swEOF)
}

// word is processStopOn: quotes, $, and backslash escapes, until stop.
func (p *swParser) word(stop rune) ([]swSeg, error) {
	var out []swSeg
loop:
	for p.peek() != swEOF {
		ch := p.peek()
		if stop != swEOF && ch == stop {
			p.next()
			return out, nil
		}
		switch ch {
		case '\'': // all as-is up to the next '
			p.next()
			for {
				c := p.next()
				if c == '\'' {
					break
				}
				if c == swEOF {
					return nil, errors.New("unterminated single quote")
				}
				out = addLit(out, c)
			}
		case '"': // as-is up to the next ", but $ expands and \" \$ \\ escape
			p.next()
			for {
				c := p.peek()
				if c == '"' {
					p.next()
					break
				}
				if c == swEOF {
					return nil, errors.New("unterminated double quote")
				}
				if c == '$' {
					seg, err := p.dollar()
					if err != nil {
						return nil, err
					}
					out = append(out, seg)
					continue
				}
				c = p.next()
				if c == '\\' {
					n := p.peek()
					if n == swEOF {
						continue
					}
					if n == '"' || n == '$' || n == '\\' {
						c = p.next()
					}
				}
				out = addLit(out, c)
			}
		case '$':
			seg, err := p.dollar()
			if err != nil {
				return nil, err
			}
			out = append(out, seg)
		default:
			c := p.next()
			if c == '\\' {
				c = p.next()
				if c == swEOF {
					break loop // a trailing backslash is dropped
				}
			}
			out = addLit(out, c)
		}
	}
	if stop != swEOF {
		return nil, fmt.Errorf("no closing %c", stop)
	}
	return out, nil
}

// dollar is processDollar: $NAME, ${NAME}, ${NAME:+w}, ${NAME:-w}, ${NAME:?w}.
func (p *swParser) dollar() (swSeg, error) {
	p.next()
	if p.peek() == '{' {
		p.next()
		name := p.name()
		switch p.peek() {
		case '}':
			p.next()
			return swSeg{isVar: true, name: name}, nil
		case ':':
			p.next()
			mod := p.next()
			w, err := p.word('}')
			if err != nil {
				return swSeg{}, err
			}
			if mod != '+' && mod != '-' && mod != '?' {
				return swSeg{}, fmt.Errorf("unsupported modifier %q", mod)
			}
			return swSeg{isVar: true, name: name, mod: mod, word: w}, nil
		}
		return swSeg{}, errors.New("missing ':' in ${...}")
	}
	name := p.name()
	if name == "" {
		return swSeg{lit: []rune{'$'}}, nil
	}
	return swSeg{isVar: true, name: name}, nil
}

// name is processName: one leading digit, or letters, digits and _.
func (p *swParser) name() string {
	var name []rune
	for p.peek() != swEOF {
		ch := p.peek()
		if len(name) == 0 && unicode.IsDigit(ch) {
			return string(p.next())
		}
		if !unicode.IsLetter(ch) && !unicode.IsDigit(ch) && ch != '_' {
			break
		}
		name = append(name, p.next())
	}
	return string(name)
}

// swChar is one character ProcessWord produced, and the variable whose value
// it came from ("" for text written in the Dockerfile).
type swChar struct {
	r    rune
	from string
}

// evalShellWord is ProcessWord with the given values. ok is false where
// buildah fails the instruction (${X:?w} with X and w empty).
func evalShellWord(segs []swSeg, val func(string) string) (out []swChar, ok bool) {
	for _, s := range segs {
		if !s.isVar {
			for _, r := range s.lit {
				out = append(out, swChar{r: r})
			}
			continue
		}
		v := val(s.name)
		emit := func(v string) {
			for _, r := range v {
				out = append(out, swChar{r: r, from: s.name})
			}
		}
		switch s.mod {
		case 0:
			emit(v)
		case '+':
			if v != "" {
				w, wok := evalShellWord(s.word, val)
				if !wok {
					return nil, false
				}
				out = append(out, w...)
			}
		case '-', '?':
			if v != "" {
				emit(v)
				continue
			}
			w, wok := evalShellWord(s.word, val)
			if !wok || (s.mod == '?' && len(w) == 0) {
				return nil, false
			}
			out = append(out, w...)
		}
	}
	return out, true
}

// shellWordNames: variables whose value can appear in the result, and those
// only tested for being empty (${X:+w}).
func shellWordNames(segs []swSeg, value, test map[string]bool) {
	for _, s := range segs {
		if !s.isVar {
			continue
		}
		if s.mod == '+' {
			test[s.name] = true
		} else {
			value[s.name] = true
		}
		shellWordNames(s.word, value, test)
	}
}

// forEachAssignment calls fn with every combination of opts for names, and
// reports false without calling it when there are more than limit.
func forEachAssignment(names []string, opts map[string][]string, limit int, fn func(map[string]string) bool) bool {
	total := 1
	for _, n := range names {
		total *= len(opts[n])
		if total > limit {
			return false
		}
	}
	idx := make([]int, len(names))
	a := make(map[string]string, len(names))
	for {
		for i, n := range names {
			a[n] = opts[n][idx[i]]
		}
		if !fn(a) {
			return true
		}
		i := 0
		for ; i < len(names); i++ {
			idx[i]++
			if idx[i] < len(opts[names[i]]) {
				break
			}
			idx[i] = 0
		}
		if i == len(names) {
			return true
		}
	}
}

// ---- what a variable can hold ---------------------------------------------

// builtinArgValues are buildah's platform args (imagebuilder builtinBuildArgs):
// set from the build host's platform when declared with a bare ARG.
var builtinArgValues = map[string][]string{
	"TARGETPLATFORM": {"linux/amd64", "linux/arm64", "linux/arm64/v8"},
	"TARGETOS":       {"linux"},
	"TARGETARCH":     {"amd64", "arm64"},
	"TARGETVARIANT":  {"v8"},
	"BUILDPLATFORM":  {"linux/amd64", "linux/arm64", "linux/arm64/v8"},
	"BUILDOS":        {"linux"},
	"BUILDARCH":      {"amd64", "arm64"},
	"BUILDVARIANT":   {"v8"},
}

const (
	maxVarValues    = 64  // per variable
	maxCombinations = 256 // per mount, or per ARG/ENV value
)

// cfVars is every value the Dockerfile's ARG and ENV instructions give each
// name (top level only; ONBUILD ones do not run in this build).
type cfVars struct {
	assigned    map[string][]cfAssign
	declared    map[string]bool
	dynamicLine int // first ARG/ENV whose name is not written out; 0 if none
	memo        map[string]*cfCands

	// What a RUN flag or COPY --from reads (at): every ARG and ENV with its
	// build stage, and each stage's parent stage.
	ops    []cfVarOp
	stages []cfStage
	memoAt map[string]*cfCands
}

// cfVarOp is one name an ARG or ENV sets, in file order.
type cfVarOp struct {
	line     int
	stage    int // the build stage's index (FROMs before it, minus one); -1 before the first FROM
	env      bool
	name     string
	raw      string
	hasValue bool // ARG NAME=..., or any ENV; a bare ARG NAME has none
}

// cfStage is one FROM: the image word as written, and per platform (cfWorlds)
// the earlier stage it names, or -1 for an image.
type cfStage struct {
	name   string // AS <name>, lowercased
	image  string
	parent []int
}

// cfAssign is one ARG or ENV value, as written, and its line.
type cfAssign struct {
	line int
	raw  string
}

// cfCands is what a name can hold: values, or why that cannot be known.
type cfCands struct {
	values  []string
	unknown string
}

// anyLine asks what a name can hold at a RUN: every value the file gives it
// anywhere.
const anyLine = int(^uint(0) >> 1)

func collectVars(ins []cfInstruction, escape byte) *cfVars {
	v := &cfVars{assigned: map[string][]cfAssign{}, declared: map[string]bool{}, memo: map[string]*cfCands{}, memoAt: map[string]*cfCands{}}
	stage := -1
	add := func(line int, name, raw string, hasValue, env bool) {
		// ProcessWord runs on the name too: one built from $ or quotes could
		// be any name.
		if name == "" || strings.ContainsAny(name, `$'"\`) {
			if v.dynamicLine == 0 {
				v.dynamicLine = line
			}
			return
		}
		v.declared[name] = true
		if hasValue {
			v.assigned[name] = append(v.assigned[name], cfAssign{line, raw})
		}
		v.ops = append(v.ops, cfVarOp{line: line, stage: stage, env: env, name: name, raw: raw, hasValue: hasValue})
	}
	for _, in := range ins {
		parts := instructionWSRe.Split(strings.TrimSpace(in.text), 2)
		cmd := strings.ToLower(parts[0])
		if cmd == "from" {
			stage++
			st := cfStage{}
			if len(parts) == 2 {
				rest, _ := splitBuilderFlags(parts[1])
				words := instructionWSRe.Split(strings.TrimSpace(rest), -1)
				st.image = words[0]
				if len(words) == 3 && strings.EqualFold(words[1], "as") {
					st.name = strings.ToLower(words[2])
				}
			}
			v.stages = append(v.stages, st)
			continue
		}
		if (cmd != "arg" && cmd != "env") || len(parts) < 2 {
			continue
		}
		rest, _ := splitBuilderFlags(parts[1])
		rest = strings.TrimSpace(rest)
		words := parseWords(rest, rune(escape))
		if len(words) == 0 {
			continue
		}
		if cmd == "env" && !strings.Contains(words[0], "=") {
			// The old form, ENV NAME value with spaces (parseNameVal).
			if kv := instructionWSRe.Split(rest, 2); len(kv) == 2 {
				add(in.line, kv[0], kv[1], true, true)
			}
			continue
		}
		for _, w := range words {
			name, raw, hasValue := strings.Cut(w, "=")
			if cmd == "env" && !hasValue {
				continue // buildah fails this ENV
			}
			add(in.line, name, raw, hasValue, cmd == "env")
		}
	}
	for i := range v.stages {
		st := &v.stages[i]
		st.parent = make([]int, len(cfWorlds))
		for w := range cfWorlds {
			st.parent[w] = -1
			name := strings.ToLower(v.fromImage(st.image, w))
			for j := i - 1; j >= 0; j-- {
				if v.stages[j].name != "" && v.stages[j].name == name {
					st.parent[w] = j
					break
				}
			}
		}
	}
	return v
}

// candidates is every value name can hold before the given line: empty, its
// platform values, and each value an ARG or ENV on an earlier line gives it,
// expanded with what the names it uses could hold before THAT line (an
// instruction runs once, in file order, so ENV X=${X} reads the earlier X and
// never itself). nil when no ARG or ENV in the file declares it and it is not
// a platform arg: it can then come from the base image's ENV.
func (v *cfVars) candidates(name string, before int) *cfCands {
	builtin, isBuiltin := builtinArgValues[name]
	if !v.declared[name] && !isBuiltin {
		return nil
	}
	if v.dynamicLine != 0 {
		return &cfCands{unknown: fmt.Sprintf("line %d sets a variable whose name is built from a variable or quotes, so it could be %s", v.dynamicLine, name)}
	}
	key := name + "@" + strconv.Itoa(before)
	if c, ok := v.memo[key]; ok {
		return c
	}
	set := map[string]bool{"": true}
	for _, b := range builtin {
		set[b] = true
	}
	var c *cfCands
	for _, a := range v.assigned[name] {
		if a.line >= before {
			continue
		}
		vals, unknown := v.expand(a.raw, a.line)
		if unknown == "" && len(set)+len(vals) > maxVarValues {
			unknown = fmt.Sprintf("%s can take more than %d values", name, maxVarValues)
		}
		if unknown != "" {
			c = &cfCands{unknown: unknown}
			break
		}
		for _, x := range vals {
			set[x] = true
		}
	}
	if c == nil {
		c = &cfCands{}
		for x := range set {
			c.values = append(c.values, x)
		}
		sort.Strings(c.values)
	}
	v.memo[key] = c
	return c
}

// expand is every result of ProcessWord on an ARG or ENV value at line. A
// value ProcessWord cannot read (BuildKit's ${VAR#pattern}, an open quote)
// fails that instruction in buildah, so it is never the variable's value and
// adds none.
func (v *cfVars) expand(raw string, line int) ([]string, string) {
	segs, err := parseShellWord([]rune(raw))
	if err != nil {
		return nil, ""
	}
	opts, names, _, unknown := v.options(segs, line)
	if unknown != "" {
		return nil, unknown
	}
	set := map[string]bool{}
	if !forEachAssignment(names, opts, maxCombinations, func(a map[string]string) bool {
		if out, ok := evalShellWord(segs, func(n string) string { return a[n] }); ok {
			set[string(runesOf(out))] = true
		}
		return true
	}) {
		return nil, fmt.Sprintf("the value %q can expand in more than %d ways", raw, maxCombinations)
	}
	vals := make([]string, 0, len(set))
	for x := range set {
		vals = append(vals, x)
	}
	return vals, ""
}

// options is the values to try for each variable in segs, as they stand before
// the given line. A variable whose value can appear in the result must be
// known (else bad names it and unknown says why); one only tested for being
// empty (${X:+w}) needs only "empty" and "set".
func (v *cfVars) options(segs []swSeg, before int) (opts map[string][]string, names []string, bad, unknown string) {
	value, test := map[string]bool{}, map[string]bool{}
	shellWordNames(segs, value, test)
	opts = map[string][]string{}
	for _, n := range sortedKeys(value) {
		c := v.candidates(n, before)
		if c == nil {
			return nil, nil, n, fmt.Sprintf("%s is not set in this Dockerfile, so it can come from the base image", n)
		}
		if c.unknown != "" {
			return nil, nil, n, c.unknown
		}
		opts[n] = c.values
	}
	for n := range test {
		if _, done := opts[n]; done {
			continue
		}
		if c := v.candidates(n, before); c != nil && c.unknown == "" {
			opts[n] = c.values
		} else {
			opts[n] = []string{"", "1"}
		}
	}
	for n := range opts {
		names = append(names, n)
	}
	sort.Strings(names)
	return opts, names, "", ""
}

// ---- what a variable holds where a RUN flag or COPY --from reads it ---------
//
// imagebuilder expands a RUN flag, and COPY's --from, against mergeEnv(args,
// env): the stage's environment wins over its ARGs. Both are the stage's own,
// as they stand when the instruction runs:
//
//   - env: the base's ENV, then each ENV of the stage in order. A stage FROM an
//     earlier stage starts with that stage's environment (its committed image).
//     One FROM an image starts with the image's, which this check cannot see.
//   - args: only the names an ARG of THIS stage declared on an earlier line. A
//     bare ARG takes the value of the same ARG before the first FROM if there
//     is one, a platform arg its platform value; a later ARG of the same name
//     replaces an earlier one. An ARG in another stage, or below the
//     instruction, is not an ARG of it (Builder.AllowedArgs is per stage).
//
// No build args are passed, so every name has one value per build, given the
// build host's platform (cfWorlds, each checked). A name neither set here nor
// a platform arg is the base image's to set, so it is refused; and the base
// image's ENV still overrides a name only an ARG sets (the header's NOT
// covered).

// cfWorlds are the platforms a build host can have. The platform args take one
// of these sets of values for a whole build (imagebuilder builtinBuildArgs,
// from the host's platforms.DefaultSpec).
var cfWorlds = []map[string]string{
	{"TARGETPLATFORM": "linux/amd64", "TARGETOS": "linux", "TARGETARCH": "amd64", "TARGETVARIANT": "",
		"BUILDPLATFORM": "linux/amd64", "BUILDOS": "linux", "BUILDARCH": "amd64", "BUILDVARIANT": ""},
	{"TARGETPLATFORM": "linux/arm64/v8", "TARGETOS": "linux", "TARGETARCH": "arm64", "TARGETVARIANT": "v8",
		"BUILDPLATFORM": "linux/arm64/v8", "BUILDOS": "linux", "BUILDARCH": "arm64", "BUILDVARIANT": "v8"},
	{"TARGETPLATFORM": "linux/arm64", "TARGETOS": "linux", "TARGETARCH": "arm64", "TARGETVARIANT": "",
		"BUILDPLATFORM": "linux/arm64", "BUILDOS": "linux", "BUILDARCH": "arm64", "BUILDVARIANT": ""},
}

// targetPlatformParts: ARG TARGETPLATFORM=<os/arch[/variant]> also sets these
// (imagebuilder's arg), each to its part of the value.
var targetPlatformParts = map[string]int{"TARGETOS": 0, "TARGETARCH": 1, "TARGETVARIANT": 2}

// heading is the value an ARG before the first FROM gives name, as it stands
// before line (imagebuilder's HeadingArgs); ok is false when none sets one.
// Those ARGs see only each other and the platform args they declare.
func (v *cfVars) heading(name string, line, w int) (val string, ok bool) {
	for _, op := range v.ops {
		if op.stage != -1 || op.line >= line {
			break
		}
		if op.env || op.name != name {
			continue
		}
		if op.hasValue {
			segs, err := parseShellWord([]rune(op.raw))
			if err != nil {
				continue // buildah fails this ARG
			}
			out, _ := evalShellWord(segs, func(n string) string {
				h, _ := v.heading(n, op.line, w)
				return h
			})
			val, ok = string(runesOf(out)), true
		} else if b, isBuiltin := cfWorlds[w][name]; isBuiltin {
			val, ok = b, true
		}
	}
	return val, ok
}

// fromImage is a FROM's image word as imagebuilder's from expands it: with the
// ARGs before the first FROM, overridden by the platform args.
func (v *cfVars) fromImage(word string, w int) string {
	segs, err := parseShellWord([]rune(word))
	if err != nil {
		return ""
	}
	out, _ := evalShellWord(segs, func(n string) string {
		if b, ok := cfWorlds[w][n]; ok {
			return b
		}
		h, _ := v.heading(n, anyLine, w)
		return h
	})
	return string(runesOf(out))
}

// at is what name holds for an instruction at line in stage, on platform w:
// nil when this file does not set it there (the base image can).
func (v *cfVars) at(name string, stage, line, w int) *cfCands {
	if v.dynamicLine != 0 {
		return &cfCands{unknown: fmt.Sprintf("line %d sets a variable whose name is built from a variable or quotes, so it could be %s", v.dynamicLine, name)}
	}
	key := fmt.Sprintf("%s@%d:%d:%d", name, stage, line, w)
	if c, ok := v.memoAt[key]; ok {
		return c
	}
	c := v.atUncached(name, stage, line, w)
	v.memoAt[key] = c
	return c
}

func (v *cfVars) atUncached(name string, stage, line, w int) *cfCands {
	// The environment: the stage's last ENV of name before line, else the one
	// the stage it is FROM ends with.
	for s, before := stage, line; s >= 0; s, before = v.stages[s].parent[w], anyLine {
		var last *cfVarOp
		for i := range v.ops {
			if op := &v.ops[i]; op.stage == s && op.line < before && op.env && op.name == name {
				last = op
			}
		}
		if last != nil {
			return v.expandAt(last.raw, s, last.line, w)
		}
	}
	// The stage's ARGs before line. A bare one takes the platform value of a
	// platform arg, else the value before the first FROM, else keeps what an
	// earlier ARG of the stage gave the name.
	declared := false
	var vals *cfCands
	for i := range v.ops {
		op := &v.ops[i]
		if op.stage != stage || op.line >= line || op.env {
			continue
		}
		part, isPart := targetPlatformParts[name]
		switch {
		case op.name == name && op.hasValue:
			declared, vals = true, v.expandAt(op.raw, stage, op.line, w)
		case op.name == name:
			declared = true
			if b, ok := cfWorlds[w][name]; ok {
				vals = &cfCands{values: []string{b}}
			} else if h, ok := v.heading(name, anyLine, w); ok {
				vals = &cfCands{values: []string{h}}
			}
		case isPart && op.name == "TARGETPLATFORM" && op.hasValue:
			declared = true
			p := v.expandAt(op.raw, stage, op.line, w)
			if p.unknown != "" {
				vals = p
				continue
			}
			set := map[string]bool{}
			for _, x := range p.values {
				f := strings.Split(x, "/")
				if part < len(f) {
					set[f[part]] = true
				}
				if part == 2 {
					set[""] = true // platforms.Parse normalizes some variants away
				}
			}
			vals = &cfCands{values: sortedKeys(set)}
		}
	}
	if declared {
		if vals == nil {
			vals = &cfCands{values: []string{""}} // declared, never given a value
		}
		return vals
	}
	if b, ok := cfWorlds[w][name]; ok {
		// Never declared, imagebuilder leaves a platform arg unset; its value
		// is tried too.
		return &cfCands{values: sortedKeys(map[string]bool{"": true, b: true})}
	}
	return nil
}

// expandAt is every result of ProcessWord on an ARG or ENV value of stage at
// line. A value ProcessWord cannot read fails that instruction, so the build
// never gets past it: it stands for "".
func (v *cfVars) expandAt(raw string, stage, line, w int) *cfCands {
	segs, err := parseShellWord([]rune(raw))
	if err != nil {
		return &cfCands{values: []string{""}}
	}
	opts, names, bad, unknown, _ := v.optionsAt(segs, stage, line, w)
	if unknown != "" {
		return &cfCands{unknown: unknown}
	}
	if bad != "" {
		where := "in this Dockerfile"
		if v.declared[bad] {
			where = "before it in its build stage"
		}
		return &cfCands{unknown: fmt.Sprintf("%s is not set %s, so it can come from the base image", bad, where)}
	}
	set := map[string]bool{}
	if !forEachAssignment(names, opts, maxCombinations, func(a map[string]string) bool {
		if out, ok := evalShellWord(segs, func(n string) string { return a[n] }); ok {
			set[string(runesOf(out))] = true
		}
		return true
	}) {
		return &cfCands{unknown: fmt.Sprintf("the value %q can expand in more than %d ways", raw, maxCombinations)}
	}
	if len(set) > maxVarValues {
		return &cfCands{unknown: fmt.Sprintf("the value %q can take more than %d values", raw, maxVarValues)}
	}
	return &cfCands{values: sortedKeys(set)}
}

// optionsAt is options for a word read at line in stage on platform w. bad
// names a variable whose value can appear in the result and that this file
// does not set there (unset), or whose values cannot be known (unknown).
func (v *cfVars) optionsAt(segs []swSeg, stage, line, w int) (opts map[string][]string, names []string, bad, unknown string, unset bool) {
	value, test := map[string]bool{}, map[string]bool{}
	shellWordNames(segs, value, test)
	opts = map[string][]string{}
	for _, n := range sortedKeys(value) {
		c := v.at(n, stage, line, w)
		if c == nil {
			return nil, nil, n, "", true
		}
		if c.unknown != "" {
			return nil, nil, n, c.unknown, false
		}
		opts[n] = c.values
	}
	for n := range test {
		if _, done := opts[n]; done {
			continue
		}
		if c := v.at(n, stage, line, w); c != nil && c.unknown == "" {
			opts[n] = c.values
		} else {
			opts[n] = []string{"", "1"}
		}
	}
	for n := range opts {
		names = append(names, n)
	}
	sort.Strings(names)
	return opts, names, "", "", false
}

// varRefusal says why a variable in where (a --mount option, COPY --from)
// cannot be checked.
func (v *cfVars) varRefusal(name, where, unknown string, unset bool) string {
	switch {
	case unset && v.declared[name]:
		return fmt.Sprintf("variable %s in %s is not set by an ARG or ENV of its build stage before this line "+
			"(one in another stage or further down does not reach it), so the base image can set it; "+
			"set it with ARG or ENV in this stage, before this line", name, where)
	case unset:
		return fmt.Sprintf("variable %s in %s is not set in this Dockerfile; set it with ARG or ENV", name, where)
	}
	return fmt.Sprintf("variable %s in %s cannot be checked: %s; set it with ARG or ENV", name, where, unknown)
}

// ---- the checks -------------------------------------------------------------

// checkInstruction checks one instruction; text is in.text, or what follows
// ONBUILD in it (trigger: it runs in a later build FROM this image, not in
// this one; its variables are read as if it stood at its line).
func checkInstruction(in cfInstruction, text string, vars *cfVars, st *cfStages, trigger bool) error {
	parts := instructionWSRe.Split(strings.TrimSpace(text), 2)
	cmd := strings.ToLower(parts[0])
	if cmd == "from" {
		// Even a bare FROM starts a stage (imagebuilder's SplitBy, and
		// collectVars): a stage nothing uses is skipped before its FROM is
		// read, so the file still builds, and the stages after it must be
		// counted as buildah counts them.
		args := ""
		if len(parts) == 2 {
			args = parts[1]
		}
		return checkFrom(in, args, vars, st, trigger)
	}
	if len(parts) < 2 {
		return nil
	}
	if cmd == "workdir" {
		if !trigger {
			st.workdir(parts[1])
		}
		return nil
	}
	if cmd != "run" && cmd != "copy" && cmd != "add" && cmd != "onbuild" {
		return nil
	}
	for _, w := range strings.Fields(text) {
		if m := heredocWordRe.FindStringSubmatch(w); m != nil && m[3] != "" {
			return &containerfileRefusal{line: in.line, instr: in.text, reason: fmt.Sprintf(
				"heredoc %q could not be expanded on this builder; name it with letters, digits and _ "+
					"starting with a letter or _ (for example <<EOF or <<'EOF')", w)}
		}
	}
	rest, flags := splitBuilderFlags(parts[1])
	switch cmd {
	case "onbuild":
		// parseSubCommand: what follows ONBUILD's own flags is parsed as an
		// instruction of its own, and runs in every build FROM this image.
		return checkInstruction(in, strings.TrimSpace(rest), vars, st, true)
	case "copy", "add":
		// --from=<image|stage>; imagebuilder runs the flag through ProcessWord.
		label := strings.ToUpper(cmd) + " --from="
		for _, f := range flags {
			name, value, hasValue, ok, err := splitFlag(f)
			switch {
			case err != nil:
				return &containerfileRefusal{line: in.line, instr: in.text, reason: fmt.Sprintf("%s flag %q cannot be read the way this builder reads it (%v)", strings.ToUpper(cmd), f, err)}
			case !ok:
				return &containerfileRefusal{line: in.line, instr: in.text, reason: fmt.Sprintf("the name of %s flag %q is built from a variable; write it out", strings.ToUpper(cmd), f)}
			case hasValue && strings.EqualFold(name, "--from"):
				if err := checkImageRef(in, label, value, stageVars(vars, value, st.idx, in.line), vars, st, true); err != nil {
					return err
				}
			}
		}
	case "run":
		// Every flag is read even past a refusal: under observe the build goes
		// ahead, and the host still needs all of its cache mounts (cfScan).
		run := &cfCacheRun{line: in.line, ids: make([]map[string]bool, len(cfWorlds))}
		for w := range run.ids {
			run.ids[w] = map[string]bool{}
		}
		var bad error
		for _, f := range flags {
			if err := checkRunFlag(in, f, vars, st, run); err != nil && bad == nil {
				bad = err
			}
		}
		if !trigger {
			if err := st.addCacheRun(in, run); err != nil && bad == nil {
				bad = err
			}
		}
		return bad
	}
	return nil
}

// checkFrom checks FROM [--platform=...] <image> [AS <name>] and records the
// stage. The image goes through ProcessWord with the ARGs declared before it
// and the platform args (imagebuilder's from).
func checkFrom(in cfInstruction, args string, vars *cfVars, st *cfStages, trigger bool) error {
	rest, _ := splitBuilderFlags(args)
	words := instructionWSRe.Split(strings.TrimSpace(rest), -1)
	defer func() {
		name := ""
		if len(words) == 3 && strings.EqualFold(words[1], "as") {
			name = strings.ToLower(words[2])
			st.names[name] = true
		}
		st.count++
		if trigger {
			return
		}
		st.idx++
		// The stage before this one is complete: a later FROM it starts in its
		// WORKDIR. One FROM an image starts at "/" as far as this check knows.
		if st.stageName != "" {
			st.workdirs[st.stageName] = st.wd
		}
		st.wd = cfWorkdir{path: "/"}
		if len(words) > 0 {
			if wd, ok := st.workdirs[strings.ToLower(words[0])]; ok {
				st.wd = wd
			}
		}
		st.stageName = name
	}()
	if len(words) == 0 || words[0] == "" {
		return nil
	}
	segs, err := parseShellWord([]rune(words[0]))
	if err != nil {
		return &containerfileRefusal{line: in.line, instr: in.text, reason: fmt.Sprintf("FROM %q cannot be read the way this builder reads it (%v)", words[0], err)}
	}
	return checkImageRef(in, "FROM ", segs, fromVars(vars, segs, in.line), vars, st, false)
}

var bindPropagations = map[string]bool{"shared": true, "rshared": true, "private": true, "rprivate": true, "slave": true, "rslave": true}

// workdir follows a WORKDIR as imagebuilder does: an absolute path replaces
// the stage's, a relative one is joined to it. ProcessWord expands it first;
// one that uses a variable is not followed (the stage's WORKDIR is unknown
// from there on).
func (st *cfStages) workdir(arg string) {
	segs, err := parseShellWord([]rune(strings.TrimSpace(arg)))
	if err != nil {
		return // buildah fails this WORKDIR
	}
	for _, s := range segs {
		if s.isVar {
			st.wd = cfWorkdir{unknown: true}
			return
		}
	}
	out, _ := evalShellWord(segs, nil)
	p := string(runesOf(out))
	switch {
	case path.IsAbs(p):
		st.wd = cfWorkdir{path: path.Clean(p)}
	case !st.wd.unknown:
		st.wd = cfWorkdir{path: path.Join("/", st.wd.path, p)}
	}
}

// cacheIDOf is the path a cache mount takes under the cache dir (its
// effective id): id, or target when id is empty, joined to the stage's
// WORKDIR when relative (GetCacheMount), cleaned, without the leading "/".
// ok is false when the target is relative and the WORKDIR unknown.
func cacheIDOf(id, target string, wd cfWorkdir) (string, bool) {
	p := id
	if p == "" {
		p = target
		if !path.IsAbs(p) {
			if wd.unknown {
				return "", false
			}
			p = path.Join(wd.path, p)
		}
	}
	// filepath.Join(cacheParent, filepath.Clean(p)); a leading ".." is kept
	// (and refused before this is used).
	return strings.TrimPrefix(path.Clean("/"+p), "/"), true
}

// cacheLockfileDir is buildah's lock tree in the cache dir (internal/volumes
// BuildahCacheLockfileDir): GetCacheMount MkdirAll's <it>/<effective id> for
// every cache mount.
const cacheLockfileDir = "buildah-cache-lockfiles"

// cacheIDInside reports whether cache id q lies strictly inside cache id p.
func cacheIDInside(q, p string) bool {
	return p != q && (p == "" || strings.HasPrefix(q, p+"/"))
}

// addCacheRun records a RUN's cache mounts, refusing one that lies inside a
// cache an earlier RUN mounts: that RUN could have left a link on its path.
func (st *cfStages) addCacheRun(in cfInstruction, run *cfCacheRun) error {
	if !run.cache {
		return nil
	}
	st.cacheMounts = true
	st.unplaced = st.unplaced || run.unplaced
	// Per platform: a variable has one value for the whole build.
	for w, ids := range run.ids {
		for _, q := range sortedKeys(ids) {
			for _, prev := range st.runs {
				for _, p := range sortedKeys(prev.ids[w]) {
					if cacheIDInside(q, p) {
						return &containerfileRefusal{line: in.line, instr: in.text, reason: fmt.Sprintf(
							"RUN --mount=type=cache: the cache at %q lies inside the cache at %q, which the RUN on line %d mounts; "+
								"a link that RUN leaves on the way would take this mount out of the build cache directory. "+
								"Give the caches ids that are not inside one another (for example id=%s)",
							"/"+q, "/"+p, prev.line, strings.ReplaceAll(q, "/", "-"))}
					}
				}
			}
		}
	}
	st.runs = append(st.runs, *run)
	for _, ids := range run.ids {
		for id := range ids {
			st.ids[id] = true
		}
	}
	return nil
}

// checkRunFlag checks one RUN flag as the parser left it, and adds the cache
// ids a cache mount in it can take to run.
func checkRunFlag(in cfInstruction, flag string, vars *cfVars, st *cfStages, run *cfCacheRun) error {
	refuse := func(format string, args ...any) error {
		return &containerfileRefusal{line: in.line, instr: in.text, reason: fmt.Sprintf(format, args...)}
	}
	name, value, hasValue, ok, err := splitFlag(flag)
	if err != nil {
		return refuse("RUN flag %q cannot be read the way this builder reads it (%v)", flag, err)
	}
	if !ok {
		return refuse("the name of RUN flag %q is built from a variable; write it out", flag)
	}
	// buildah matches "--mount=" case-sensitively and fails any other case; a
	// lookalike is checked as a mount anyway. Without "=" it is not a mount.
	if !hasValue || !strings.EqualFold(name, "--mount") {
		return nil
	}
	worlds := stageVars(vars, value, st.idx, in.line)
	for _, wv := range worlds {
		if wv.bad != "" {
			// Not read any further: if it is a cache mount, its path is unknown.
			run.cache, run.unplaced = true, true
			return refuse("%s", vars.varRefusal(wv.bad, "a --mount option", wv.unknown, wv.unset))
		}
	}
	for w, wv := range worlds {
		var bad error
		if !forEachAssignment(wv.names, wv.opts, maxCombinations, func(a map[string]string) bool {
			out, ok := evalShellWord(value, func(n string) string { return a[n] })
			if !ok {
				return true // buildah fails this RUN: no mount
			}
			bad = checkMount(out, a, st, run.ids[w], run, refuse)
			return bad == nil
		}) {
			run.cache, run.unplaced = true, true
			return refuse("the variables in this --mount option can take more than %d combinations of values; write the option out", maxCombinations)
		}
		if bad != nil {
			return bad
		}
	}
	return nil
}

func sortedKeys(m map[string]bool) []string {
	var k []string
	for x := range m {
		k = append(k, x)
	}
	sort.Strings(k)
	return k
}

// checkMount checks one --mount value as buildah will split it: on commas,
// each option on its first "=". A cache mount's effective id goes into ids;
// run notes that the RUN has one.
func checkMount(chars []swChar, a map[string]string, st *cfStages, ids map[string]bool, run *cfCacheRun, refuse func(string, ...any) error) error {
	with := func(n string) string {
		if n == "" {
			return ""
		}
		return fmt.Sprintf(" (with %s=%q)", n, a[n])
	}
	type option struct {
		key, value string
		from       string // first variable in the value, for the message
	}
	var opts []option
	var tok []swChar
	flush := func() error {
		eq := -1
		for i, c := range tok {
			if c.r == '=' {
				eq = i
				break
			}
		}
		keyEnd := len(tok)
		if eq >= 0 {
			keyEnd = eq + 1
		}
		for _, c := range tok[:keyEnd] {
			if c.from != "" {
				return refuse("variable %s decides the name of a --mount option%s; write option names out", c.from, with(c.from))
			}
		}
		o := option{}
		if eq < 0 {
			o.key = string(runesOf(tok))
		} else {
			o.key = string(runesOf(tok[:eq]))
			o.value = string(runesOf(tok[eq+1:]))
			for _, c := range tok[eq+1:] {
				if c.from != "" {
					o.from = c.from
					break
				}
			}
		}
		opts = append(opts, o)
		tok = tok[:0]
		return nil
	}
	for _, c := range chars {
		switch {
		case c.r == 0 || c.r == '\r' || c.r == '\n':
			return refuse("RUN --mount: a mount option holds NUL or a line break%s", with(c.from))
		case c.r == ',' && c.from != "":
			return refuse("variable %s adds a \",\" to a --mount option%s, which adds options of its own", c.from, with(c.from))
		case c.r == ',':
			if err := flush(); err != nil {
				return err
			}
		default:
			tok = append(tok, c)
		}
	}
	if err := flush(); err != nil {
		return err
	}

	cache, from := false, false
	var paths []option
	var id, target option // the last of each: GetCacheMount keeps the last
	for _, o := range opts {
		switch key := strings.ToLower(strings.TrimSpace(o.key)); key {
		case "type":
			if o.from != "" {
				return refuse("variable %s decides the mount type%s; write the type out", o.from, with(o.from))
			}
			if strings.EqualFold(strings.TrimSpace(o.value), "cache") {
				cache = true
			}
		case "target", "dst", "destination":
			target = o
		case "id", "source", "src":
			o.key = key
			paths = append(paths, o)
			if key == "id" {
				id = o
			}
		case "from":
			from = true
			// Any mount type: an image, unlike a stage, is looked up locally first.
			if !st.isStage(o.value, true) {
				if why := localImageRef(o.value); why != "" {
					return refuse("RUN --mount from=%s %s; use a registry image%s", o.value, why, with(o.from))
				}
			}
		case "bind-propagation":
			if !bindPropagations[o.value] {
				return refuse("RUN --mount: bind-propagation=%q is not one of shared, rshared, private, rprivate, slave, rslave%s", o.value, with(o.from))
			}
		}
	}
	if !cache {
		return nil
	}
	for _, p := range paths {
		for _, c := range strings.Split(p.value, "/") {
			if c == ".." {
				run.cache, run.unplaced = true, true
				return refuse("RUN --mount=type=cache: %s %q has a \"..\" path component, which would put the cache "+
					"outside the build cache directory; use a plain id (id=pip) or an absolute one (id=/root/.cache/pip)%s", p.key, p.value, with(p.from))
			}
		}
	}
	if from {
		return refuse("RUN --mount=type=cache,from=...: a cache seeded from another stage is not supported on this builder; " +
			"COPY --from that stage instead")
	}
	run.cache = true
	if target.key == "" {
		return nil // no target: buildah fails this RUN (errBadVolDest)
	}
	eff, ok := cacheIDOf(id.value, target.value, st.wd)
	if !ok {
		run.unplaced = true
		return nil
	}
	why := id.from
	if id.value == "" {
		why = target.from
	}
	switch {
	case eff == "":
		run.unplaced = true
		return refuse("RUN --mount=type=cache: this cache would be the whole build cache directory, where the RUN could leave "+
			"links that later cache mounts follow out of it; give it an id (id=cache) or a target below /%s", with(why))
	case eff == cacheLockfileDir || strings.HasPrefix(eff, cacheLockfileDir+"/"):
		run.unplaced = true
		return refuse("RUN --mount=type=cache: %q is where this builder keeps its cache locks; use another id%s", "/"+eff, with(why))
	}
	ids[eff] = true
	return nil
}

func runesOf(cs []swChar) []rune {
	r := make([]rune, len(cs))
	for i, c := range cs {
		r[i] = c.r
	}
	return r
}
