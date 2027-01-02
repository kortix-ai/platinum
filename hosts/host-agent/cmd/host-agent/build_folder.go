package main

// A static site built from a repository.
//
// A template.build_from_git command with "staticDir" builds the image as any other,
// and then keeps one folder of it. No rootfs is made, nothing is boot-tested and no
// template is uploaded. The image goes as every build's does.
//
//   - podman cp writes the folder as a tar stream, out of a container that is never
//     started. podman follows the links in the folder's path, inside the image.
//   - keepFiles leaves out what a site never serves, holds the rest to the limits of an
//     uploaded site, and looks in every file for what the build was told is secret.
//   - what is kept is packed as `pt app deploy --static` packs a folder, and put at the
//     one address the control plane gives for this command. It unpacks it with the checks
//     of an upload, which do not rely on any of this.
//
// On a host that builds in VMs all of that is done in the build's VM but the last step: the
// packed site comes out on the disk that a template would, and the host uploads it unread.
//
// The image's files are the tenant's: nothing here writes one of them under a name they
// chose, or runs one.

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

// siteFolderWireVersion is metadata.siteFolderV: this agent keeps one folder of a git build.
const siteFolderWireVersion = 1

// siteFolderFence starts the Dockerfile path of a command with "staticDir", behind
// ownStoreFence and before railpackFence when it has those. An agent that does not know
// the field would make a server of the site, but it refuses this path.
var siteFolderFence = strings.Repeat("../", 101) + "this-host-agent-cannot-keep-a-folder-of-a-build/"

// siteRefused starts what is wrong with the owner's folder. It is the same on every host
// and is not tried again. The control plane knows the words (apps/api buildRetry.ts).
const siteRefused = "The site was not published: "

// An uploaded site's limits (apps/api siteUpload.ts), which the control plane checks again.
const (
	siteMaxFiles     = 10_000
	siteMaxFileBytes = 50 << 20
	siteMaxBytes     = 250 << 20
	// A shorter secret is in any file by chance.
	siteSecretMin = 8
	// The longest name a site can have. One that is longer can be a megabyte.
	siteMaxName = 1024 // bytes
	// So many names left out are said. An image can have millions.
	siteMaxLeft = 20
)

// Vars for tests.
var (
	// What is read of the image to find them: node_modules can be in the folder.
	siteMaxRead   int64 = 16 << 30
	siteMaxTime         = 10 * time.Minute
	siteMaxPacked int64 = 250 << 20
)

// siteFolderCapability is siteFolderWireVersion on a host that can keep a folder, else 0.
func siteFolderCapability() int {
	if !buildRootless() && !buildInVM() {
		return 0
	}
	return siteFolderWireVersion
}

// siteFolder is the folder a build keeps. nil is a build that makes a template.
type siteFolder struct {
	dir       string
	commandID string
	// In a build's VM: the disk the packed site is written to, and how much of it that is.
	disk string
	size int64
}

// startSiteFolder reads what a command says of a folder to keep, and gives the Dockerfile
// path without the fence.
func startSiteFolder(dir, commandID, dockerfile string) (*siteFolder, string, error) {
	path, fenced := strings.CutPrefix(dockerfile, siteFolderFence)
	switch {
	case dir == "" && !fenced:
		return nil, dockerfile, nil
	case dir == "" || !fenced:
		return nil, "", errors.New("a build that keeps a folder must name it, and its Dockerfile behind the fence older agents refuse")
	case siteFolderCapability() == 0:
		return nil, "", fmt.Errorf("this host cannot keep a folder of a build: it needs %s=1, or builds in VMs", buildRootlessEnv)
	}
	return &siteFolder{dir: dir, commandID: commandID}, path, nil
}

// secretValue is a value that no file of a site may have, and what a message calls it.
type secretValue struct {
	name  string
	value []byte
}

// siteSecrets is the build's variables that are marked secret, and the repository's token.
func siteSecrets(env buildEnv, token string) []secretValue {
	all := []secretValue{{"the token of the repository", []byte(token)}}
	for _, k := range env.Secrets {
		all = append(all, secretValue{"the value of the build variable " + k + ", which is marked secret", []byte(env.Vars[k])})
	}
	return slices.DeleteFunc(all, func(s secretValue) bool { return len(s.value) < siteSecretMin })
}

// keep takes the folder out of the image tag, packs it in work and uploads it, or leaves
// that to the host of the VM it is in. ctx ends
// with a cancel of the build. It returns what the build's log says of it.
func (s *siteFolder) keep(ctx context.Context, templateID, tag, work string, store *buildStore, secrets []secretValue, sink func([]byte)) (string, error) {
	launcher := ""
	if inBuildVM == nil {
		var err error
		if launcher, err = rootlessLauncher(); err != nil {
			return "", err
		}
	}
	ctx, done := context.WithTimeout(ctx, siteMaxTime)
	defer done()
	if sink != nil { // neither the copy nor the upload says anything while it goes on
		go func() {
			for t := time.NewTicker(buildHeartbeatInterval); ; {
				select {
				case <-ctx.Done():
					t.Stop()
					return
				case <-t.C:
					sink(nil)
				}
			}
		}()
	}
	podman := func(args ...string) *exec.Cmd {
		if inBuildVM != nil {
			return lowPrioBuildCommand(append([]string{"podman"}, args...)...)
		}
		return lowPrioBuildCommand(maybeSudo(slices.Concat([]string{"bash", launcher}, store.args(), args))...)
	}
	// The name is not the template's: that is free again when a build is tried again.
	name := "pt-site-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	// It is given a command, as an image may have none, and never started. A folder the
	// image declares a volume is read as it is in the image.
	said, err := streamBuild(ctx, templateID, podman("create", "--name", name, "--label", railpackLabel, "--pull=never", "--network=none", "--image-volume=ignore", tag, "/none"),
		func(r io.Reader) error { _, err := io.Copy(io.Discard, r); return err })
	if store == nil && inBuildVM == nil { // else it goes with the store, or the VM
		defer func() {
			if out, err := railpackPodman(launcher, "rm", "-f", "--ignore", name); err != nil {
				log.Printf("[host-agent] site folder: podman rm %s: %v: %s", name, err, out)
			}
		}()
	}
	if ctx.Err() != nil {
		return "", fmt.Errorf("site folder: open the image: %w", ctx.Err())
	}
	if err != nil {
		return "", fmt.Errorf("site folder: open the image: %w: %s", err, redactSecrets(cutText(said, 500)))
	}
	copyOut := func(dir string, read func(io.Reader) error) (missing bool, said string, err error) {
		said, err = streamBuild(ctx, templateID, podman("cp", name+":"+dir, "-"), read)
		// podman's words for a path that the image does not have. Any other reason, and any
		// other file that is not there, is the host's.
		missing = err != nil && strings.Contains(said+"\n", fmt.Sprintf("%q could not be found on container %s: no such file or directory\n", dir, name))
		return missing, said, err
	}

	spool, err := os.CreateTemp(work, "site-files-")
	if err != nil {
		return "", err
	}
	defer spool.Close()
	k := keepFiles{dir: s.dir, spool: spool, secrets: secrets}
	// With "/." podman copies what is in the folder, also when its name is a link.
	if missing, said, err := copyOut(path.Clean(s.dir)+"/.", k.read); err != nil {
		switch {
		case ctx.Err() != nil:
			return "", fmt.Errorf("site folder: %w", ctx.Err())
		case strings.HasPrefix(err.Error(), siteRefused):
			return "", err
		case missing:
			var there topNames
			if none, said, err := copyOut("./.", there.read); err != nil && !none && !errors.Is(err, errEnough) {
				return "", fmt.Errorf("site folder: look for %s in the image: %w: %s", quoted(s.dir), err, redactSecrets(cutText(said, 500)))
			}
			return "", fmt.Errorf("%sthere is no folder %s in the build.%s", siteRefused, quoted(s.dir), there.String())
		}
		return "", fmt.Errorf("site folder: copy %s out of the image: %w: %s", quoted(s.dir), err, redactSecrets(cutText(said, 500)))
	}
	if err := k.complete(); err != nil {
		return "", err
	}
	var bundle *os.File
	if s.disk != "" {
		bundle, err = os.OpenFile(s.disk, os.O_WRONLY, 0)
	} else {
		bundle, err = os.CreateTemp(work, "site-bundle-")
	}
	if err != nil {
		return "", err
	}
	defer bundle.Close()
	size, err := k.pack(ctx, bundle)
	if err != nil {
		return "", fmt.Errorf("site folder: pack: %w", err)
	}
	if size > siteMaxPacked {
		return "", fmt.Errorf("%sthe files in %s are more than %d MiB, packed", siteRefused, quoted(s.dir), siteMaxPacked>>20)
	}
	logs := "\n---- static site ----\n" + k.report()
	if sink != nil {
		sink([]byte(logs))
	}
	if s.disk != "" {
		s.size = size
		return logs, bundle.Sync()
	}
	if err := s.upload(ctx, templateID, bundle, size); err != nil {
		return logs, fmt.Errorf("site folder: %w", err)
	}
	return logs, nil
}

// quoted is a name of the tenant's as a message may hold it.
func quoted(name string) string { return strconv.Quote(cutText(name, 80)) }

// ── what is kept ────────────────────────────────────────────────────────────

type keptFile struct {
	name     string
	at, size int64 // in the spool
}

// keepFiles reads the folder's tar stream once. What it holds grows with the files it
// keeps, of which there are siteMaxFiles at most, and never with what else is in the
// stream: that is the tenant's, and can be millions of names. The files go to the spool,
// one behind the other, so that a hard link can be written as the file it is another name of.
type keepFiles struct {
	dir     string
	spool   *os.File
	secrets []secretValue

	files   []keptFile
	byName  map[string]keptFile
	bytes   int64 // of the files as the site has them
	spooled int64
	left    []string // the first names left out, or the folders they were in
	leftAll int      // how many there are
	lastOut string
}

var envFile = regexp.MustCompile(`^\.env(\..+)?$`)
var envExample = regexp.MustCompile(`\.(example|sample|template|dist)$`)

// leaveOut is the part of name that a site never serves, with why, or "". siteUpload.ts isEnvFile.
func (k *keepFiles) leaveOut(name string) (part, why string) {
	segs := strings.Split(name, "/")
	for i, s := range segs {
		switch {
		case s == ".git" || s == "node_modules":
			return strings.Join(segs[:i+1], "/"), "never served"
		case envFile.MatchString(s) && !envExample.MatchString(s):
			return strings.Join(segs[:i+1], "/"), "an env file is never served"
		}
	}
	if name == "Caddyfile" { // Railpack puts one next to the files it would serve
		return name, "a server's settings"
	}
	return "", ""
}

func (k *keepFiles) out(part, why string) {
	if part == k.lastOut { // what is in one folder comes one after the other
		return
	}
	k.lastOut = part
	if k.leftAll++; len(k.left) < siteMaxLeft {
		k.left = append(k.left, quoted(part)+" ("+why+")")
	}
}

func (k *keepFiles) read(r io.Reader) error {
	k.byName = map[string]keptFile{}
	src := &endReader{r: r}
	all := &io.LimitedReader{R: src, N: siteMaxRead}
	for tr := tar.NewReader(all); ; {
		h, err := tr.Next()
		if all.N == 0 { // cut, which can look like its end
			return fmt.Errorf("%s%s is too large to read", siteRefused, quoted(k.dir))
		}
		if err == io.EOF && src.ended { // tar takes that for an end too
			return fmt.Errorf("the archive has no end: %w", io.ErrUnexpectedEOF)
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		name := strings.TrimPrefix(path.Clean("/"+h.Name), "/")
		if name == "" || h.Typeflag == tar.TypeDir {
			continue
		}
		if part, why := k.leaveOut(name); part != "" {
			k.out(part, why)
			continue
		}
		f := keptFile{name, k.spooled, h.Size}
		switch h.Typeflag {
		case tar.TypeReg:
		case tar.TypeLink:
			of, ok := k.byName[strings.TrimPrefix(path.Clean("/"+h.Linkname), "/")]
			if !ok { // another name of a file that was left out
				k.out(name, "the same file as one left out")
				continue
			}
			f.at, f.size = of.at, of.size
		case tar.TypeSymlink:
			k.out(name, "a link")
			continue
		default:
			k.out(name, "not a file")
			continue
		}
		if why := badSiteName(name); why != "" {
			return fmt.Errorf("%s%s: %s", siteRefused, quoted(name), why)
		}
		if _, twice := k.byName[name]; twice {
			return fmt.Errorf("%s%s is in %s twice", siteRefused, quoted(name), quoted(k.dir))
		}
		k.bytes += f.size
		switch {
		case f.size > siteMaxFileBytes:
			return fmt.Errorf("%s%s is larger than %d MiB", siteRefused, quoted(name), siteMaxFileBytes>>20)
		case len(k.files) == siteMaxFiles:
			return fmt.Errorf("%s%s has more than %d files", siteRefused, quoted(k.dir), siteMaxFiles)
		case k.bytes > siteMaxBytes:
			return fmt.Errorf("%sthe files in %s add up to more than %d MiB", siteRefused, quoted(k.dir), siteMaxBytes>>20)
		}
		var body []byte
		if h.Typeflag == tar.TypeReg {
			if body, err = io.ReadAll(tr); err != nil {
				return err
			}
			if _, err := k.spool.Write(body); err != nil {
				return err
			}
			k.spooled += f.size
		}
		for _, s := range k.secrets {
			if bytes.Contains([]byte(name), s.value) { // which the message then cannot say
				return fmt.Errorf("%sthe name of a file in %s contains %s", siteRefused, quoted(k.dir), s.name)
			}
			if bytes.Contains(body, s.value) {
				return fmt.Errorf("%s%s contains %s. If it may be public, save it as a plain build variable. If it may not, take it out of the build", siteRefused, quoted(name), s.name)
			}
		}
		k.files = append(k.files, f)
		k.byName[name] = f
	}
}

// badSiteName is why no site can have a file of this name, which is cleaned, or "".
// siteUpload.ts sanitizeSitePath; testdata/site-limits.json has both to it.
func badSiteName(name string) string {
	switch {
	case !utf8.ValidString(name):
		return "a file name must be UTF-8"
	case strings.ContainsFunc(name, func(r rune) bool { return r < ' ' || r == 0x7f }):
		return "control characters are not allowed in a file name"
	case strings.Contains(name, `\`):
		return "backslashes are not allowed in a file name"
	case len(name) > siteMaxName:
		return fmt.Sprintf("file names are limited to %d bytes", siteMaxName)
	}
	return ""
}

// endReader knows whether what it reads was read to its end. A whole tar stream is not:
// podman closes one with two empty blocks, after which tar reads no more.
type endReader struct {
	r     io.Reader
	ended bool
}

func (e *endReader) Read(p []byte) (int, error) {
	n, err := e.r.Read(p)
	e.ended = e.ended || n == 0 && err == io.EOF
	return n, err
}

// complete refuses a folder that is no site.
func (k *keepFiles) complete() error {
	if len(k.files) == 0 {
		return fmt.Errorf("%sthe folder %s is empty after the build%s", siteRefused, quoted(k.dir), k.leftOut())
	}
	if _, ok := k.byName["index.html"]; !ok {
		return fmt.Errorf("%sthere is no index.html at the top of %s. Is it the folder the build writes the site to?", siteRefused, quoted(k.dir))
	}
	return nil
}

func (k *keepFiles) leftOut() string {
	if len(k.left) == 0 {
		return ""
	}
	more := ""
	if k.leftAll > len(k.left) {
		more = fmt.Sprintf(" and %d more", k.leftAll-len(k.left))
	}
	return ". Left out: " + strings.Join(k.left, ", ") + more
}

func (k *keepFiles) report() string {
	return fmt.Sprintf("%d files, %.1f MiB, from %s%s\n", len(k.files), float64(k.bytes)/(1<<20), quoted(k.dir), k.leftOut())
}

// pack writes the kept files to w as a .tar.gz and returns its size.
func (k *keepFiles) pack(ctx context.Context, w *os.File) (int64, error) {
	gz, _ := gzip.NewWriterLevel(w, gzip.BestSpeed)
	tw := tar.NewWriter(gz)
	for _, f := range k.files {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		if err := tw.WriteHeader(&tar.Header{Typeflag: tar.TypeReg, Name: f.name, Size: f.size, Mode: 0o644}); err != nil {
			return 0, err
		}
		if _, err := io.Copy(tw, io.NewSectionReader(k.spool, f.at, f.size)); err != nil {
			return 0, err
		}
	}
	if err := tw.Close(); err != nil {
		return 0, err
	}
	if err := gz.Close(); err != nil {
		return 0, err
	}
	return w.Seek(0, io.SeekCurrent)
}

// topNames is what is at the top of the build's work folder, for who named another one.
type topNames []string

// errEnough ends the reading of a stream of which no more is needed.
var errEnough = errors.New("enough of it is read")

func (t *topNames) read(r io.Reader) error {
	all := &io.LimitedReader{R: r, N: siteMaxRead}
	for tr := tar.NewReader(all); ; {
		h, err := tr.Next()
		if all.N == 0 || len(*t) == 20 {
			return errEnough
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		name, _, _ := strings.Cut(strings.TrimPrefix(path.Clean("/"+h.Name), "/"), "/")
		if name != "" && !slices.Contains(*t, quoted(name)) {
			*t = append(*t, quoted(name))
		}
	}
}

func (t topNames) String() string {
	if len(t) == 0 {
		return ""
	}
	return " Its work folder has: " + strings.Join(t, ", ")
}

// streamBuild is runLowPrioBuildTemplate for a command whose output is read as it comes
// and is not for the log. said is its stderr. It ends with read, and with ctx.
//
// err is what came first: what read made of a whole stream (a refusal, a full disk),
// for which the command is killed; or else why the command failed, which may be all there
// is to say of a stream that was cut.
func streamBuild(ctx context.Context, templateID string, cmd *exec.Cmd, read func(io.Reader) error) (said string, err error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		return "", err
	}
	stderr := &syncBuffer{cap: 16 << 10}
	cmd.Stderr = stderr
	if err := cmd.Start(); err != nil {
		return "", err
	}
	pgid := cmd.Process.Pid
	registerBuildPG(pgid, templateID)
	defer unregisterBuildPG(pgid, templateID)
	kill := func() { _ = syscall.Kill(-pgid, syscall.SIGKILL) }
	defer context.AfterFunc(ctx, kill)()
	rerr := read(out)
	cut := errors.Is(rerr, io.ErrUnexpectedEOF)
	if rerr != nil && !cut {
		kill()
	}
	_, _ = io.Copy(io.Discard, out) // what follows the end of the archive
	werr := cmd.Wait()
	if rerr != nil && !cut || werr == nil {
		return string(stderr.Bytes()), rerr
	}
	return string(stderr.Bytes()), werr
}

// ── the upload ──────────────────────────────────────────────────────────────

// siteDiskBytes is the disk of a build's VM for a packed site: all its files, were none of
// them any smaller, and their headers. A site that is too large when packed is so found there.
const siteDiskBytes = siteMaxBytes + 32<<20

// uploadDisk uploads the site that a build's VM has left on a disk. The size is the guest's
// word; what is there is for the control plane to check, and is not looked at here.
func (s *siteFolder) uploadDisk(ctx context.Context, templateID, disk string, size int64) error {
	if size <= 0 || size > siteMaxPacked {
		return fmt.Errorf("the build left no site: %d bytes of one", size)
	}
	f, err := openBuildDisk(disk)
	if err != nil {
		return err
	}
	defer f.Close()
	ctx, done := context.WithTimeout(ctx, siteMaxTime)
	defer done()
	if err := s.upload(ctx, templateID, f, size); err != nil {
		return fmt.Errorf("site folder: %w", err)
	}
	return nil
}

// upload asks where the bundle goes, which is said once, and puts it there. Another try
// goes to the same address, as long as that is good.
func (s *siteFolder) upload(ctx context.Context, templateID string, bundle *os.File, size int64) error {
	var to struct {
		URL string `json:"url"`
	}
	if err := askForBuild(ctx, templateID, s.commandID, "build-folder", "the address for the site", map[string]any{"size": size}, &to); err != nil {
		return err
	}
	if to.URL == "" {
		return errors.New("the address for the site could not be asked for: the answer has none")
	}
	const tries = 4
	for i := 1; ; i++ {
		again, err := putBundle(ctx, to.URL, io.NewSectionReader(bundle, 0, size), size)
		if err == nil {
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if !again || i == tries {
			return fmt.Errorf("upload the site: %w", err)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(sitePutEvery * time.Duration(i)):
		}
	}
}

var sitePutEvery = 2 * time.Second

// putBundle is one try. No error of it has the address, which is a right to write.
func putBundle(ctx context.Context, url string, body io.Reader, size int64) (again bool, err error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, url, body)
	if err != nil {
		return false, errors.New("the address is not one")
	}
	req.ContentLength = size
	req.Header.Set("Content-Type", "application/gzip")
	resp, err := siteHTTP.Do(req)
	if err != nil {
		return true, errors.New("the storage did not answer")
	}
	defer drainClose(resp.Body)
	if resp.StatusCode/100 != 2 {
		return resp.StatusCode >= 500 || resp.StatusCode == 429, fmt.Errorf("the storage answered %d", resp.StatusCode)
	}
	return false, nil
}

// siteHTTP follows no redirect: the address is good for one place.
var siteHTTP = &http.Client{
	Timeout:       5 * time.Minute,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

// siteRailpackEnv is env for Railpack when only a folder is kept. Railpack would keep the
// one folder it takes for the site of a single-page app, and drop the one that was named.
func siteRailpackEnv(env buildEnv) buildEnv {
	vars := map[string]string{"RAILPACK_NO_SPA": "1"}
	for k, v := range env.Vars {
		if k != "RAILPACK_NO_SPA" {
			vars[k] = v
		}
	}
	env.Vars = vars
	return env
}
