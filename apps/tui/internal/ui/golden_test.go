package ui

import (
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"
)

var updateGolden = flag.Bool("update", false, "update golden files")

// TestGoldenScreens 是 TUI 的快速视觉回归：不开终端，直接把固定尺寸的
// 渲染结果落到 testdata。改布局后先跑 -update 看 diff，再跑普通测试。
func TestGoldenScreens(t *testing.T) {
	cases := []struct {
		name   string
		screen Screen
	}{
		{"overview", ScreenOverview},
		{"tasks", ScreenTasks},
		{"config", ScreenConfig},
		{"logs", ScreenLogs},
	}
	for _, size := range [][2]int{{80, 24}, {120, 36}} {
		for _, tc := range cases {
			m := testModel()
			m.width, m.height = size[0], size[1]
			m.screen = tc.screen
			name := tc.name + "-" + itoa(size[0]) + "x" + itoa(size[1]) + ".golden"
			got := trimGolden(ansi.Strip(m.render()))
			path := filepath.Join("testdata", name)
			if *updateGolden {
				if err := os.MkdirAll("testdata", 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, []byte(got), 0o644); err != nil {
					t.Fatal(err)
				}
				continue
			}
			want, err := os.ReadFile(path)
			if err != nil {
				t.Fatalf("%s: %v (run go test ./internal/ui -run TestGoldenScreens -update)", name, err)
			}
			wantText := trimGolden(string(want))
			if got != wantText {
				t.Fatalf("%s 渲染结果变了；确认后运行 -update。\n--- got ---\n%s", name, got)
			}
		}
	}
}

// trimGolden 去掉每行末尾的空格，避免 golden 文件出现无意义的 trailing whitespace。
func trimGolden(s string) string {
	lines := strings.Split(strings.TrimRight(s, "\n"), "\n")
	for i := range lines {
		lines[i] = strings.TrimRight(lines[i], " \t")
	}
	return strings.Join(lines, "\n") + "\n"
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	return string(b[i:])
}
