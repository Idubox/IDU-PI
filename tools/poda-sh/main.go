// poda-sh is the shell PODA gives an agent inside its Windows sandbox, where Git for Windows' bash cannot start: the
// msys runtime it needs fails inside an AppContainer. It runs `-c <command> [name [args...]]` with mvdan.cc/sh, a
// POSIX shell written in Go, and the core utilities u-root writes in Go (cat, cp, find, ls, mkdir, mv, rm, touch,
// xargs...), so it needs no other program. It is a convenience for the agent, not a boundary: the sandbox is.
package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"

	"mvdan.cc/sh/moreinterp/coreutils"
	"mvdan.cc/sh/v3/expand"
	"mvdan.cc/sh/v3/interp"
	"mvdan.cc/sh/v3/syntax"
)

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	if len(args) < 2 || args[0] != "-c" {
		fmt.Fprintln(os.Stderr, "usage: poda-sh -c <command> [name [args...]]")
		return 2
	}
	file, err := syntax.NewParser().Parse(strings.NewReader(args[1]), "")
	if err != nil {
		fmt.Fprintln(os.Stderr, "poda-sh:", err)
		return 2
	}
	options := []interp.RunnerOption{
		interp.StdIO(os.Stdin, os.Stdout, os.Stderr),
		interp.Env(expand.ListEnviron(os.Environ()...)),
		interp.ExecHandlers(coreutils.ExecHandler),
	}
	// As with `sh -c`, the arguments after the name that stands for $0 are $1, $2...
	if len(args) > 2 {
		options = append(options, interp.Params(append([]string{"--"}, args[3:]...)...))
	}
	runner, err := interp.New(options...)
	if err != nil {
		fmt.Fprintln(os.Stderr, "poda-sh:", err)
		return 2
	}
	err = runner.Run(context.Background(), file)
	var status interp.ExitStatus
	if errors.As(err, &status) {
		return int(status)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "poda-sh:", err)
		return 1
	}
	return 0
}
