package ui

import (
	"encoding/json"
	"fmt"
	"image/color"
	"os"
	"path/filepath"
	"strings"

	"charm.land/lipgloss/v2"

	"github.com/imwangpan/WeMind/apps/tui/internal/api"
)

// Theme 是一套终端能表达的设计令牌。TUI 默认不涂满背景，只把颜色用在
// 文字、边框、选中态和少量强调块上；这样不会破坏用户自己的终端配色。
type Theme struct {
	IsDark  bool
	NoColor bool

	Bg, Chrome, Surface, Root       color.Color
	Selected, ErrRow                color.Color
	Border, Divider                 color.Color
	Text, Muted, Accent, Brand      color.Color
	OK, Warn, Error, Info, OnAccent color.Color
}

func NewTheme(isDark bool) Theme {
	ld := lipgloss.LightDark(isDark)
	c := lipgloss.Color
	noColor := os.Getenv("NO_COLOR") != "" || os.Getenv("TERM") == "dumb"
	return Theme{
		IsDark:   isDark,
		NoColor:  noColor,
		Bg:       ld(c("#fbfbfd"), c("#1a1b26")),
		Chrome:   ld(c("#eceef5"), c("#16161e")),
		Surface:  ld(c("#dfe2ee"), c("#24283b")),
		Root:     ld(c("#e4e7f1"), c("#0f1019")),
		Selected: ld(c("#e0e6f8"), c("#2f3549")),
		ErrRow:   ld(c("#fbe3e8"), c("#3a2a3a")),
		Border:   ld(c("#d0d4e4"), c("#3b4261")),
		Divider:  ld(c("#dcdfec"), c("#2a2e45")),
		Text:     ld(c("#2e3248"), c("#c0caf5")),
		Muted:    ld(c("#5f6585"), c("#8a93bf")),
		Accent:   ld(c("#2e5bd8"), c("#7aa2f7")),
		Brand:    ld(c("#7c4dcc"), c("#bb9af7")),
		OK:       ld(c("#2a7a2e"), c("#9ece6a")),
		Warn:     ld(c("#9a6200"), c("#e0af68")),
		Error:    ld(c("#c62d4a"), c("#f7768e")),
		Info:     ld(c("#0b7285"), c("#7dcfff")),
		OnAccent: ld(c("#eceef5"), c("#16161e")),
	}
}

func (t Theme) plain() lipgloss.Style {
	return lipgloss.NewStyle()
}

func (t Theme) fg(c color.Color) lipgloss.Style {
	if t.NoColor {
		return t.plain()
	}
	return lipgloss.NewStyle().Foreground(c)
}

func (t Theme) bold(c color.Color) lipgloss.Style {
	if t.NoColor {
		return lipgloss.NewStyle().Bold(true)
	}
	return lipgloss.NewStyle().Bold(true).Foreground(c)
}

func (t Theme) on(fg, bg color.Color) lipgloss.Style {
	if t.NoColor {
		return lipgloss.NewStyle().Reverse(true)
	}
	return lipgloss.NewStyle().Foreground(fg).Background(bg)
}

func (t Theme) selectedStyle() lipgloss.Style {
	if t.NoColor {
		return lipgloss.NewStyle().Reverse(true)
	}
	return lipgloss.NewStyle().Foreground(t.Text).Background(t.Selected)
}

// paintSelected 只加选中背景，保留日志原有的时间/等级颜色；并在每个 ANSI
// reset 后重新铺背景，避免原样式把选中底色清掉。
func (t Theme) paintSelected(s string) string {
	if t.NoColor {
		return t.selectedStyle().Render(s)
	}
	probe := lipgloss.NewStyle().Background(t.Selected).Render("X")
	prefix := ""
	if i := strings.Index(probe, "X"); i > 0 {
		prefix = probe[:i]
	}
	painted := prefix + s
	painted = strings.ReplaceAll(painted, "\x1b[0m", "\x1b[0m"+prefix)
	painted = strings.ReplaceAll(painted, "\x1b[m", "\x1b[m"+prefix)
	return painted + "\x1b[0m"
}

func (t Theme) borderStyle() lipgloss.Style { return t.fg(t.Border) }

func (t Theme) modeLabel(mode string) string {
	switch mode {
	case "dark":
		return "深色"
	case "light":
		return "浅色"
	default:
		return "自动（跟随终端）"
	}
}

const (
	themeAuto  = "auto"
	themeDark  = "dark"
	themeLight = "light"
)

type themeFile struct {
	Version int    `json:"version"`
	Theme   string `json:"theme"`
}

func normalizeThemeMode(mode string) string {
	switch mode {
	case themeDark, themeLight:
		return mode
	default:
		return themeAuto
	}
}

// loadThemeMode 从设备级主题文件读模式。优先用 ~/.wemind/tui.json；
// 如果 TUI 被沙箱限制写不了 ~/.wemind，则用用户配置目录下的副本。
// 读不到或格式不对时回退 auto，不让一个坏文件阻止 TUI 启动。
func loadThemeMode() (string, error) {
	for _, path := range themeLoadCandidates() {
		raw, err := os.ReadFile(path)
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			continue
		}
		var f themeFile
		if err := json.Unmarshal(raw, &f); err != nil {
			continue
		}
		return normalizeThemeMode(f.Theme), nil
	}
	return themeAuto, nil
}

func themeFallbackPath() string {
	if fallback := os.Getenv("WEMIND_TUI_THEME_FALLBACK"); fallback != "" {
		return fallback
	}
	if dir, err := os.UserConfigDir(); err == nil {
		return filepath.Join(dir, "WeMind", "tui.json")
	}
	return ""
}

// themeSaveCandidates 优先写 ~/.wemind；沙箱写不了时才写用户配置目录。
func themePathCandidates() []string {
	var out []string
	if root, err := api.Root(); err == nil {
		out = append(out, filepath.Join(root, "tui.json"))
	}
	if fallback := themeFallbackPath(); fallback != "" {
		out = append(out, fallback)
	}
	return out
}

// themeLoadCandidates 先读回退副本：它存在通常说明主路径对当前进程不可写。
func themeLoadCandidates() []string {
	var out []string
	if fallback := themeFallbackPath(); fallback != "" {
		out = append(out, fallback)
	}
	if root, err := api.Root(); err == nil {
		out = append(out, filepath.Join(root, "tui.json"))
	}
	return out
}

func saveThemeMode(mode string) error {
	body, err := json.MarshalIndent(themeFile{Version: 1, Theme: normalizeThemeMode(mode)}, "", "  ")
	if err != nil {
		return err
	}
	body = append(body, '\n')
	var errs []string
	for _, dst := range themePathCandidates() {
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", dst, err))
			continue
		}
		if err := writeThemeFile(dst, body); err != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", dst, err))
			continue
		}
		// 主路径写成功时，清掉可能更旧的回退副本，避免下次启动读回旧主题。
		if root, err := api.Root(); err == nil {
			primary := filepath.Join(root, "tui.json")
			if dst != primary {
				_ = os.Remove(primary)
			} else {
				for _, other := range themePathCandidates()[1:] {
					if other != dst {
						_ = os.Remove(other)
					}
				}
			}
		}
		return nil
	}
	return fmt.Errorf("保存主题失败：%s", strings.Join(errs, "；"))
}

// writeThemeFile 先直接覆盖；失败再写临时文件后 rename。主题文件很小，
// 不需要为原子性牺牲沙箱环境下的可写路径。
func writeThemeFile(dst string, body []byte) error {
	directErr := os.WriteFile(dst, body, 0o600)
	if directErr == nil {
		return nil
	}
	tmp := filepath.Join(filepath.Dir(dst), fmt.Sprintf(".tui.json.%d.tmp", os.Getpid()))
	if err := os.WriteFile(tmp, body, 0o600); err != nil {
		return fmt.Errorf("%v；临时文件也失败：%w", directErr, err)
	}
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("%v；替换也失败：%w", directErr, err)
	}
	return nil
}
func nextThemeMode(mode string) string {
	switch normalizeThemeMode(mode) {
	case themeDark:
		return themeLight
	case themeLight:
		return themeAuto
	default:
		return themeDark
	}
}
