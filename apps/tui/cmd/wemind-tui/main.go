package main

import (
	"flag"
	"fmt"
	"os"

	tea "charm.land/bubbletea/v2"

	"github.com/imwangpan/WeMind/apps/tui/internal/api"
	"github.com/imwangpan/WeMind/apps/tui/internal/ui"
)

var version = "dev"

func main() {
	showVersion := flag.Bool("version", false, "打印版本后退出")
	flag.Parse()
	if *showVersion {
		fmt.Println(version)
		return
	}

	root, err := api.Root()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	accounts, err := api.Discover(root)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}

	program := tea.NewProgram(ui.New(accounts, version))
	if _, err := program.Run(); err != nil {
		fmt.Fprintln(os.Stderr, "TUI 退出：", err)
		os.Exit(1)
	}
}
