package ui

import (
	"fmt"
	"os/exec"
	"runtime"
	"strings"

	tea "charm.land/bubbletea/v2"
)

type clipboardMsg struct {
	lines int
	err   error
}

var clipboardWrite = writeClipboard

func copyTextCmd(text string, lines int) tea.Cmd {
	return func() tea.Msg {
		if text == "" {
			return clipboardMsg{err: fmt.Errorf("没有可复制的内容")}
		}
		return clipboardMsg{lines: lines, err: clipboardWrite(text)}
	}
}

// writeClipboard 优先用系统剪贴板命令；都不可用时返回错误，
// 不用 OSC 52，避免在 Windows Terminal 里输出到屏幕。
func writeClipboard(text string) error {
	commands := [][]string{}
	switch runtime.GOOS {
	case "windows":
		commands = append(commands, []string{"clip.exe"})
	case "darwin":
		commands = append(commands, []string{"pbcopy"})
	default:
		commands = append(commands,
			[]string{"wl-copy"},
			[]string{"xclip", "-selection", "clipboard"},
			[]string{"xsel", "--clipboard", "--input"},
		)
	}
	var lastErr error
	for _, argv := range commands {
		cmd := exec.Command(argv[0], argv[1:]...)
		cmd.Stdin = strings.NewReader(text)
		if err := cmd.Run(); err == nil {
			return nil
		} else {
			lastErr = err
		}
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("当前系统没有可用的剪贴板命令")
	}
	return lastErr
}
