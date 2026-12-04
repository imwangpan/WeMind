package ui

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"charm.land/lipgloss/v2"
)

func TestThemeModeRoundTrip(t *testing.T) {
	root := t.TempDir()
	t.Setenv("WEMIND_HOME", root)
	if err := saveThemeMode(themeLight); err != nil {
		t.Fatal(err)
	}
	mode, err := loadThemeMode()
	if err != nil {
		t.Fatal(err)
	}
	if mode != themeLight {
		t.Fatalf("mode = %q", mode)
	}
}

func TestNextThemeMode(t *testing.T) {
	if got := nextThemeMode(themeAuto); got != themeDark {
		t.Fatalf("auto -> %q", got)
	}
	if got := nextThemeMode(themeDark); got != themeLight {
		t.Fatalf("dark -> %q", got)
	}
	if got := nextThemeMode(themeLight); got != themeAuto {
		t.Fatalf("light -> %q", got)
	}
}

func TestViewFitsTerminal(t *testing.T) {
	for _, size := range [][2]int{{80, 24}, {100, 30}, {120, 40}} {
		m := testModel()
		m.width, m.height = size[0], size[1]
		lines := strings.Split(m.render(), "\n")
		if len(lines) != size[1] {
			t.Fatalf("%v: lines = %d", size, len(lines))
		}
		for i, line := range lines {
			if w := lipgloss.Width(line); w > size[0] {
				t.Fatalf("%v: line %d width %d > %d", size, i, w, size[0])
			}
		}
	}
}

func TestThemeKeySaves(t *testing.T) {
	root := t.TempDir()
	t.Setenv("WEMIND_HOME", root)
	m := testModel()
	updated, cmd := m.Update(press("t"))
	m = updated.(Model)
	if m.themeMode == themeAuto {
		t.Fatalf("theme mode should change, got %q", m.themeMode)
	}
	if cmd != nil {
		if msg := cmd(); msg != nil {
			updated, _ = m.Update(msg)
			m = updated.(Model)
		}
	}
	body, err := os.ReadFile(root + "/tui.json")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(body), m.themeMode) {
		t.Fatalf("saved theme = %s", body)
	}
}

func TestThemeModeSaveTwice(t *testing.T) {
	root := t.TempDir()
	t.Setenv("WEMIND_HOME", root)
	if err := saveThemeMode(themeDark); err != nil {
		t.Fatal(err)
	}
	if err := saveThemeMode(themeLight); err != nil {
		t.Fatal(err)
	}
	mode, err := loadThemeMode()
	if err != nil || mode != themeLight {
		t.Fatalf("mode = %q, err = %v", mode, err)
	}
}

func TestThemeModeFallsBackWhenRootUnwritable(t *testing.T) {
	root := t.TempDir()
	blocked := filepath.Join(root, "not-a-dir")
	if err := os.WriteFile(blocked, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("WEMIND_HOME", blocked)
	fallback := filepath.Join(t.TempDir(), "tui.json")
	t.Setenv("WEMIND_TUI_THEME_FALLBACK", fallback)
	if err := saveThemeMode(themeDark); err != nil {
		t.Fatal(err)
	}
	mode, err := loadThemeMode()
	if err != nil || mode != themeDark {
		t.Fatalf("mode = %q, err = %v", mode, err)
	}
	if _, err := os.Stat(fallback); err != nil {
		t.Fatalf("fallback not written: %v", err)
	}
}
