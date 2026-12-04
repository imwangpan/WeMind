package ui

import (
	"regexp"
	"strings"
	"time"

	"github.com/mattn/go-runewidth"
)

var logPrefixRE = regexp.MustCompile(`^\[wemind/([^\]]+)\]\[(DEBUG|INFO|WARN|ERROR)\]\s*(.*)$`)
var logLegacyRE = regexp.MustCompile(`^\[wemind/([^\]]+)\]\s*(.*)$`)
var logTimeRE = regexp.MustCompile(`^(\d{4}-\d\d-\d\dT[0-9:.]+Z?)\s+(.*)$`)

type logParts struct {
	time  string
	scope string
	level string
	msg   string
}

func parseLogLine(line string) logParts {
	p := logParts{level: "INFO", scope: "daemon", msg: line}
	if m := logPrefixRE.FindStringSubmatch(line); m != nil {
		p.scope, p.level, p.msg = m[1], m[2], m[3]
	} else if m := logLegacyRE.FindStringSubmatch(line); m != nil {
		p.scope, p.msg = m[1], m[2]
	}
	if m := logTimeRE.FindStringSubmatch(p.msg); m != nil {
		if t, err := time.Parse(time.RFC3339Nano, m[1]); err == nil {
			p.time = t.Local().Format("15:04:05")
			p.msg = m[2]
		}
	}
	if p.time == "" {
		p.time = "--:--:--"
	}
	return p
}

// wrapText 按显示宽度折行；不截断内容，空的续行保留。
func wrapText(s string, width int) []string {
	if width < 1 {
		return []string{s}
	}
	if s == "" {
		return []string{""}
	}
	var out []string
	var b strings.Builder
	used := 0
	for _, r := range s {
		rw := runewidth.RuneWidth(r)
		if used+rw > width && used > 0 {
			out = append(out, b.String())
			b.Reset()
			used = 0
		}
		b.WriteRune(r)
		used += rw
	}
	out = append(out, b.String())
	return out
}
