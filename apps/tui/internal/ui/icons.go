package ui

import (
	"os"
	"strings"
)

// iconSet keeps the UI readable without a Nerd Font. Set WEMIND_TUI_ICONS=nerd
// after installing one (for example CaskaydiaCove Nerd Font) to get the
// folder/file style used by terminal file managers.
type iconSet struct {
	Overview string
	Tasks    string
	Config   string
	Logs     string
	Account  string
	Online   string
	Offline  string
	Stop     string
	Retry    string
	Pause    string
	Play     string
	Search   string
	Help     string
	Warning  string
	Error    string
	Info     string
}

func icons() iconSet {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("WEMIND_TUI_ICONS"))) {
	case "nerd", "nerdfont", "nerd-font", "1", "true":
		return iconSet{
			Overview: "\uf080", // chart
			Tasks:    "\uf0ae", // list
			Config:   "\uf013", // gear
			Logs:     "\uf120", // terminal
			Account:  "\uf007", // user
			Online:   "\uf111", // circle
			Offline:  "\uf10c", // circle-o
			Stop:     "\uf04d", // stop
			Retry:    "\uf021", // refresh
			Pause:    "\uf04c", // pause
			Play:     "\uf04b", // play
			Search:   "\uf002", // search
			Help:     "\uf059", // question-circle
			Warning:  "\uf071", // warning
			Error:    "\uf057", // times-circle
			Info:     "\uf05a", // info-circle
		}
	default:
		return iconSet{
			Overview: "▦",
			Tasks:    "▤",
			Config:   "⚙",
			Logs:     "≡",
			Account:  "◉",
			Online:   "●",
			Offline:  "○",
			Stop:     "■",
			Retry:    "↻",
			Pause:    "‖",
			Play:     "▶",
			Search:   "/",
			Help:     "?",
			Warning:  "!",
			Error:    "×",
			Info:     "i",
		}
	}
}
