package main

import (
	"os"
	"reflect"
	"strings"
	"testing"
)

// Unset, and anything but 1, adds nothing: the wrapper argv stays today's.
func TestBuilderUsernsArgsOffIsTodaysCommandLine(t *testing.T) {
	for _, v := range []string{"", "0", "true", "yes"} {
		t.Setenv(buildUsernsEnv, v)
		if got := builderUsernsArgs(); got != nil {
			t.Fatalf("%s=%q: wrapper argv gains %q, want nothing", buildUsernsEnv, v, got)
		}
		args := []string{"bash", "template-from-docker.sh", "img", "tpl", "--skip-pull"}
		want := append([]string(nil), args...)
		if got := append(args, builderUsernsArgs()...); !reflect.DeepEqual(got, want) {
			t.Fatalf("%s=%q: argv changed:\n got %q\nwant %q", buildUsernsEnv, v, got, want)
		}
	}
}

func TestBuilderUsernsArgsOn(t *testing.T) {
	t.Setenv(buildUsernsEnv, "1")
	if got := builderUsernsArgs(); !reflect.DeepEqual(got, []string{"--userns"}) {
		t.Fatalf("PT_BUILD_USERNS=1: got %q, want [--userns]", got)
	}
}

// Every build path reaches the wrapper's chroot (from-image, spec, context,
// git). A call site that skips builderUsernsArgs leaves that path's package
// install running as host root under a host-wide flag that says otherwise.
func TestEveryWrapperCallCarriesBuilderUsernsArgs(t *testing.T) {
	src, err := os.ReadFile("templates.go")
	if err != nil {
		t.Fatal(err)
	}
	text := string(src)
	calls := strings.Count(text, `"bash", script,`)
	flagged := strings.Count(text, "builderUsernsArgs()")
	if calls != 4 || flagged != calls {
		t.Fatalf("templates.go: %d template-from-docker.sh invocations, %d carry builderUsernsArgs(); want 4 and 4", calls, flagged)
	}
}
