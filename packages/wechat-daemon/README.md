# @wemind/cli — 命令 `wemind`

> **你的 AI 大脑，挂在微信上。** 常驻微信 Bot daemon：自己长轮询 iLink 收消息，调用常驻 **ACP agent** 生成回复，再自动发回微信。

支持运行时切换大脑、多任务并行（worker 进程池）、会话管理、多账号、收文本/图片/语音/文件/视频，发文本/图片/文件/视频（语音只收不发），以及长回复自动转 `.md`。

> **包名 `@wemind/cli`，命令名 `wemind`。** `npx` 必须写全包名：`npx -y @wemind/cli <子命令>`。

## 环境要求

- Node.js >= 24.11。
- 较新的微信客户端，并启用 ClawBot 插件。
- PATH 上有一个支持 **ACP** 的 agent。`wemind agent` 只复制本机定义（可选 adapter），不安装 agent 本体。

内置预设：`opencode`、`cline`、`qoder`、`gemini`、`deepseek`（DSH）、`kiro`、`copilot`，以及经适配器接入的 `claude-code`、`codex`、`pi`。未指定时按 `opencode → cline → qoder → gemini → deepseek → kiro` 自动探测；copilot 和三个适配器类 agent 需要显式选用。后三个要先全局安装适配器 CLI：`npm i -g @agentclientprotocol/claude-agent-acp` / `@agentclientprotocol/codex-acp` / `pi-acp`。

## 安装与升级

```bash
npm i -g @wemind/cli     # 安装后得到 wemind 命令
wemind version
wemind list              # 账号与运行状态

npm i -g @wemind/cli@latest
wemind stop <账号> && wemind start <账号>   # 已在运行的 daemon 不会自动换代码
```

## 三步上手

```bash
wemind login --label 工作号 --start   # ① 扫码登录 + 启动常驻
wemind list                          # ② 看账号、状态、当前大脑
wemind brain check                   # ③ 验证大脑能完成 ACP 握手
```

之后在微信里发一句话就会收到回复。`brain check` 不过就先按提示装/选 agent，别急着发消息。日志在 `~/.wemind/<账号>/daemon.log`，用 `wemind log` 看。

## 常用命令

| 命令                                                                                  | 作用                                                                            |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `wemind login [--label 名] [--start]`                                                 | 扫码登录，`--start` 顺带启动常驻                                                |
| `wemind list`                                                                         | 账号、别名、状态、当前大脑、worker 池                                           |
| `wemind log [key\|label] [--lines N] [--errors] [--file N]`                           | 看日志尾部；`--errors` 只看 WARN/ERROR 并带上下文                               |
| `wemind start / stop [key\|label]`                                                    | 启动 / 停止某账号（`start --all` 启动全部）                                     |
| `wemind autostart install\|status\|uninstall`                                         | 开机自启；检测到 PM2 优先用 PM2                                                 |
| `wemind brain [show\|set\|check]` / `brain switch <agent>`                            | 查看 / 写盘 / 自检 / 热切换；`set` 要再 `switch` 或重启才生效                   |
| `wemind agent list\|show\|spec\|probe\|check\|add\|remove`                            | 查看、探测、校验、复制安装本机定义                                              |
| `wemind session new\|list\|resume\|rename\|delete`                                    | 会话管理；恢复失败会如实报错，不静默新建                                        |
| `wemind config show\|home-mode\|reload` / `config agent`/`wechat`/`reply-style`/`env` | 看模式与路径；改配置；`reload` 三态重启                                         |
| `wemind task "…" [--cwd 目录] [--agent 名]`                                           | 本地派发任务；`task-list` / `task-reply` / `task-resume-all` / `task-stop` 配套 |
| `wemind mcp list\|enable\|disable\|add\|remove`                                       | 仅 `managed` 的 MCP 激活集；`direct` 交给 Agent 自己管                          |
| `wemind workspace show\|set\|reset`                                                   | 看 / 设 / 重置 brain 或 worker 工作区                                           |

完整命令表（含微信指令）见 [`docs/使用指南/命令一览.md`](../../docs/使用指南/命令一览.md)。

## 常驻怎么跑

`wemind start` 默认用内置跨平台 watchdog：后台拉起 `wemind _watchdog`，循环执行 `wemind daemon`，退出 5 秒后重拉；连续崩 50 次后放弃，跑稳 10 分钟才重置计数（`WEMIND_MAX_RESTARTS` 可改）。也可以用 `--runner pm2` 交给 PM2。

开机自启：

- **Windows**：登录触发的计划任务跑 `wemind start --all`，重拉交给内置 watchdog；计划任务被拒时降级到 `HKCU\...\Run`。装了 PM2 时用 `wemind-autostart-pm2` 任务跑 `start --all --runner pm2`。
- **Linux systemd / macOS launchd**：单元必须跑 `wemind daemon`（前台常驻），由 supervisor 自己重拉；**不要写 `wemind start`**，否则会被判「服务已退出」并反复重启。

同一账号只用一套常驻方案（builtin / PM2 / 系统触发器）；两套会抢同一个 bot token。细节见 [部署与运维](../../docs/repowiki/10-部署与运维.md) 与 [开机自启](../../docs/部署与运维/开机自启.md)。

## 数据与安全

- 所有状态在 `~/.wemind/<账号>/`：`account.json` 凭证、`state.json` 游标、`allowFrom.json` 白名单、`brain.json` 大脑、`runtime.json`、`workspace.json`、`media/inbound/`、`daemon.log` 等；`WECHAT_DATA_DIR` 可改根目录。完整清单和环境变量见 [速查](../../docs/使用指南/速查-数据目录与环境变量.md)。
- 本机 agent 定义在 `~/.wemind/.agents/<name>.json`，同名整条覆盖内置；`WEMIND_AGENTS_DIR` 可改位置，默认不创建。
- ⚠️ 内置预设默认免审批：能给这个 bot 发消息的人，就能让大脑在本机执行工具。只有**登录者**能发消息；`allowFrom.json` 是给**别人**放行才用的白名单（登录者始终放行，清空只会更严）。要恢复逐次拒绝设 `WEMIND_ACP_AUTO_ALLOW=0`。
- `account.json` / `state.json` 在 POSIX 下是 `600`；**Windows 下是明文**，请用文件夹权限或磁盘加密。
- 出站附件只认显式 `[附件](file:///绝对路径)` / `[文件](...)` / `[视频](...)`；拒绝 UNC、Windows NTFS 数据流、敏感文件，单文件默认上限 25MB。临时放行用微信指令 `允许敏感文件 [分钟]`（默认 2 分钟，最多 30）。
- 同一个 bot token 只能有一个程序收消息：本 daemon 与 `@wemind/wechat-mcp` 二选一。

## 与 MCP 形态的区别

|            | `@wemind/cli`                    | `@wemind/wechat-mcp`     |
| ---------- | -------------------------------- | ------------------------ |
| 谁长轮询   | daemon 自己                      | MCP 客户端               |
| 谁生成回复 | 常驻 ACP agent                   | 客户端背后的模型         |
| 能力       | 7×24、远程任务、多账号、完整媒体 | 6 个工具，媒体只给占位符 |

## 文档

- [WeMind 主仓库](https://github.com/imwangpan/WeMind)
- [新手教程](../../docs/使用指南/新手教程.md)
- [接入其它 ACP Agent](../../docs/接入方案/接入其它-ACP-Agent.md)
- [发版手册](../../docs/发布与变更记录/如何发布新版本.md)

## License

MIT
