package api

// Runtime 是 daemon 写在 <账号目录>/ui.json 里的运行态。
type Runtime struct {
	Version   int    `json:"version"`
	PID       int    `json:"pid"`
	Port      int    `json:"port"`
	Token     string `json:"token"`
	StartedAt string `json:"startedAt"`
}

// Account 是一个已登记账号的 TUI 视图。缺少 ui.json 时 Runtime 为空，
// DiscoveryErr 记录原因，界面显示为离线，而不是让整个 TUI 起不来。
type Account struct {
	Key          string
	Label        string
	Runtime      Runtime
	HasRuntime   bool
	DiscoveryErr string
}

// Client 返回这个账号的 API 客户端；只在 HasRuntime 时调用。
func (a Account) Client() *Client {
	return NewClient(a.Runtime)
}

type Overview struct {
	Version     string `json:"version"`
	GeneratedAt string `json:"generatedAt"`
	DataDir     string `json:"dataDir"`
	Account     struct {
		Key   string `json:"key"`
		Owner string `json:"owner"`
	} `json:"account"`
	Daemon struct {
		PID       int    `json:"pid"`
		UptimeMS  int64  `json:"uptimeMs"`
		StartedAt string `json:"startedAt"`
	} `json:"daemon"`
	Brain struct {
		Agent  *string `json:"agent"`
		Source *string `json:"source"`
		Model  *string `json:"model"`
	} `json:"brain"`
	Tasks struct {
		Total       int `json:"total"`
		Pending     int `json:"pending"`
		Running     int `json:"running"`
		Waiting     int `json:"waiting"`
		Interrupted int `json:"interrupted"`
		OnComputer  int `json:"on_computer"`
	} `json:"tasks"`
}

type Task struct {
	ID          int     `json:"id"`
	Agent       string  `json:"agent"`
	Status      string  `json:"status"`
	StatusLabel string  `json:"statusLabel"`
	Turns       int     `json:"turns"`
	StartedAt   int64   `json:"startedAt"`
	DurationMS  int64   `json:"durationMs"`
	Summary     string  `json:"summary"`
	Cwd         *string `json:"cwd"`
	Origin      *string `json:"origin"`
}

type TaskDetail struct {
	Task
	Key        string  `json:"key"`
	LastOutput *string `json:"lastOutput"`
}

type Logs struct {
	Path    string   `json:"path"`
	Total   int      `json:"total"`
	Hits    int      `json:"hits"`
	Shown   []string `json:"shown"`
	Rotated []string `json:"rotated"`
}

type Config struct {
	DataDir  string   `json:"dataDir"`
	HomeMode string   `json:"homeMode"`
	Agents   []string `json:"agents"`
	Brain    struct {
		Agent       *string `json:"agent"`
		Model       *string `json:"model"`
		WorkerAgent *string `json:"workerAgent"`
		WorkerModel *string `json:"workerModel"`
	} `json:"brain"`
	WeChat struct {
		ReplyStyle *string `json:"replyStyle"`
		Delegation string  `json:"delegation"`
	} `json:"wechat"`
	ControlMCP struct {
		Running bool `json:"running"`
		Port    *int `json:"port"`
	} `json:"controlMcp"`
	Files struct {
		Brain    string `json:"brain"`
		WeChat   string `json:"wechat"`
		HomeMode string `json:"homeMode"`
	} `json:"files"`
}

type Action struct {
	Message string `json:"message"`
}

// ConfigPatch 是结构化配置修改；map 允许传 null 清空 model/worker。
type ConfigPatch map[string]any

type ConfigUpdate struct {
	Config          Config `json:"config"`
	RestartRequired bool   `json:"restartRequired"`
}

type ThemeResult struct {
	Theme string `json:"theme"`
	Path  string `json:"path"`
}
