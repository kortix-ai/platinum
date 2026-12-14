// Command volcheck replays an offline volume workload recording. It never
// contacts a host or changes a volume. A clean report covers only the supplied
// operations and scans, including the coverage and warnings in the report.
package main

import (
	"flag"
	"fmt"
	"os"
)

func main() {
	dir := flag.String("dir", "", "directory containing history.jsonl, commits.jsonl and trees.jsonl")
	flag.Parse()
	if *dir == "" || flag.NArg() != 0 {
		flag.Usage()
		os.Exit(2)
	}
	c, err := checkMain(*dir)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	c.report(os.Stdout)
	if len(c.anoms) > 0 {
		os.Exit(1)
	}
}
