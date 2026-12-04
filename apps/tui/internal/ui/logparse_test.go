package ui

import "testing"

func TestParseLogLineWithTimestamp(t *testing.T) {
	p := parseLogLine("[wemind/wechat-daemon/acp][ERROR] 2026-12-03T10:00:01.000Z prompt failed")
	if p.scope != "wechat-daemon/acp" || p.level != "ERROR" || p.time == "--:--:--" || p.msg != "prompt failed" {
		t.Fatalf("parsed = %+v", p)
	}
}

func TestParseLogLineLegacy(t *testing.T) {
	p := parseLogLine("[wemind/wechat-daemon][WARN] old line")
	if p.level != "WARN" || p.msg != "old line" || p.time != "--:--:--" {
		t.Fatalf("parsed = %+v", p)
	}
}
