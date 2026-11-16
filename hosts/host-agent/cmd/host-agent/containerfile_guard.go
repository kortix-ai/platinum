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
//     variable is given every value this Dockerfile can give it: each value an
//     ARG or ENV anywhere assigns it, plus empty (an ARG without a default is
//     empty; the API passes no build args); for TARGETARCH and the other
//     platform args, their platform values. Every combination is checked. A
//     variable no ARG or ENV in the file sets can come from the base image's
//     ENV, which no Containerfile check can see, so it is refused.
//   - a variable's value adds a ",", decides an option name or its "=", or
//     decides the mount type: that rewrites which options the mount has.
//   - it is type=cache with from=: its source resolves through the stage.
//   - bind-propagation= is not shared/rshared/private/rprivate/slave/rslave
//     (CVE-2024-9407, fixed in buildah 1.37.4: the value went straight into the
//     mount options).
//
// Every image reference is refused when it would resolve to a local image
// rather than a pull: FROM, COPY/ADD --from= and any --mount's from=, after
// the same variable resolution (FROM also sees the ARGs before it and the
// platform args), unless it names an earlier stage of this file. Built images
// stay in the shared store tagged aec-build/<name>:<id> (templates.go
// localTag), and libimage's LookupImage finds a local image before it pulls:
//
//   - aec-build/... or localhost/aec-build/..., in any case: another build's
//     image.
//   - an image ID: hex alone or sha256:<hex>, full or short. After the short
//     names, LookupImage tries the name as an ID prefix in local storage.
//   - a transport other than docker:// (containers-storage:, oci:,
//     oci-archive:, docker-archive:, dir:, docker-daemon:, sif:, tarball:,
//     ostree:), which reads local storage or files on the host.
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
//     are expanded against mergeEnv(args, env), and env wins.

import (
	"errors"
	"fmt"
	"log"
	"os"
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
// is not a refusal (the file cannot be read) is returned either way.
func guardContainerfile(templateID, path string) error {
	err := checkContainerfile(path)
	var r *containerfileRefusal
	if !errors.As(err, &r) {
		return err
	}
	if buildGuardObserve() {
		log.Printf("[build-guard] would refuse %s: %s", templateID, r.detail())
		return nil
	}
	log.Printf("[build-guard] refused %s: %s", templateID, r.detail())
	return err
}

// checkContainerfile refuses the Containerfile at path when buildah 1.33 would
// mount something outside its cache dir for it. It reads the file as it stands
// on disk, so it runs after expandHeredocs, just before podman.
func checkContainerfile(path string) error {
	if strings.HasSuffix(path, ".in") {
		return &containerfileRefusal{reason: "a Containerfile whose name ends in .in is run through cpp by this builder, " +
			"so it is not built as written; rename it (for example to Dockerfile)"}
	}
	src, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("read the Containerfile to check it: %w", err)
	}
	return checkContainerfileText(string(src))
}

// checkContainerfileText is checkContainerfile on the file's contents.
func checkContainerfileText(src string) error {
	ins, escape := containerfileInstructions(src)
	vars := collectVars(ins, escape)
	st := &cfStages{names: map[string]bool{}}
	for _, in := range ins {
		if err := checkInstruction(in, in.text, vars, st); err != nil {
			return err
		}
	}
	return nil
}

// cfStages is the build stages declared so far: each FROM ... AS <name>, and
// how many FROMs there have been.
type cfStages struct {
	names map[string]bool
	count int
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

// localImageRef says how ref would resolve to a local image or file instead of
// a registry pull, or "" when it would be pulled.
func localImageRef(ref string) string {
	r := strings.ToLower(strings.TrimSpace(ref))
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

// checkImageRef refuses an image reference (label + ref reads like the
// instruction: "FROM ", "COPY --from=") that resolves to a local image, for
// any value its variables can take before the given line.
func checkImageRef(in cfInstruction, label string, segs []swSeg, before int, vars *cfVars, st *cfStages, allowIndex bool) error {
	refuse := func(format string, args ...any) error {
		return &containerfileRefusal{line: in.line, instr: in.text, reason: fmt.Sprintf(format, args...)}
	}
	what := strings.TrimRight(label, " =")
	opts, names, badName, unknown := vars.options(segs, before)
	if unknown != "" {
		if vars.candidates(badName, before) == nil {
			return refuse("variable %s in %s is not set in this Dockerfile; set it with ARG or ENV", badName, what)
		}
		return refuse("variable %s in %s cannot be checked: %s; set it with ARG or ENV", badName, what, unknown)
	}
	var bad error
	if !forEachAssignment(names, opts, maxCombinations, func(a map[string]string) bool {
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

// cfInstruction is one logical instruction: its first physical line and the
// text the parser dispatches on.
type cfInstruction struct {
	line int
	text string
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
		out = append(out, cfInstruction{line: start, text: line})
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
	v := &cfVars{assigned: map[string][]cfAssign{}, declared: map[string]bool{}, memo: map[string]*cfCands{}}
	add := func(line int, name, raw string, hasValue bool) {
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
	}
	for _, in := range ins {
		parts := instructionWSRe.Split(strings.TrimSpace(in.text), 2)
		cmd := strings.ToLower(parts[0])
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
				add(in.line, kv[0], kv[1], true)
			}
			continue
		}
		for _, w := range words {
			name, raw, hasValue := strings.Cut(w, "=")
			if cmd == "env" && !hasValue {
				continue // buildah fails this ENV
			}
			add(in.line, name, raw, hasValue)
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

// ---- the checks -------------------------------------------------------------

// checkInstruction checks one instruction; text is in.text, or what follows
// ONBUILD in it.
func checkInstruction(in cfInstruction, text string, vars *cfVars, st *cfStages) error {
	parts := instructionWSRe.Split(strings.TrimSpace(text), 2)
	if len(parts) < 2 {
		return nil
	}
	cmd := strings.ToLower(parts[0])
	if cmd == "from" {
		return checkFrom(in, parts[1], vars, st)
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
		return checkInstruction(in, strings.TrimSpace(rest), vars, st)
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
				if err := checkImageRef(in, label, value, anyLine, vars, st, true); err != nil {
					return err
				}
			}
		}
	case "run":
		for _, f := range flags {
			if err := checkRunFlag(in, f, vars, st); err != nil {
				return err
			}
		}
	}
	return nil
}

// checkFrom checks FROM [--platform=...] <image> [AS <name>] and records the
// stage. The image goes through ProcessWord with the ARGs declared before it
// and the platform args (imagebuilder's from).
func checkFrom(in cfInstruction, args string, vars *cfVars, st *cfStages) error {
	rest, _ := splitBuilderFlags(args)
	words := instructionWSRe.Split(strings.TrimSpace(rest), -1)
	defer func() {
		if len(words) == 3 && strings.EqualFold(words[1], "as") {
			st.names[strings.ToLower(words[2])] = true
		}
		st.count++
	}()
	if len(words) == 0 || words[0] == "" {
		return nil
	}
	segs, err := parseShellWord([]rune(words[0]))
	if err != nil {
		return &containerfileRefusal{line: in.line, instr: in.text, reason: fmt.Sprintf("FROM %q cannot be read the way this builder reads it (%v)", words[0], err)}
	}
	return checkImageRef(in, "FROM ", segs, in.line, vars, st, false)
}

var bindPropagations = map[string]bool{"shared": true, "rshared": true, "private": true, "rprivate": true, "slave": true, "rslave": true}

// checkRunFlag checks one RUN flag as the parser left it.
func checkRunFlag(in cfInstruction, flag string, vars *cfVars, st *cfStages) error {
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
	opts, names, badName, unknown := vars.options(value, anyLine)
	if unknown != "" {
		if vars.candidates(badName, anyLine) == nil {
			return refuse("variable %s in a --mount option is not set in this Dockerfile; set it with ARG or ENV", badName)
		}
		return refuse("variable %s in a --mount option cannot be checked: %s; set it with ARG or ENV", badName, unknown)
	}
	var bad error
	if !forEachAssignment(names, opts, maxCombinations, func(a map[string]string) bool {
		out, ok := evalShellWord(value, func(n string) string { return a[n] })
		if !ok {
			return true // buildah fails this RUN: no mount
		}
		bad = checkMount(out, a, st, refuse)
		return bad == nil
	}) {
		return refuse("the variables in this --mount option can take more than %d combinations of values; write the option out", maxCombinations)
	}
	return bad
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
// each option on its first "=".
func checkMount(chars []swChar, a map[string]string, st *cfStages, refuse func(string, ...any) error) error {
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
	for _, o := range opts {
		switch key := strings.ToLower(strings.TrimSpace(o.key)); key {
		case "type":
			if o.from != "" {
				return refuse("variable %s decides the mount type%s; write the type out", o.from, with(o.from))
			}
			if strings.EqualFold(strings.TrimSpace(o.value), "cache") {
				cache = true
			}
		case "id", "source", "src":
			o.key = key
			paths = append(paths, o)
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
				return refuse("RUN --mount=type=cache: %s %q has a \"..\" path component, which would put the cache "+
					"outside the build cache directory; use a plain id (id=pip) or an absolute one (id=/root/.cache/pip)%s", p.key, p.value, with(p.from))
			}
		}
	}
	if from {
		return refuse("RUN --mount=type=cache,from=...: a cache seeded from another stage is not supported on this builder; " +
			"COPY --from that stage instead")
	}
	return nil
}

func runesOf(cs []swChar) []rune {
	r := make([]rune, len(cs))
	for i, c := range cs {
		r[i] = c.r
	}
	return r
}
