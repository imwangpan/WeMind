package ui

import (
	"strings"

	"github.com/charmbracelet/x/ansi"
	"github.com/mattn/go-runewidth"
)

// logPoint 是日志区里的一个字符位置。row 是这条日志换行后的第几行，
// col 是显示列（从 0 开始）。用它而不是只记日志下标，才能从任意位置开始选。
type logPoint struct {
	log int
	row int
	col int
}

func pointLess(a, b logPoint) bool {
	if a.log != b.log {
		return a.log < b.log
	}
	if a.row != b.row {
		return a.row < b.row
	}
	return a.col < b.col
}

// selectionRange 返回当前日志行里被选中的列区间，end 不含。
func (m Model) selectionRange(log, row, width int) (int, int, bool) {
	if !m.selActive {
		return 0, 0, false
	}
	start := logPoint{log: m.selStart, row: m.selStartRow, col: m.selStartCol}
	end := logPoint{log: m.selEnd, row: m.selEndRow, col: m.selEndCol}
	if pointLess(end, start) {
		start, end = end, start
	}
	if log < start.log || log > end.log {
		return 0, 0, false
	}
	if log == start.log && row < start.row {
		return 0, 0, false
	}
	if log == end.log && row > end.row {
		return 0, 0, false
	}
	from, to := 0, width
	if m.selPending && log == start.log && row == start.row {
		return 0, width, true
	}
	if log == start.log && row == start.row {
		from = start.col
	}
	if log == end.log && row == end.row {
		to = end.col + 1
	}
	from = clamp(from, 0, width)
	to = clamp(to, 0, width)
	if to <= from {
		return 0, 0, false
	}
	return from, to, true
}

// logPointAtY 把日志区的一行屏幕坐标映射成日志下标和换行后的行号。
func (m Model) logPointAtY(y int) (int, int) {
	logs := m.filteredLogs()
	if len(logs) == 0 {
		return 0, 0
	}
	row := clamp(y-m.logsContentTop(), 0, m.logsPageSize()-1)
	for i := m.logsIx; i < len(logs); i++ {
		rows := len(m.logPlainRows(logs[i]))
		if row < rows {
			return i, row
		}
		row -= rows
	}
	last := len(logs) - 1
	return last, max(0, len(m.logPlainRows(logs[last]))-1)
}

// logPlainRows 返回日志在屏幕上的纯文本行，和 renderLogs 的换行保持一致。
func (m Model) logPlainRows(raw string) []string {
	p := parseLogLine(raw)
	prefix := p.time + " " + padRight(p.scope, scopeWidth) + " " + p.level + " "
	prefixWidth := runewidth.StringWidth(prefix)
	msgWidth := max(4, m.width-prefixWidth-2)
	parts := wrapText(p.msg, msgWidth)
	rows := make([]string, 0, len(parts))
	for i, part := range parts {
		if i == 0 {
			rows = append(rows, prefix+part)
		} else {
			rows = append(rows, strings.Repeat(" ", prefixWidth)+part)
		}
	}
	return rows
}

// copySelectionText 按字符区间拼接选中的显示行，保留时间、模块、等级前缀。
func (m Model) copySelectionText() (string, int) {
	logs := m.filteredLogs()
	if len(logs) == 0 || !m.selActive {
		return "", 0
	}
	start := logPoint{log: m.selStart, row: m.selStartRow, col: m.selStartCol}
	end := logPoint{log: m.selEnd, row: m.selEndRow, col: m.selEndCol}
	if pointLess(end, start) {
		start, end = end, start
	}
	start.log = clamp(start.log, 0, len(logs)-1)
	end.log = clamp(end.log, 0, len(logs)-1)
	width := max(1, m.width-2)
	var out []string
	for i := start.log; i <= end.log; i++ {
		rows := m.logPlainRows(logs[i])
		for row, text := range rows {
			from, to, ok := m.selectionRange(i, row, width)
			if !ok {
				continue
			}
			if to > runewidth.StringWidth(text) {
				to = runewidth.StringWidth(text)
			}
			if from < to {
				out = append(out, sliceCells(text, from, to))
			}
		}
	}
	return strings.Join(out, "\n"), len(out)
}

// sliceCells 按终端显示列切字符串，避免把 CJK 或 emoji 从中间切开。
func sliceCells(s string, from, to int) string {
	if from <= 0 && to >= runewidth.StringWidth(s) {
		return s
	}
	var b strings.Builder
	col := 0
	for _, r := range s {
		w := runewidth.RuneWidth(r)
		if w == 0 {
			w = 1
		}
		next := col + w
		if next > from && col < to {
			b.WriteRune(r)
		}
		col = next
		if col >= to {
			break
		}
	}
	return b.String()
}

// highlightCells 只给选中的字符加背景，保留原有的时间/等级颜色。
func highlightCells(line string, from, to int, style func(string) string) string {
	width := ansi.StringWidth(line)
	if from <= 0 && to >= width {
		return style(line)
	}
	from = clamp(from, 0, width)
	to = clamp(to, 0, width)
	if to <= from {
		return line
	}
	left := ansi.Truncate(line, from, "")
	mid := ansi.Truncate(ansi.TruncateLeft(line, from, ""), to-from, "")
	right := ansi.TruncateLeft(line, to, "")
	// 选区只加背景，保留原来的时间/等级颜色；style 内部会在每个 ANSI
	// reset 后重新铺背景，避免原样式把选中底色清掉。
	return left + style(mid) + right
}
