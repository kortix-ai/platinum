package main

// An image that is pulled with a login.
//
// A template.build_from_image command with "login": true is for an image that its
// registry gives only to who signs in. The command does not say the login: when the
// pull starts the agent asks the control plane for it, which answers the host that is
// running this command, once.
//
//   - It is in an anonymous file in memory, open in the pull and in nothing else. It is
//     in no argument, no environment and no file on disk, and goes with the pull, also
//     when that is killed.
//   - It counts for one repository. podman sends it to that registry and to the token
//     address that registry names, and over https only (pt-builder-podman.sh
//     --https-only). A mirror in the host's settings is asked without it.
//   - The image goes into a store of the build's own (build_store.go), so that no build
//     of somebody who only knows its name finds it here.
//   - What podman prints stays here. The build's log and error say one of the sentences
//     below.

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// registryLoginWireVersion is metadata.registryLoginV: this agent can pull an image with
// a login.
const registryLoginWireVersion = 1

// registryLoginCapability is registryLoginWireVersion on a host that can do it, else 0.
// Not without root: sudo closes the file the login is in.
func registryLoginCapability() int {
	if agentUID() != 0 || ownStoreCapability() == 0 {
		return 0
	}
	return registryLoginWireVersion
}

var agentUID = os.Geteuid

type registryLogin struct {
	Repository string `json:"repository"` // registry[:port]/path, without a tag
	Username   string `json:"username"`
	Password   string `json:"password"`
}

// askRegistryLogin is a seam for tests.
var askRegistryLogin = func(commandID string) (l registryLogin, err error) {
	err = postJSONTimeout("/internal/hosts/"+hostID+"/build-login", map[string]any{"commandId": commandID}, &l, 15*time.Second)
	var refused *httpStatusError
	if errors.As(err, &refused) && refused.status == 409 {
		// The owner took it away, or the like: the control plane's own sentence.
		var why struct {
			Error string `json:"error"`
		}
		if json.Unmarshal([]byte(refused.body), &why) == nil && why.Error != "" {
			return l, errors.New(why.Error)
		}
	}
	if err != nil {
		return l, fmt.Errorf("the login of the registry could not be asked for: %w", err)
	}
	return l, nil
}

// covers says whether image is in the login's repository, whatever its tag or digest.
func (l registryLogin) covers(image string) bool {
	rest, ok := strings.CutPrefix(image, l.Repository)
	return ok && l.Repository != "" && l.Username != "" && l.Password != "" &&
		(strings.HasPrefix(rest, ":") || strings.HasPrefix(rest, "@")) && !strings.Contains(rest, "/")
}

func (l registryLogin) authFile() []byte {
	b, _ := json.Marshal(map[string]any{"auths": map[string]any{
		l.Repository: map[string]string{"auth": base64.StdEncoding.EncodeToString([]byte(l.Username + ":" + l.Password))},
	}})
	return b
}

// pullWithLogin pulls image into the build's store with the login of the command.
func pullWithLogin(templateID, commandID, image string, store *buildStore, sink func([]byte)) error {
	if store == nil || registryLoginCapability() == 0 {
		return errors.New(noRegistryLogin)
	}
	launcher, err := rootlessLauncher()
	if err != nil {
		return err
	}
	if privateRegistry(image) {
		return errors.New(pullPrivate + image)
	}
	login, err := askRegistryLogin(commandID)
	if err != nil {
		return err
	}
	if !login.covers(image) {
		return errors.New("the login is not for the repository of this image")
	}
	file, err := memoryFile("login", login.authFile())
	if err != nil {
		return err
	}
	defer file.Close()
	if sink != nil {
		sink([]byte("Pulling " + image + " with the app's login\n"))
	}
	args := append(append([]string{"bash", launcher}, store.args()...), "--https-only",
		"pull", "--quiet", "--tls-verify=true", "--authfile", "/proc/self/fd/3", "docker://"+image)
	cmd := lowPrioBuildCommand(args...)
	cmd.ExtraFiles = []*os.File{file} // fd 3
	// The control plane still hears that a long pull goes on.
	alive := func(said []byte) {
		if len(said) == 0 && sink != nil {
			sink(nil)
		}
	}
	out, err := runLowPrioBuildTemplate(templateID, alive, cmd)
	if err != nil {
		return pullFailure(image, string(out))
	}
	return nil
}

// lookupRegistry is a seam for tests.
var lookupRegistry = net.DefaultResolver.LookupNetIP

// privateRegistry says whether every address of image's registry is one that the build
// guard drops: podman would try them for minutes. When the name is not found, or has a
// public address too, podman says what happens.
func privateRegistry(image string) bool {
	if g, _ := buildGuardConfig(); g.Mode != l2iso.ModeEnforce {
		return false
	}
	registry, _, _ := strings.Cut(image, "/")
	host, _, err := net.SplitHostPort(registry)
	if err != nil {
		host = strings.Trim(registry, "[]")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	addrs, err := lookupRegistry(ctx, "ip", host)
	for _, a := range addrs {
		if !l2iso.BuildCannotReach(a) {
			return false
		}
	}
	return err == nil && len(addrs) > 0
}

// The refusals the control plane and buildfault.go know as the owner's.
const (
	pullPrivate = "the registry is at a private address, which no build can reach: "
	pullRefused = "the registry refused the login for "
	pullMissing = "the registry has no image "
)

var pullFailures = []struct {
	says *regexp.Regexp
	why  func(image string) string
}{
	{regexp.MustCompile(`(?i)no space left on device|read/write on closed pipe`), func(string) string { return "no space left on device" }}, // buildStore.explain
	{regexp.MustCompile(`(?i)toomanyrequests|too many requests|` + pullStatus + `429`), func(i string) string { return "the registry allows no more pulls for now: " + i }},
	{regexp.MustCompile(`(?im)(?:^|: )(?:unauthorized|denied|authentication required)(?:: |$)|invalid username/password|requested access to the resource is denied|` + pullStatus + `40[13]`), func(i string) string { return pullRefused + i }},
	{regexp.MustCompile(`(?i)no image found in (image index|manifest list)|no matching manifest`), func(i string) string { return pullMissing + i + " for linux/amd64" }},
	{regexp.MustCompile(`(?im)manifest unknown|name unknown|: repository name not known to registry|(?:^|: )not[_ ]found: |: unknown: (?:repository|artifact|resource) \S+ not found|` + pullStatus + `404`), func(i string) string { return pullMissing + i }},
	{regexp.MustCompile(`(?i)http: server gave HTTP response|proxyconnect|x509: |: tls: `), func(i string) string {
		return "the registry has no valid https at each address it uses, and a login is sent over nothing else: " + i
	}},
	{regexp.MustCompile(`(?i)timeout|deadline exceeded|no such host|connection refused|connection reset|(?:network|host) is unreachable|\bEOF\b`), func(i string) string { return "the registry could not be reached: " + i }},
}

// pullStatus is how podman writes the status a registry answered with.
const pullStatus = `(?:status code from registry|unexpected HTTP status:|unexpected status code|StatusCode:) `

// pullFailure is what a failed pull says. podman's own words can hold what a registry
// sent, so none of them are passed on.
//
// The first two that name the owner's mistake end the build, and every other failure is
// tried again. So they go by what a registry says, not by a word that this host says too
// ("open /x: permission denied", "executable file not found"), nor one in the image's name.
func pullFailure(image, out string) error {
	repository, _, _ := strings.Cut(image, "@")
	if i := strings.LastIndex(repository, ":"); i > strings.LastIndex(repository, "/") {
		repository = repository[:i]
	}
	registry, path, _ := strings.Cut(repository, "/")
	out = strings.NewReplacer(repository, "IMAGE", "/v2/"+path+"/", "/v2/IMAGE/", "//"+registry, "//REGISTRY").Replace(out)
	for _, f := range pullFailures {
		if f.says.MatchString(out) {
			return errors.New(f.why(image))
		}
	}
	return errors.New("the image could not be pulled: " + image)
}
