# wemind-tui

WeMind 的本机 TUI 运维面板。它读 `~/.wemind/accounts.json` 和每个账号的 `ui.json`，通过 daemon 的 `/api/v1` 取数据；配置编辑也走 API。不直接读任务/日志文件，也不接管微信连接。

## 构建

```bash
cd apps/tui
CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o wemind-tui.exe ./cmd/wemind-tui
```

## 运行

```bash
./wemind-tui.exe
```

`WEMIND_HOME` 可覆盖 WeMind 根目录，默认 `~/.wemind`。

## 快捷键

- `1`–`4`、`←`/`→`、`Tab` 或点击顶部导航切换页面；`↑`/`↓` 移动，`j/k` 保留为别名。任务页的“全部/运行/等你/待继续”可直接点击，`f` 也可循环。
- `enter` 打开任务详情；`[`/`]` 切换账号；`s` 停止、`r` 重试（都会二次确认）。
- `ctrl+p` 或 `:` 打开命令面板，可筛选并执行刷新、切页、筛选、停止/重试、日志过滤、切账号等动作。
- 配置页 `↑`/`↓` 选字段，`enter`/`e` 编辑；`agent`/`worker` 会弹出可选列表，枚举字段直接 `enter` 切换。可编辑字段用 accent 色和“可编辑”标记，只读字段用 muted 色和“只读”标记。只改结构化字段，不直接编辑 JSON；改动 brain/homeMode 后会提示重启 daemon。只读区列出 worker model、数据目录、端口和配置文件路径，不显示 token。
- 日志页显示时间、模块、等级颜色，长行自动换行；`PgUp`/`PgDn`、`Home`/`End` 翻页/滚动，右侧固定滚动条，`l` 切换级别、`/` 搜索、`e` 只看错误、`p` 暂停。
- 顶部是 3 行高的标题区，中间一行是反白 `WeMind` 徽标 + `@wemind/cli 控制台` 标语；标题区用 `Surface`，导航区用 `Chrome`，内容区用 `Bg`，卡片和表格不额外涂 `Surface`。默认用安全 Unicode 图标。装了 Nerd Font 并设置 `WEMIND_TUI_ICONS=nerd` 后，可显示 superfile 风格的文件夹/终端图标。
- `t` 在自动/深色/浅色之间切换，选择由 daemon 写入 `~/.wemind/tui.json`，下次启动沿用；`auto` 会读取终端背景色（不是 Windows 系统主题），终端不响应时默认深色。daemon 不在时才退回本地文件；沙箱里本地写不了也不影响在线保存。
- 日志页直接拖动按字符选择；拖到顶部/底部会持续滚动，松开自动复制。`y` 复制选中，`Y` 复制全部筛选日志。
- 原生拖选：多数终端按住 `Shift` 拖动（Windows Terminal 默认）。
- `v` 进入复制模式：临时释放鼠标捕获，可用终端拖选复制；再按 `v` 退出。

## 调试

TUI 是终端程序，最省事的调试不是反复开窗口，而是固定尺寸的 golden 快照：

```bash
cd apps/tui
go test ./internal/ui -run TestGoldenScreens -update   # 改完布局后更新快照
go test ./internal/ui -run TestGoldenScreens          # 确认渲染没变
git diff -- internal/ui/testdata                      # 直接看 80×24 / 120×36 的纯文本渲染
```

快照在 `internal/ui/testdata/`，覆盖总览、任务、配置、日志四个页面。验证颜色/背景时再配合 `go test ./...` 里的 ANSI 断言；需要真实终端手感时，用 `wgo run ./cmd/wemind-tui` 热重载。

`wemind tui` 只打开已全局安装的 `@wemind/tui`；没装时提示 `wemind tui --install`。开发时也可以直接运行本地构建的 `wemind-tui.exe`。
