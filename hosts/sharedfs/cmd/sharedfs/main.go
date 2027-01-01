// Command sharedfs runs the two halves of a shared volume:
//
//	sharedfs metad   the metadata service (stateless; next to the control plane)
//	sharedfs mount   the per-host client that mounts one volume with FUSE
//
// plus operator tools (metad-gc, metad-wipe, metad-kvbytes, versions,
// restore). Subcommands register themselves from their own file's init().
package main

import (
	"fmt"
	"os"
	"sort"
)

// version is set at build time (-ldflags "-X main.version=git:<sha>").
var version = "dev"

func init() {
	register("version", func([]string) error { fmt.Println(version); return nil })
}

// commands maps a subcommand name to its entry point. args excludes the
// subcommand name itself (parse them with a flag.NewFlagSet).
var commands = map[string]func(args []string) error{}

// register adds a subcommand. Call it from init().
func register(name string, fn func(args []string) error) {
	if _, dup := commands[name]; dup {
		panic("sharedfs: duplicate subcommand " + name)
	}
	commands[name] = fn
}

func usage() {
	names := make([]string, 0, len(commands))
	for n := range commands {
		names = append(names, n)
	}
	sort.Strings(names)
	fmt.Fprintf(os.Stderr, "usage: sharedfs <command> [flags]\ncommands:\n")
	for _, n := range names {
		fmt.Fprintf(os.Stderr, "  %s\n", n)
	}
}

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	fn, ok := commands[os.Args[1]]
	if !ok {
		fmt.Fprintf(os.Stderr, "sharedfs: unknown command %q\n", os.Args[1])
		usage()
		os.Exit(2)
	}
	if err := fn(os.Args[2:]); err != nil {
		fmt.Fprintf(os.Stderr, "sharedfs %s: %v\n", os.Args[1], err)
		os.Exit(1)
	}
}
