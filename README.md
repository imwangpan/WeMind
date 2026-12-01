# WeMind

> _Your AI mind, reachable on WeChat. —— 你的 AI 大脑，在微信上随时可达。_

WeMind 让任何 AI Agent 都能通过「个人微信」收发消息。它把腾讯官方的 iLink / 微信 ClawBot 渠道封装成两种接入形态（均已发布到 npm）：一个 MCP Server 子包（`@wemind/wechat-mcp`），和一个常驻 daemon（`@wemind/cli`）。

| 形态                             | 怎么装                        | 适合                                                                          |
| -------------------------------- | ----------------------------- | ----------------------------------------------------------------------------- |
| **MCP Server**（`wemind-mcp`）   | `npm i -g @wemind/wechat-mcp` | 在 Claude Desktop / Cursor / OpenCode / Kiro 等已有客户端里让 AI 收发你的微信 |
| **常驻 daemon**（命令 `wemind`） | `npm i -g @wemind/cli`        | 要一个自己常驻、7×24 自动回复、还能远程派任务的微信 AI 助手                   |

> 另有一个**实验控制面**（`wemind control-mcp`）：不自带微信连接，只把运行中的 daemon 的任务能力暴露成本地 MCP 工具，给本机 Agent（brain、Claude Desktop、Cursor、OpenCode、脚本）查询/派发/回复/结束任务；brain 默认自动注入 `wemind_control`（ACP 型直接进会话；config 型 managed 自动写副本、direct 用 `wemind control-mcp install --agent <name>` 写一次）；`WEMIND_CONTROL_BRAIN=0` 可关；它在回合内派活会先进入 10 秒可拒绝的 `pending` 窗口。它不是第三种接微信形态；用法见 [接入控制 MCP](docs/接入方案/接入-控制-MCP.md)；用 `wemind control-mcp print-config` 可直接打印客户端配置。

常驻形态装完只需两步：`npm i -g @wemind/cli` → `wemind login --label 工作号 --start`（扫码登录并顺带常驻），之后 `wemind list` 看运行状态。

> ⚠️ **同一个微信 bot 账号只能有一个程序收消息**（同一份登录凭证不能同时被两个程序使用）：两种形态别同时跑，否则互相抢消息。
> ⚠️ **包名 ≠ 命令名**：装 `@wemind/cli`，敲 `wemind`。不安装、想临时跑一次时用 `npx -y @wemind/cli`（`npx` 按包名解析，写 `npx wemind` 不可用）。

**下一步**：**[新手教程](docs/使用指南/新手教程.md)**（从零开始，含扫码、开机自启、常见问题）｜ **[安装详解](#安装两种形态二选一)** ｜ 遇到问题看 [常见问题](#常见问题)

### AI 大脑：能接什么 agent

常驻助手需要一个「大脑」——一个**实现 ACP 协议的命令行程序**。内置 **10 个 agent 预设**：原生 ACP 的 `opencode` / `cline` / `qoder` / `gemini` / `deepseek`（DSH）/ `kiro`（**未配置时按此顺序自动探测**，按实测启动耗时排序；6 个都至少过了探针级实测（gemini 已通过真机 E2E，2026-11-01），opencode / cline / qoder / deepseek / kiro 另有长期真机使用），一个需显式选用的原生 ACP `copilot`（安装不代表已登录，不参与自动探测），以及三个需适配器的 `claude-code` / `codex` / `pi`（三者都已探针级实测 + 真机 E2E；只能显式选用，不参与自动探测）。**能不能接的四个必要条件**（可执行入口、实现 ACP 或装了适配器、覆盖最小方法集、能完成认证）与逐项判断见下方 [切换大脑 Agent](#切换大脑-agent通用化)。

```bash
wemind brain                 # 看当前用的是哪个大脑
wemind brain check           # 真起一次 ACP 握手，验证能不能用
wemind brain set qoder       # 换大脑（按账号写入磁盘，重启仍生效）
wemind brain set opencode --extra-args "--log-level debug"   # 只追加启动参数（保留预设的 ACP 模式参数；--args 是整段替换，漏掉会握手超时）
wemind brain switch opencode # 换大脑：daemon 在跑就不重启、不打断在途回合；失败自动退回原来那个
wemind session list          # 会话列表（新会话 / 恢复会话 / 重命名 / 删除同名子命令）
```

> **「支持 ACP」不等于能用**：`session/load`、`session/resume`（agent 自带的会话恢复方法）、图片输入、MCP 传输、反向请求都是**可降级项**（agent 没实现就退到简单做法），各家实现差别很大。完整判断流程、各 agent 实测结论见 **[docs/接入方案/接入其它-ACP-Agent.md](docs/接入方案/接入其它-ACP-Agent.md)**。

## 📖 文档导航

按你的身份选入口：

| 你是                                      | 从这里开始                                                                                                                                                                                                                           |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **第一次用**                              | [新手教程](docs/使用指南/新手教程.md) —— 一步步搭起你的微信 AI                                                                                                                                                                       |
| **想直接上手配置**                        | [安装（两种形态）](#安装两种形态二选一) · [MCP 客户端配置](#快速开始) · [挂到 Claude Desktop](#claude-desktop) · [挂到 Cursor](#cursor--其他-mcp-客户端)                                                                             |
| **想换 AI 大脑**                          | [切换大脑 Agent](#切换大脑-agent通用化) · [接入其它 ACP Agent](docs/接入方案/接入其它-ACP-Agent.md) · [OpenCode](docs/接入方案/接入-OpenCode.md) · [DeepSeek](docs/接入方案/接入-DeepSeek.md) · [Qoder](docs/接入方案/接入-Qoder.md) |
| **想用远程任务**                          | [使用指南-远程任务](docs/使用指南/使用指南-远程任务（worker）.md) · [本地双入口](docs/机制与协议说明/本地双入口-命令派发与查看回复.md)                                                                                               |
| **运维 / 部署**                           | [部署与运维](docs/repowiki/10-部署与运维.md) · [开机自启](docs/部署与运维/开机自启.md) · [跨平台常驻（pm2）](docs/部署与运维/跨平台常驻-pm2.md) · [数据目录与环境变量速查](docs/使用指南/速查-数据目录与环境变量.md)                 |
| **想改这个仓库 / 贡献代码**               | [开发指南](docs/repowiki/11-开发指南.md) · [系统架构](docs/repowiki/02-系统架构.md) · [发版手册](docs/发布与变更记录/如何发布新版本.md)                                                                                              |
| **维护者 / 发布新版本**                   | [如何发布新版本](docs/发布与变更记录/如何发布新版本.md) —— 两个正式包的版本号、CI 流程、验收与常见坑（控制 MCP 随 `@wemind/cli` 提供，不单独发布）                                                                                   |
| **AI 编码助手**（帮我改这个仓库的 agent） | 先读 [AGENTS.md](AGENTS.md) → [docs/ai/README.md](docs/ai/README.md) → [术语表](docs/ai/术语表.md)（写作口径）与 [任务配方](docs/ai/recipes/)                                                                                        |

深入架构、协议与运行机制：[docs/repowiki/](docs/repowiki/README.md) —— 依据源码整理的完整技术 wiki（含 Mermaid 图）。**全库文档总索引**在 [docs/README.md](docs/README.md)。

| 入口                                                     | 内容                                                    |
| -------------------------------------------------------- | ------------------------------------------------------- |
| [docs/README.md](docs/README.md)                         | **全库文档总索引**：按读者与主题分组                    |
| [AGENTS.md](AGENTS.md)                                   | **AI 编码助手入口**：30 秒定位、硬约束、改哪里、已知坑  |
| [docs/ai/README.md](docs/ai/README.md)                   | AI 上下文包：数据流、事实状态表、任务配方               |
| [docs/ai/术语表.md](docs/ai/术语表.md)                   | 术语含义与中英写作口径                                  |
| [RepoWiki 首页](docs/repowiki/README.md)                 | 按角色的阅读导航 + 章节目录                             |
| [系统架构](docs/repowiki/02-系统架构.md)                 | 三包协作、两种接入形态、poller/worker 解耦、双 ACP 进程 |
| [iLink 协议内核](docs/repowiki/03-iLink-协议内核.md)     | HTTP 客户端、协议类型、错误码、收发图加解密             |
| [daemon](docs/repowiki/05-daemon.md)                     | 消息路由、回合编排、连续发送上限管理                    |
| [ACP 大脑与副本](docs/repowiki/06-ACP-大脑与副本.md)     | 常驻 ACP 进程、MCP 副本、记忆继承、换大脑               |
| [远程任务 Worker](docs/repowiki/07-远程任务-Worker.md)   | 受控工作机、任务状态机、微信/本地双入口                 |
| [配置项与环境变量](docs/repowiki/09-配置项与环境变量.md) | 全部 env 速查表                                         |
| [llms.txt](llms.txt)                                     | 机器可读文档索引                                        |

> 本 README 是面向用户的使用说明；RepoWiki 是面向开发者的深度技术文档，两者互补。

## 功能

- **6 个 MCP 工具**：`login_qrcode`（取登录二维码）· `check_qrcode_status`（查扫码状态）· `logout`（登出并清凭证）· `get_messages`（长轮询收消息）· `send_text_message`（发文本）· `send_typing`（打字状态）
- **扫码登录**：生成终端文本二维码、PNG 图片、URL 链接三种方式
- **长轮询监听**：阻塞等待新消息，最长可等待 7 天
- **打字状态**：Agent 处理消息时自动显示「对方正在输入……」
- **状态持久化**：重启不丢失登录凭证和消息游标（记录「读到哪条消息了」）
- **独立运行**：无需 OpenClaw 框架，开箱即用

## 环境要求

- [Node.js](https://nodejs.org/) >= 24.11（发布包 `engines` 的下限；CI 在 Node 24.11 与 24 上验证）。**从源码构建**同样需要 Node >= 24.11（`tsdown` 的 engines 是 `^22.18.0 || >=24.11.0`；Node 20 已于 2026-04 EOL，不再支持）

## 项目结构（npm workspaces 三包）

本仓库是一个 monorepo，按职责拆为三个包，共享同一套 iLink 协议内核：

| 包                          | 路径                         | 说明                                                                                         | 发布                                                                   |
| --------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `@wemind/wechat-ilink-core` | `packages/wechat-ilink-core` | iLink 协议内核：HTTP 客户端、类型、会话守卫、账号/状态持久化、收图解密。不依赖任何使用它的包 | 私有（JIT 源码包；发布时内联进 `@wemind/cli` 与 `@wemind/wechat-mcp`） |
| `@wemind/wechat-mcp`        | `packages/wechat-mcp`        | MCP server：把内核能力暴露为 MCP 工具，供任意 MCP 客户端接入                                 | **已发布**（bin: `wemind-mcp`）                                        |
| `@wemind/cli`               | `packages/wechat-daemon`     | 独立常驻 daemon：长轮询 + 常驻 ACP 大脑自动收发                                              | **已发布**（命令 `wemind`）                                            |

> 📌 上表「发布」列指的是**该子包**是否发布到 npm：对外发布的是 `@wemind/wechat-mcp`（MCP 形态）与 `@wemind/cli`（完整应用 CLI，命令 `wemind`）两个入口；控制面随 `@wemind/cli` 一起提供，不是单独发布的包。`@wemind/wechat-mcp` 与 daemon 共用同一个 bot token 时**只能二选一**。

`@wemind/wechat-mcp` 与 `@wemind/cli` 发布/构建时都用 [tsdown](https://tsdown.dev/)（rolldown + oxc）把 `core` **内联**进单一产物，**各包自包含**；`core` 本身 `private: true`，永不单独发布。开发时 `core` 是 **JIT 源码包**（入口直接指向 `src/index.ts`，没有构建步骤与 `dist/`），`npm test` / `npm run typecheck` 不需要先构建它。两个包都带 `dist/*.js.map`：Node 默认不应用 sourcemap，所以 WeMind 在打印错误时**自己读同目录的 map** 改写堆栈（`core/stack-map.ts` 的 `describeError()`），`daemon.log` 与 CLI/MCP 的报错直接显示 `src/xxx.ts:12` 这样的源码位置。map 与产物同一次构建、同一目录，版本天然配对；用户零配置，所有启动方式（watchdog / pm2 / 开机自启 / 前台直跑）通用。想让 Node 连我们没打印的栈也映射，可另加 `NODE_OPTIONS=--enable-source-maps`（可选）。发布流程见 [`.github/workflows/wemind-publish.yml`](.github/workflows/wemind-publish.yml) 与 [`docs/发布与变更记录/如何发布新版本.md`](docs/发布与变更记录/如何发布新版本.md)。

## 安装（两种形态，二选一）

| 形态          | 安装                          | 命令         | 适用                                                        |
| ------------- | ----------------------------- | ------------ | ----------------------------------------------------------- |
| ① MCP Server  | `npm i -g @wemind/wechat-mcp` | `wemind-mcp` | 已有 AI 客户端（Claude Desktop / Cursor / OpenCode / Kiro） |
| ② 常驻 daemon | `npm i -g @wemind/cli`        | `wemind`     | 想要一个自己跑、7×24 自动收发 + 远程任务的助手              |

```bash
# ② 常驻助手的典型三步（包名 @wemind/cli，命令是 wemind）
npm i -g @wemind/cli
wemind login --label 工作号 --start   # 扫码登录 + 启动常驻
wemind list                          # 查看账号与运行状态
```

> ⚠️ **包名 ≠ 命令名**：装的是 `@wemind/cli`，敲的是 `wemind`，`npm i -g` 后不受影响。不安装、临时跑一次时用 `npx -y @wemind/cli list`——`npx` 按包名解析，`npx wemind` 不可用；不带版本号时 npx 会解析 `latest`，要固定版本可写 `@wemind/cli@<版本号>` 或改用全局安装。
>
> 两个包都发布在 npm：<https://www.npmjs.com/package/@wemind/cli> ｜ <https://www.npmjs.com/package/@wemind/wechat-mcp>

## 快速开始

> **接入形态**：`@wemind/wechat-mcp` 已发布到 npm。在 MCP 客户端配置里，默认让客户端通过 `npx -y @wemind/wechat-mcp` 按需拉起它（MCP 生态惯例，下面三份配置即此写法）：不用预先安装，npx 在客户端自己的环境里解析包，GUI 客户端不必能找到 npm 全局 bin。
>
> 若想**先安装**到全局（固定版本、离线运行或在终端里直接敲），用 `npm i -g @wemind/wechat-mcp` 得到 `wemind-mcp` 命令（Windows 为 `wemind-mcp.cmd`），再把配置里的 `command` 换成 `wemind-mcp`；注意 GUI 客户端启动时的 PATH 常不含 npm 全局 bin 目录，找不到时写该 bin 的绝对路径。
>
> 两种写法的登录态与消息游标都持久化在 `~/.wemind`，与 MCP server 怎么启动无关。不带版本号时 npx 会解析 `latest`；要固定版本可在包名后写 `@<版本号>`，或改用全局安装。以下配置适用于 Claude Desktop、OpenCode、Cursor 等 MCP 客户端；本地开发时也可以构建后直接运行 `packages/wechat-mcp/dist/index.js`。

### Claude Desktop

在 `claude_desktop_config.json` 中添加：

```json
{
  "mcpServers": {
    "wechat": {
      "command": "npx",
      "args": ["-y", "@wemind/wechat-mcp"]
    }
  }
}
```

### OpenCode

在 `opencode.json` 中添加（V2 格式：MCP server 定义在 `mcp.servers` 下）：

```json
{
  "mcp": {
    "servers": {
      "wechat": {
        "type": "local",
        "command": ["npx", "-y", "@wemind/wechat-mcp"]
      }
    }
  }
}
```

### Cursor / 其他 MCP 客户端

Cursor 等客户端用与 Claude Desktop 相同的 `mcpServers` 结构（Cursor 的配置文件为 `~/.cursor/mcp.json`）：

```json
{
  "mcpServers": {
    "wechat": { "command": "npx", "args": ["-y", "@wemind/wechat-mcp"] }
  }
}
```

> **已全局安装时**：把上面三份配置里的 `command` / `args` 换成 `"command": "wemind-mcp"`（OpenCode 用 `["wemind-mcp"]`）。Claude Desktop 等 GUI 客户端启动时的 PATH 常不含 npm 全局 bin 目录；若报找不到命令，用 `npm root -g` 查出全局安装根，把 `command` 写成该 bin 的**绝对路径**（Windows 上是 `wemind-mcp.cmd`），或直接用上面的 npx 写法。

## 使用方法

### 1. 扫码登录

AI Agent 调用 `login_qrcode` 生成二维码，你可以通过以下方式扫码：

- 在终端运行 `cat ~/.wemind/default/login-code.txt` 查看二维码
- 打开图片文件 `~/.wemind/default/login-code.png`
- 将链接复制到微信中打开

> **提示**：如果手机扫码后页面一直加载，请切换到**移动数据网络**（关闭 WiFi）。

> **MCP 登录也会登记账号（2026-11-02）**：登录成功后，如果数据目录就是 CLI 的标准账号目录（默认 `~/.wemind/default`，且没设 `WECHAT_DATA_DIR`），MCP 会把它写进 `~/.wemind/accounts.json`——之后 `wemind list` / `wemind start` 能看到这个账号。自定义 `WECHAT_DATA_DIR` 时不登记（CLI 注册表指向 `~/.wemind/<key>`，硬登记会让它去错目录找凭证）。需要验证码 / IDC 重定向时，MCP 与 CLI 都会直接说明「暂不支持该步骤」并让你稍后重试（两者共用同一套登录能力，都不会静默等到超时）。

### 2. 确认登录

Agent 调用 `check_qrcode_status` 确认登录状态。

### 3. 开始聊天

登录成功后，Agent 会自动执行以下流程：

1. 调用 `get_messages` 轮询新消息
2. 收到消息后调用 `send_typing` 显示"正在输入..."
3. 处理完成后调用 `send_text_message` 回复
4. 回复完毕后调用 `send_typing` 取消打字状态

## 工具列表

| 工具                  | 说明                                                      | 代码 description（简要转述，非逐字原文）                                                                                                                                                                                                |
| --------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `login_qrcode`        | 取登录二维码（返回 URL，并在数据目录生成 PNG 与终端文本） | Get a WeChat login QR code. Scan it with WeChat to connect the bot. … You MUST show all three returned forms (image URL / PNG file / terminal text file) to the user.                                                                   |
| `check_qrcode_status` | 查扫码状态（轮询到 `confirmed` 即登录成功）               | Check whether the QR code from `login_qrcode` has been scanned and confirmed. … If it returns `need_verifycode` or an IDC-redirect status, tell the user to run the `wemind login` CLI command (or `npx -y @wemind/cli login`) instead. |
| `logout`              | 登出并清除已保存的凭证                                    | Log out the current WeChat bot session. … Clears saved credentials, runtime state and any pending QR login. Only call this when the user asks to log out or wants to switch accounts.                                                   |
| `get_messages`        | 长轮询收消息（`wait=true` 阻塞直到收到）                  | Poll for new WeChat messages. Always call with `wait=true` to block until a message arrives.（后接 4 步 typing 工作流）                                                                                                                 |
| `send_text_message`   | 发文本消息                                                | Send a text message to a WeChat user. … iLink bots cannot initiate conversations: if you have never received a message from that user, this call fails.                                                                                 |
| `send_typing`         | 打字状态（`typing` 显示 / `cancel` 取消）                 | Show or cancel the "typing..." indicator for a WeChat user. … Re-send status `typing` every 15-20 seconds while still working, because the indicator expires on its own.                                                                |

> 上表为 `packages/wechat-mcp/src/index.ts` 的 `registerTool` description 的**简写转述**（`…` 表示省略），不是逐字原文；完整、准确的原文以源码为准。
> 6 个工具的 description **一律写英文**——MCP 生态惯例，且模型对 `MUST` / `wait=true` 这类强制约束的英文原文遵循度更高。用户能看到的提示文案在 `tools/*.ts` 的 `message` 字段，均为中文。
> `get_messages` 的完整描述是一段 4 步 `send_typing` 编排指引（收到消息即 `typing`、处理中每 15–20s 续发、回复后 `cancel`），与上文「开始聊天」的流程一致。
> 两个工具还有影响行为的入参：`send_text_message` 的可选 `state`（`generating` = 进度消息、`finish` = 最终答复，默认 `finish`；每次调用都是一条独立微信消息）；`get_messages` 对图片 / 视频 / 文件**只返回占位符**（不含可下载内容），语音消息带微信自带的转写文本——需要真实媒体请用 daemon 形态。

## 数据存储

运行时状态保存在 **`~/.wemind/<account>/`** 下（默认账号 `default`，即 `~/.wemind/default/`）。该目录**独立于代码仓库**——改名/重装/重新 clone 代码都不影响登录态。

与账号目录平级的 `~/.wemind/.agents/` 存**本机 agent 定义**（`<name>.json`；同名整条覆盖内置，不存在则只用内置；目录默认不创建）。它属于这台机器而不是某个账号，格式见 [`docs/接入方案/接入其它-ACP-Agent.md`](docs/接入方案/接入其它-ACP-Agent.md) §4.1。

| 文件/目录                                             | 说明                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `account.json`                                        | Bot Token、botId、userId、baseUrl（POSIX 下权限 600；**Windows 下为明文**，见「安全说明」）                                                                                                                                                                                                                                                                               |
| `brain.json`                                          | **持久大脑配置**（`agent` 与各 agent 的 `presets` 启动覆盖）；热切换**成功才写**、失败不动，所以它始终等于「下次会用的那个大脑」                                                                                                                                                                                                                                          |
| `allowFrom.json`                                      | **登录者白名单**（兜底鉴权，默认拒绝；正常只含登录者一个 userId，**别清空**——清空后除登录者外的发件人全部被拒）                                                                                                                                                                                                                                                           |
| `state.json`                                          | 长轮询游标（记录读到哪条了；`updatesBuf`）、各会话 `context_token`、`lastMessageId`（去重；POSIX 下权限 600）                                                                                                                                                                                                                                                             |
| `qr_login.json` / `login-code.png` / `login-code.txt` | 扫码登录临时态与二维码（登录后即失效；`qr_login.json` POSIX 下权限 600）                                                                                                                                                                                                                                                                                                  |
| `brain-sessions.json`                                 | `<agent>:<userId> → ACP sessionId` 映射（按大脑分开存，切换 agent 互不覆盖）；daemon 重启后据此尝试 `session/load` 或 `session/resume` 恢复多轮上下文（agent 不支持则新建）；「当前是哪个会话」的唯一权威，会话指针一律**先落盘成功再写内存**                                                                                                                             |
| `worker-sessions.json`                                | worker（远程任务）`ACP sessionId` 映射（键 `<agent>:task-<编号>@<userId>`），任务中断后据此 `load`/`resume` 续跑                                                                                                                                                                                                                                                          |
| `brain-mcps.json`                                     | **仅 `managed`**：brain 当前激活的 MCP 集（按 agent 分键，默认空）；`direct` 不读，MCP 完全由 Agent 真实配置决定                                                                                                                                                                                                                                                          |
| `runtime.json`                                        | 结构 `{version:1, homeMode, pendingReload?}`：账号级 `homeMode` 默认 `direct`、可显式设 `managed`；`pendingReload:{reason,at}` 记「配置/MCP 变更触发的重启排到回合结束」，daemon 重启读到就按当前配置重建并清掉。缺失/损坏/无法识别的取值回落 `direct`，`WEMIND_HOME_MODE` 只做一次性覆盖；按需创建，新账号不预建                                                         |
| `agent-overrides/<agent>.json`                        | 微信侧 overlay：只支持 `mcp.disable` / `mcp.extra`（不写 Agent 真实配置）；目录随账号创建，文件在首次写入时生成。默认改 Agent 真实配置，只有明确说“微信侧/仅微信”时才用它                                                                                                                                                                                                 |
| `workspace.json` / `workspace/{brain,worker}/`        | brain / worker 默认工作区配置与默认目录（`workspace.mode` 只有 `default` / `external`，与 `homeMode=managed` 无关；取值非法时按默认工作区处理并提示）；文件损坏时 `config show` / `workspace show` 会显示 `problem`、`workspace set` 拒绝写入并提示修复或 `workspace reset` 重建；`workspace/{brain,worker}/` 随账号创建，`workspace.json` 按需创建；改默认值只影响新会话 |
| `session-cwd.json`                                    | `<agent>:<sessionId> → cwd`；恢复旧会话时优先使用（UNC / 不存在 / 非目录会记 WARN 并回落默认工作区），避免把旧会话搬到新工作区；`writeMap()` 写盘失败只 WARN 不抛（内存指针仍生效、磁盘索引可能滞后）；按需创建                                                                                                                                                           |
| `env.json`                                            | 可选的非敏感环境快照（PATH/代理/locale）；API key/token 不落盘；按需创建                                                                                                                                                                                                                                                                                                  |
| `wechat-settings.json`                                | 账号级微信行为设置；目前只有 `replyStyle`（`null` 默认 / `concise` 精简），每轮现读、下一条消息生效                                                                                                                                                                                                                                                                       |
| `media/inbound/`                                      | `direct` 的入站文件/视频/无转写语音；`managed` 放当前角色副本下的 `media/inbound`（brain 为 `brain-home/media/inbound`，worker 为 `worker-home/media/inbound`）                                                                                                                                                                                                           |
| `brain-home/`                                         | **仅 `managed` 模式**的 brain 配置副本；`direct` 模式不使用（迁移时重命名为 `.bak-<时间>`）                                                                                                                                                                                                                                                                               |
| `worker-home/`                                        | **仅 `managed` 模式**的 worker 配置副本；`direct` 模式不使用                                                                                                                                                                                                                                                                                                              |
| `agent-sessions/`                                     | **仅 `managed`**：DSH 的派生会话配置（`deepseek/{brain,worker}/` 与 `session-root-*.patch.yml`，由 `isolateSessions` + `--patch` 指过来，避免把别的 agent 写的 `sessions/` 当成自己的库）；`direct` 不生成，DSH 使用真实会话库                                                                                                                                            |
| `daemon.log`                                          | daemon 日志（stdout/stderr 合并；运行中按 `WEMIND_LOG_MAX_MB`（默认 10MB）轮转、保留 `WEMIND_LOG_KEEP`（默认 3）份）                                                                                                                                                                                                                                                      |
| `wrapper.pid`                                         | 后台守护进程的 pid（builtin `_watchdog` 写；`wemind stop` 据此连它一起停，否则 daemon 会被 5s 后重拉）                                                                                                                                                                                                                                                                    |
| `task-state.json`                                     | 本地 `task-status` 读的运行态快照（状态/轮次/最近输出）                                                                                                                                                                                                                                                                                                                   |
| `task-inbox/` `task-out/`                             | 本地任务命令桥（CLI 写 `dispatch`/`reply`/`stop`，daemon 写答复）                                                                                                                                                                                                                                                                                                         |
| `workers.pid.json`                                    | worker 进程池的**身份记录**（每条的 pid / agent / 真实 bin+args / busy\|idle / 任务编号；**单条时文件里是单个对象，多条是数组**）；`wemind stop` 一次杀光全部，旧账号的裸整数 `worker.pid` 仍兼容读取                                                                                                                                                                     |
| `session-registry.json`                               | 会话**登记表**（名字/标题/轮次/最近使用；最多 50 条/人·大脑）——只供列表展示，「当前是哪个」的唯一权威仍是 `brain-sessions.json`                                                                                                                                                                                                                                           |
| `tasks.json`                                          | 任务表（编号/agent/状态/轮次/cwd/最近输出），用于**重启后续跑**：未完成的标「待继续」，回「继续」才续跑；损坏则降级为空表（只影响列表，不影响运行）                                                                                                                                                                                                                       |
| `handoff.json`                                        | 交接摘要（`交接` 生成；TTL 24h，切到别的大脑后第一条消息带上一次即消费）                                                                                                                                                                                                                                                                                                  |
| `control-inbox/` `control-out/`                       | CLI ↔ daemon **控制桥**（CLI 写请求、daemon 写应答）；`control-out/.bridge` 记着 daemon 自己的 pid——对不上说明它在跑旧版本                                                                                                                                                                                                                                                |
| `brain.pid` / `daemon.pid`                            | 进程身份的 JSON 记录（含起进程时**真实用的** bin/args）/ 裸整数 pid（供 `wemind list/stop` 精确识别与清理）                                                                                                                                                                                                                                                               |
| `brain-runtime.json`                                  | daemon 实际生效的大脑（agent/source/bin/args；启动/热切换写入，stop 清掉）——`wemind list` 在运行时据此显示真实 agent                                                                                                                                                                                                                                                      |
| `pm2.app.json`                                        | **仅 `--runner pm2`**：pm2 的 app 声明（5s 重拉 / 最多 50 次 / 退出码 78（大脑配置错误）与 75（同账号已有实例）停手 / 日志合并到 `daemon.log`）                                                                                                                                                                                                                           |

**新账号骨架**：daemon 启动时只自动创建 `agent-overrides/`、`media/inbound/`、`workspace/{brain,worker}/` 与空的 `wechat-settings.json`。`runtime.json`、`workspace.json`、`session-cwd.json`、`env.json`、`brain-mcps.json`、`brain-home/`、`worker-home/`、`agent-sessions/` 都是按需生成；per-agent 的 `agent-overrides/<agent>.json` 也只在首次写入微信侧配置时生成。

**多账号**：每个微信账号一份独立子目录。用 `WECHAT_ACCOUNT=<key>` 切换（→ `~/.wemind/<key>/`），或用 `WECHAT_DATA_DIR=<完整路径>` 指定任意目录（**仅 `wemind daemon` 直跑生效**；`wemind start` 按 key 寻址、会忽略它）。不同账号 = 不同目录 = 完全隔离，可各自登录、各跑一个 daemon。**`<key>` 不能随手起名**：它由 `wemind login` 从 botId 派生并登记进 `~/.wemind/accounts.json`（`wemind list` 可查）；写一个没登记过的名字，daemon 会去一个不存在的目录找凭证。日常用 `wemind start <key|label>` 选账号即可，不必手设这个变量。

> **重置**：删 `account.json`+`state.json` = 退出登录重新扫码；清空对话记忆要删 `brain-sessions.json` + 该 Agent **真实会话库**（`direct` 下与终端共用；`managed` 模式才在 `brain-home` / `worker-home` 或 `agent-sessions/` 下）。WeMind 只能清自己的指针与登记，不能安全地替 Agent 清历史；更推荐在微信发 `新会话`。

> 📄 **速查**：改数据目录 / 迁移数据 / 环境变量用法（`WEMIND_HOME`、`WECHAT_DATA_DIR` 等，含初次运行指定路径与运行后迁移） → [docs/使用指南/速查-数据目录与环境变量.md](docs/使用指南/速查-数据目录与环境变量.md)。

## 本地开发

```bash
git clone https://github.com/imwangpan/WeMind.git
cd WeMind
npm install
npm run build      # 三包类型检查 + 打两个发布包；core 是 JIT 源码包，无需预构建
npm start          # 运行 node packages/wechat-mcp/dist/index.js
npm test           # 运行单元测试
npm run dev -w @wemind/wechat-mcp   # tsx 热重载开发 @wemind/wechat-mcp（可选）
```

本轮修复同时补齐了配置写入边界、三态重启与 `pendingReload`、会话指针落盘、原子写 0600、媒体清理节流、ACP 反向请求/模型回包与文档守卫等回归测试；`npm test` / `npm run verify` 是提交前统一自检：`verify` 分三组（包装/版本/打包 → lint/格式/测试 → 六个文档守卫），CI 与发布工作流调的是同一组脚本。

## 安全说明

- **凭证存储**：`account.json`（Bot Token）、`state.json`（`context_token`）、`qr_login.json`（扫码态）都是凭证类文件，POSIX 系统会统一设为权限 `600`；原子写（先写临时文件再改名）的临时文件也固定 `mode: 0o600`；**Windows 上 `chmod` 无效，文件以明文存放且不受权限限制**——保存凭证时会有一次性告警。请用文件夹权限或磁盘加密保护 `~/.wemind/default/` 目录。
- **登录者白名单（两种形态都有）**：内置大脑默认**免审批**（每个 agent 用自己的开关，见[「切换大脑 Agent」](#切换大脑-agent通用化)）——**消息一旦被接受**，就能让 AI 在本机执行任意工具。**微信平台的限制决定了：只有扫码登录这个 bot 的那个微信号（「登录者」）能给它发消息**，所以谁在驱动它是一目了然的。代码里另有一道**兜底校验**（每账号一份 `allowFrom.json`，**默认拒绝**、登录时自动写入登录者）：万一发送范围将来变化、或 daemon 被接到别的入口，清单外的发件人一律忽略（`daemon.log` 记 `ignore unauthorized sender`；MCP 形态的 `get_messages` 同样只返回登录者或白名单里的消息）。**不要清空它**；管理命令 `allowlist`/`allow`/`revoke` 是兜底用的，正常无需碰。多账号各有各的白名单与登录者，互不影响。
- **隐私**：消息经由腾讯 iLink 渠道与本地 Agent 流转，涉及对话内容外发，请自行评估。

## 关于 iLink 渠道与限制

- 后端为腾讯官方 **iLink / 微信 ClawBot** 接口（`ilinkai.weixin.qq.com`），面向**个人微信账号**，区别于企业微信。按官方用途使用，不存在逆向 bot 那类封号风险。
- **不能主动发起对话**：只能在收到用户消息后、于该会话上下文内回复（发送依赖收消息得到的 `context_token`）。
- **服务稳定性**：这是腾讯新开放的插件功能，官方条款保留随时停服的权利，请勿用于关键业务。
- 需要较新的微信客户端并启用 ClawBot 插件。

## daemon：脱离 IDE/终端常驻自动收发

### 命令一览（自动生成）

> 本表由 `node scripts/gen-docs-tables.mjs` 从 `cli/manage.ts` 与 `ipc/chat-command-specs.ts` 生成，保证命令清单与代码一致。

**看日志**：`wemind log [key|label]` 打印该账号 `daemon.log` 的最后 50 行（**全量运行日志**，正常轨迹与错误混在一起，不是只记错误）；`--lines N` 调条数，`--errors` **精确认 `[ERROR]` / `[WARN]` 级别标记**（升级前的旧日志仍按关键词兼容），并**带上前后各 2 行上下文**保留因果，`--file 1` 看轮转出去的旧日志。日志由 `core/logging.ts` 的 `createLogger(scope)` 统一输出，格式 `[wemind/<scope>][INFO\|WARN\|ERROR\|DEBUG] …`，全部写 stderr；CLI 用户输出走 stdout 的 `print()`，无前缀无级别。它是一次性快照，**没有 `--follow`**：日志靠改名轮转，跟随句柄会指向旧文件，需要实时看请用系统工具（`tail -f <路径>` / `Get-Content -Wait`）或 pm2 路线的 `pm2 logs wemind-<key>`。

<!-- BEGIN:auto cli-commands -->

**CLI 子命令**（`wemind <命令>`）

| 命令              |
| :---------------- |
| `adopt`           |
| `agent`           |
| `allow`           |
| `allowlist`       |
| `autostart`       |
| `brain`           |
| `config`          |
| `control-mcp`     |
| `delete`          |
| `env`             |
| `finalize`        |
| `help`            |
| `label`           |
| `list`            |
| `log`             |
| `login`           |
| `logout`          |
| `mcp`             |
| `revoke`          |
| `session`         |
| `set-default`     |
| `start`           |
| `stop`            |
| `task`            |
| `task-list`       |
| `task-reply`      |
| `task-resume-all` |
| `task-status`     |
| `task-stop`       |
| `version`         |
| `workspace`       |

**微信指令**

| 指令                          | 说明                                                                            |
| :---------------------------- | :------------------------------------------------------------------------------ |
| mcp                           | 列出可选/已激活的 MCP                                                           |
| 加载 <名字>                   | 加载一个 MCP（managed：下条消息生效；direct：原样转给 Agent 处理）              |
| 卸载 <名字>                   | 卸载一个 MCP（managed：下条消息生效；direct：原样转给 Agent 处理）              |
| 新会话 [名字]                 | 清空上下文重开（可命名）                                                        |
| 会话列表 [页]                 | 列出本人会话（← 当前 标当前）                                                   |
| 恢复会话 <序号\|名字\|id前缀> | 切回旧会话（失败明确报错，不静默新建）                                          |
| 删除会话 <序号\|名字\|id前缀> | 只删登记（agent 侧的历史记录不动）                                              |
| AI / AI 列表                  | 看可选 agent 与当前配置                                                         |
| 切换大脑 [agent 名\|auto]     | 换对话大脑，不用重启（失败自动退回原来那个）                                    |
| 切换任务大脑 [agent 名\|auto] | 设默认任务大脑（本次运行内一直生效，不写 brain.json）                           |
| 交接                          | 生成当前会话摘要，切换后给新大脑接手                                            |
| 允许敏感文件 [分钟]           | 临时放行凭证/状态文件的外发（默认 2 分钟，最多 30；只在本进程有效）             |
| 工作区                        | 查看 brain 默认工作区                                                           |
| 设置工作区 <绝对路径>         | 设置 brain 默认工作区（新会话生效）                                             |
| 重置工作区                    | 恢复 brain 默认工作区                                                           |
| 微信配置 查看 <agent>         | 查看微信独享 overlay，不改真实配置                                              |
| 帮助                          | 这张表                                                                          |
| 回到大脑                      | 退出收件人模式：之后的文字和附件重新交给大脑                                    |
| 任务 [<agent 名>：]正文       | 派发新任务（一律新建，不追加到已有任务）；带 agent 名就由它执行（只影响这一条） |
| #<编号> 正文                  | 给指定编号的任务回话（回任务都用它；无前缀消息走大脑）                          |
| #<编号>、发给任务 <编号>      | 把某条任务设为收件人：之后的文字、图片、文件都交给它                            |
| 任务列表                      | 列出所有任务：编号、状态、最近输出、agent、轮次、时长                           |
| 全部继续                      | 把「待继续」的任务全部恢复运行（并行）                                          |
| 结束任务 [编号]、全部结束     | 结束任务（进程留着复用）                                                        |

<!-- END:auto cli-commands -->

> 📦 **作为 `wemind` CLI 使用**：本 daemon 已发布为 **`@wemind/cli`**，装完得到 **`wemind`** 命令（`wemind login` / `start` / `list` / `task`；常驻默认用自带后台守护进程，也可 `--runner pm2`）。`npm i -g @wemind/cli` 后即可全局使用；包名与命令名不同，不安装、临时跑一次时写 `npx -y @wemind/cli`（`npx` 按包名解析，`npx wemind` 不可用）。发布与版本约定见 [`docs/发布与变更记录/如何发布新版本.md`](docs/发布与变更记录/如何发布新版本.md)；也可以按下文从源码运行。面向最终用户的一步步指引见 **[新手教程](docs/使用指南/新手教程.md)**。

`packages/wechat-daemon/` 提供一个独立 daemon：自己长轮询 iLink 收消息 →
调 **常驻 ACP agent**（JSON-RPC over stdio；未配置时 `auto` 探测 opencode/cline/qoder/gemini/deepseek/kiro）当大脑生成回复 → 自动回发。
进程常驻、原生多轮记忆，回复从 `agent_message_chunk` 流式拼接（天然无 ANSI/工具旁白）；
带**存活检测**（进程不在自动重启）。运行时只依赖第三方 `silk-wasm`（语音转码时才加载）；二维码渲染（`uqr`，tree-shake 后约 20KB）与内核 `@wemind/wechat-ilink-core` 都已内联进产物，不碰 MCP 那层，是一个完全独立、可单独运行的包。

```bash
# 方式一：装好的 CLI（推荐最终用户）
npm i -g @wemind/cli    # 装完命令是 wemind
wemind login --label 工作号 --start    # 扫码登录 + 启动常驻
wemind list                          # 账号与运行状态
wemind brain check                   # 验证大脑能实现 ACP（真起一次握手）

# 方式二：从源码跑（开发者）
npm run build       # 三包类型检查 + 打两个发布包（core 是 JIT 源码包，内联进产物）
npm run daemon      # 前台运行；需先完成扫码登录（见上文）
```

> ⚠️ **安全（务必读）**：**内置的 10 个 agent 预设默认都免审批**（kiro v2 `--trust-all-tools`，v3 在 `managed` 用 `settings/permissions.yaml` 的 allow-all（引擎自动识别；真实设置已有则原样保留）；gemini `--approval-mode yolo`、qoder `--yolo`、opencode 在 `managed` 写 `permission: allow`、DSH `DSH_PERMISSION_MODE=danger-full-access`、cline `--auto-approve true`、copilot `--allow-all-tools`、claude-code `session/set_mode bypassPermissions`、codex `agent-full-access`、pi 默认就不逐次审批），意味着**消息一旦被 daemon 接受，就能让 AI 在运行 daemon 的电脑上执行任意工具（含 shell / 写文件）**。这是「微信里发一句话就能远程干活」的前提，代价是该 AI 在本机近乎全权。
> **微信平台只把发给这个 bot 的消息发送给登录者本人**（= 扫码登录它的那个微信号，也就是你），所以实际上只有你能驱动它。代码里另有一道**登录者白名单**（`allowFrom`，**默认拒绝**、登录时自动写入登录者）作为**兜底**：万一发送范围变化、或 daemon 被接到别的入口，清单外的发件人一律忽略（`daemon.log` 记 `ignore unauthorized sender`）。**不要关掉它。**
>
> **配对授权**：登录者白名单存于每账号的 `~/.wemind/<account>/allowFrom.json`（`finalize`/`adopt` 时自动写入扫码者；daemon 启动也会把登录者种入，老账号自动迁移），通常**无需任何手动配置**。管理命令（兜底用）：`allowlist <key|label>` 查看、`allow <key|label> <userId>` 加入、`revoke <key|label> <userId>` 移除（增删即时生效，无需重启 daemon）。鉴权 = 登录者（`WECHAT_OWNER_ID` 可覆盖）或 在白名单中。

环境变量（**常用项**；完整清单见 [docs/repowiki/09-配置项与环境变量.md](docs/repowiki/09-配置项与环境变量.md)）：

| 变量                                                    | 说明                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WEMIND_RUNNER`                                         | `wemind start` 的常驻外壳：`builtin`（默认，自带后台守护进程）/ `pm2`；与 `--runner` 等价                                                                                                                                                                                         |
| `WECHAT_OWNER_ID`                                       | 登录者覆盖（默认 = 扫码登录该 bot 的微信号 user id；常规用配对授权 allowFrom，见上）                                                                                                                                                                                              |
| `WECHAT_ACCOUNT`                                        | 账号 key，决定状态子目录 `~/.wemind/<key>/`（默认 `default`）。**必须是 `wemind login` 登记过的 key**（见上文「多账号」），日常用 `wemind start <key\|label>` 即可                                                                                                                |
| `WECHAT_DATA_DIR`                                       | 直接指定完整状态目录路径，覆盖 `~/.wemind/<account>` 规则。**只对 `wemind daemon` 直跑有效**：`wemind start` / `login --start` / pm2 / 自启一律忽略它（并按账号 key 寻址），检测到时会向 stderr 打迁移指引                                                                        |
| `WEMIND_HOME`                                           | 数据根目录（默认 `~/.wemind`）                                                                                                                                                                                                                                                    |
| `WEMIND_AGENTS_DIR`                                     | 本机 agent 定义目录（默认 `<WEMIND_HOME>/.agents`；可单独覆盖；同名整条覆盖内置，坏定义按文件名遮住内置；默认不创建）                                                                                                                                                             |
| `WEMIND_HOME_MODE`                                      | 一次性覆盖账号 `homeMode`：`direct`（默认）/ `managed`。持久值在 `<账号>/runtime.json`，不要写进 profile；缺失/损坏/无法识别的取值回落 `direct`。daemon 启动时快照为 `homeModeAtBoot`，运行期只读快照；迁移旧 `brain-home` / `worker-home` 只看磁盘持久值，不被这次一次性覆盖带偏 |
| `WECHAT_BRAIN_HOME`                                     | **仅 `managed` 模式**的 brain 副本目录（默认 `<数据目录>/brain-home`）；`direct` 直接用真实 home                                                                                                                                                                                  |
| `WECHAT_BRAIN_IDLE_MS` / `WECHAT_BRAIN_CAP_MS`          | 大脑单回合空闲/硬超时（默认 120000 / 900000；重任务实测需 ~6.5min）                                                                                                                                                                                                               |
| `WECHAT_BRAIN_FIRST_FRAME_MS`                           | 首帧超时：prompt 发出后多久仍无任何帧判「开局即卡死」并快速重试（默认 25000）                                                                                                                                                                                                     |
| `WECHAT_BRAIN_HEARTBEAT_MS`                             | 静默期心跳间隔：多久没有帧就发一条「还在处理」进度（默认 15000，DSH 预设 60000）                                                                                                                                                                                                  |
| `WECHAT_CONSEC_SEND_LIMIT`                              | bot 在用户回复前可连续发送的消息数上限（默认 10）。达「上限-2」后发提示并等待「继续」，留最后一条给答案                                                                                                                                                                           |
| `WECHAT_MIN_SEND_GAP_MS`                                | 两条发送之间的最小间隔，规避发送限流（默认 1500）                                                                                                                                                                                                                                 |
| `WECHAT_REPLY_FILE_THRESHOLD`                           | 回复正文超过此字符数则转 .md 文件发送（默认 1500）                                                                                                                                                                                                                                |
| `WECHAT_INBOUND_MEDIA_MAX_MB`                           | 入站文件/视频/语音单文件下载上限（默认 100；图片另有 20MB 上限）                                                                                                                                                                                                                  |
| `WECHAT_OUTBOUND_FILE_MAX_MB`                           | 出站文件/视频单文件上限（默认 25）                                                                                                                                                                                                                                                |
| `WECHAT_MEDIA_TTL_DAYS` / `WECHAT_MEDIA_MAX_MB`         | 入站媒体（`direct` 为 `<账号>/media/inbound`，`managed` 为 `<managed>/media/inbound`）保留天数 / 总量上限（默认 30 天 / 1GB；启动时 + 写入媒体时清理）                                                                                                                            |
| `WECHAT_TOOL_PROGRESS_ITEMS`                            | 是否发结构化工具进度 item（默认关：微信客户端目前不渲染 11/12，只发文本「步骤 N」；`1` = 启用，协议已对齐官方）                                                                                                                                                                   |
| `WEMIND_ILINK_BASE`                                     | iLink API / 登录基础 URL（默认 `https://ilinkai.weixin.qq.com`）                                                                                                                                                                                                                  |
| `WECHAT_CDN_BASE_URL`                                   | 媒体 CDN 基础 URL（默认 `https://novac2c.cdn.weixin.qq.com/c2c`）                                                                                                                                                                                                                 |
| `ILINK_CLIENT_VERSION`                                  | 对外声明的 iLink 客户端版本（默认 `2.4.3`，随官方升级可改，免动代码）                                                                                                                                                                                                             |
| `ILINK_APP_ID`                                          | iLink App Id（默认 `bot`）                                                                                                                                                                                                                                                        |
| `WEMIND_WORKER_CWD`                                     | worker（远程任务）工作目录一次性覆盖；未设时使用 `<账号>/workspace/worker`。`task --cwd` 仍优先                                                                                                                                                                                   |
| `WEMIND_WORKER_HOME`                                    | **仅 `managed` 模式**的 worker 副本配置目录（默认 `<数据目录>/worker-home`）                                                                                                                                                                                                      |
| `WEMIND_WORKER_MCP_EXCLUDE`                             | worker 不继承的 MCP（逗号分隔；`wechat` 始终强制排除，防它把消息发回自己）                                                                                                                                                                                                        |
| `WEMIND_WORKER_IDLE_MS` / `_CAP_MS` / `_FIRST_FRAME_MS` | worker 单轮空闲 / 硬上限（到点就放弃）/ 首帧超时（默认 180000 / 1800000 / 30000，比对话大脑宽松）                                                                                                                                                                                 |
| `WEMIND_WORKER_BRAIN`                                   | 默认任务大脑（agent 名；未设则回落 `WEMIND_BRAIN`。两者都是**一次性覆盖**，会压过 brain.json 里的 `worker.agent`）                                                                                                                                                                |
| `WEMIND_MAX_WORKERS` / `WEMIND_IDLE_MAX`                | 同时运行的任务数上限（默认 3）/ 池中保留的空闲进程数（默认 2）                                                                                                                                                                                                                    |
| `WEMIND_MAX_WORKERS_TOTAL`                              | 仅 `scripts/run-all-daemons.ps1` 读取：按账号数均分给每个 daemon 的全局 worker 预算（至少 1）；单独 `wemind start` 不读                                                                                                                                                           |
| `WEMIND_MEDIA_RECIPIENT_TTL_MS`                         | 「收件人模式」无活动自动退出的时长（默认 180000，即 3 分钟；滑动续期，发附件也算活动）                                                                                                                                                                                            |
| `WEMIND_MEDIA_FLUSH_DEBOUNCE_MS`                        | 「收件人模式」提交前等后到的图并批的静默窗口（默认 700；`0` = 关闭；总等待上限 3 秒）                                                                                                                                                                                             |
| `WEMIND_WORKER_REAP_MS`                                 | 空闲 worker 进程回收时间（默认 300000，即 5 分钟；**注意不是** `WEMIND_WORKER_IDLE_MS`——那是单轮 prompt 空闲超时）                                                                                                                                                                |
| `WEMIND_WORKER_PROGRESS`                                | 是否推送 worker 全程文字进度（默认 `0` 安静；`1` 开启。「正在输入中」始终有）                                                                                                                                                                                                     |
| `WEMIND_TASK_SCAN_MS`                                   | daemon 扫描本地命令收件箱 `task-inbox/` 与控制桥 `control-inbox/` 的间隔毫秒（默认 1000）                                                                                                                                                                                         |
| `WEMIND_SWITCH_DRAIN_MS` / `WEMIND_SWITCH_TIMEOUT_MS`   | 换大脑：等在途回合结束的上限（默认 30000）/ 启动新大脑（`initialize` + 会话）硬上限（到点就放弃，默认 120000）                                                                                                                                                                    |
| `WEMIND_CONTROL_TIMEOUT_MS`                             | CLI 等 daemon 回话的上限（默认 30000；`brain switch` 自动放大到「启动新大脑 + 等在途回合结束 + 15s」，`brain.handoff` 按回合硬上限放大，默认 915s）                                                                                                                               |
| `WEMIND_HANDOFF_TTL_MS`                                 | 交接摘要的有效期（默认 86400000，即 24h；过期不带上）                                                                                                                                                                                                                             |
| `WEMIND_SESSION_LOG_MAX` / `WEMIND_SESSION_PAGE_SIZE`   | 会话登记表每个「登录者 · 大脑」保留的条数上限（默认 50）/ 会话列表每页条数（默认 10）                                                                                                                                                                                             |
| `WEMIND_MAX_RESTARTS`                                   | 后台守护进程的**连续崩溃**重拉上限（默认 50；跑满 10 分钟视为稳定、计数清零），超限停止自动重启（pm2 由 `max_restarts` 管）                                                                                                                                                       |
| `WEMIND_LOG_MAX_MB` / `WEMIND_LOG_KEEP`                 | `daemon.log` 单文件上限（默认 10MB）/ 轮转保留份数（默认 3；`0` = 不留历史）。内置 watchdog 运行中轮转；`run-daemon.ps1 -Mode shell` 每次重拉前轮转；pm2 runner 交给 `pm2-logrotate`                                                                                              |
| `WEMIND_LOG_LEVEL`                                      | 设为 `debug` 才输出 DEBUG 级别日志（预留级别，当前没有 debug 调用点）；INFO/WARN/ERROR 始终输出                                                                                                                                                                                   |
| 大脑 agent 选择 / 记忆继承                              | 见下方「切换大脑 Agent」与 [docs/接入方案/接入其它-ACP-Agent.md](docs/接入方案/接入其它-ACP-Agent.md)（`WEMIND_BRAIN*`、`WEMIND_BRAIN_REAL_HOME` 等）                                                                                                                             |

限制：

- **只在电脑开机且 daemon 运行时在线**（不是云端常驻）；
- **不能主动发起对话**（iLink 限制），需你先发消息；
- iLink 会话超时（errcode `-14`）会暂停轮询约 1 小时（期间发来的消息不丢，恢复后照常收到）。要立即恢复：重启 daemon（`wemind stop <账号> && wemind start <账号>`），或 `wemind login` 重新扫码（登录成功后会自动解除正在运行的 daemon 的冷却）。

### 微信指令总览（大脑 / 会话 / 任务）

在微信里**直接发**这些消息即可，daemon 拦截处理、不进大脑（中文与斜杠双轨，`/ai` 是统一入口前缀）：

| 你发的消息                                             | 作用                                                                                                           | 作用范围             |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- | -------------------- |
| `切换大脑 [名]` · `/ai brain [名]` · `/brain [名]`     | **换对话大脑（不用重启）**：不重启 daemon，不打断在途回合；失败自动退回原来那个                                | 整个账号（仅登录者） |
| `切换任务大脑 [名]` · `/ai task [名]` · `/worker [名]` | 设**默认任务大脑**（**本次运行内一直生效**；不写 `brain.json`，重启回到配置值）                                | 整个账号（仅登录者） |
| `AI` / `AI 列表` · `/ai`                               | 列可选 agent + 当前对话大脑 / 默认任务大脑                                                                     | 整个账号（仅登录者） |
| `交接` · `/handoff`                                    | 生成交接摘要（目标/已确认结论/未决问题/关键事实），切到别的大脑后**第一条消息自动带上**，答完即用掉            | 整个账号（仅登录者） |
| `新会话 [名字]` · `/new`                               | 清当前会话并新建（可命名）                                                                                     | 登录者的会话         |
| `会话列表 [页]` · `/sessions`                          | 序号 / 名字或摘要 / 时间 / 轮次 / `←当前`；末尾提示其它大脑另有几条                                            | 登录者的会话         |
| `恢复会话 <序号\|名字\|id前缀>` · `/resume`            | 切回旧会话（**严格恢复**：接不上就如实报错，不改当前会话）                                                     | 登录者的会话         |
| `重命名会话 <序号\|名字> <新名字>` · `/rename`         | 给会话登记表改名；旧名字带空格时写成 `重命名会话 "旧 名字" 新名字`（也认 `“”` / `「」`）                       | 登录者的会话         |
| `删除会话 <序号>` · `/delete`                          | 从 WeMind 列表删除（若是当前会话则同时清当前会话记录，下条消息开新会话）                                       | 登录者的会话         |
| `任务 [<agent 名>：]正文` · `/task`                    | 派发新任务（可指定 agent；不指定用默认任务大脑）                                                               | 登录者的任务         |
| `#<编号> 正文` · `/reply <编号> 正文`                  | 发给指定任务（回任务都用它；不带前缀的消息走大脑）                                                             | 登录者的任务         |
| `任务列表` · `/tasks`                                  | 一条任务一行：#编号 / 状态（带图标）/ 最近输出 / agent / 轮次 / 时长                                           | 登录者的任务         |
| `结束任务 [编号]` · `结束全部任务` · `/stop`           | 结束任务（「等你回复」的那条进程**留着复用**；「正在跑」的那条回合没法优雅取消，只能力杀；多条并存必须带编号） | 登录者的任务         |
| `帮助` · `/help`                                       | 全部指令，按角色裁剪                                                                                           | 全部                 |

上表前四条（`AI` / `切换大脑` / `切换任务大脑` / `交接`）是**账号级**指令——影响整个账号的大脑/进程；在代码里它们是 **owner-only**（非登录者会收到一句短提示、**不会**转发给大脑），这是一道**兜底校验**：微信平台上只有登录者本人能给这个 bot 发消息，所以它平时不会触发。其余指令（会话与任务类）永远只属于**登录者自己**——会话与任务按 `userId` 隔离。

> **跨账号之间没有任何权限**：每个微信账号各有自己的 bot、daemon 与登录者，谁也管不了谁——**不存在「主号」**。多账号与换大脑的范围详见 [多账号管理](#多账号管理) 的「换大脑的范围」。

### 远程任务（worker）：把漫长任务交给微信遥控

> 📖 完整使用方法（微信 + 本地终端两入口、典型流程、FAQ）见 **[docs/使用指南/使用指南-远程任务（worker）.md](docs/使用指南/使用指南-远程任务（worker）.md)**。

除了「对话大脑」，daemon 还能把**漫长任务**交给一个**受控的 ACP worker 进程**跑——你在电脑上派发任务后离开，它在「需要你决策」（如列方案让你选）或「中断」时把情况推到微信，你回一句就能让它续跑（远程 human-in-the-loop）。

worker 与对话大脑是**独立的 ACP 进程，互不干扰**——而且是**每个任务一条连接**（进程池：结束「等你回复」的任务时进程留着复用，空闲超 5 分钟回收；结束「正在跑」的那条只能力杀）：可以同时让 kiro 做任务 1、opencode 做任务 2。worker 跑在任务工作目录；`direct` 下完全由 Agent 真实配置决定，`managed` 下 MCP 集 = 真实 catalog + overlay `mcp.extra` − `wechat` − `WEMIND_WORKER_MCP_EXCLUDE` − `disabled:true` − overlay `mcp.disable`（catalog 读真实 home，只有 managed 才写副本）；记忆/技能/模型沿用该 agent 的真实配置（kiro 即 `~/.kiro`，opencode 即 `~/.config/opencode`）。

**指令集**：

| 你发的消息                                                 | 去向                                                                                                                               |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `任务：xxx` / `>xxx`                                       | 明确发给 worker：**一律新建**一条任务（不追加到已有任务）；已有任务还在跑就并行，回执会说明；要接着某条说用 `#2 正文` 或先设收件人 |
| `任务 <agent 名>：xxx`                                     | 用指定 agent **新开**一条任务（冒号前必须是不带空格的已知 agent 名；**只影响这一条**，不改默认任务大脑）                           |
| `#2 正文`                                                  | 把话发给**第 2 条**任务（多任务并存时用它指定编号），并把它设为**收件人**                                                          |
| `#2` / `发给任务 2`                                        | 只把第 2 条任务设为**收件人**（不发内容）：之后的文字、图片、文件都交给它                                                          |
| `任务列表` / `全部继续`                                    | 看任务（表格里带每条任务的最近输出）／把「待继续」的任务全部恢复运行                                                               |
| `结束任务 [编号]` / `结束全部任务` / `全部结束`            | 结束任务（不给编号 = 唯一那条；`全部结束` 连「待继续」的记录一起清）                                                               |
| `问大脑 xxx` / `大脑：xxx` / `brain: xxx`                  | 一次性问对话大脑（**不退出**收件人模式；与任务并存时也用它）                                                                       |
| `回到大脑` / `/to-brain`                                   | 退出收件人模式，之后的文字和附件重新交给对话大脑（收件人 3 分钟无活动会自动取消）                                                  |
| `> 正文`                                                   | 「明确发给任务」的短前缀（无任务时新开一条；回任务主要用 `#<编号> 正文`）                                                          |
| 其它无前缀消息（含 worker 刚问你后；不含下一行的「继续」） | **一律走对话大脑**——任务不会再悄悄接管你的日常消息                                                                                 |
| 任务「待继续」或「等你回复」后回「继续」（无前缀）         | 拉进程**续跑**可续跑的任务（唯一时直接续跑；多条时回编号清单让你指明）                                                             |

- **回任务要显式寻址**：`#2 正文`（全角 `＃2：正文` 也认）；每条任务结果/中断推送末尾都会带一行 `↩ 回这条任务用「#2 正文」；不带前缀的消息会交给大脑。`，照着写即可。
- **收件人模式（把图片/文件发给任务）**：`#2`、`发给任务 2`、`任务：xxx`、`#2 正文`、`继续` 都会把那条任务设为收件人；设好之后，**不带前缀的文字、图片、文件都交给它**（先后到达的文字与附件合成同一个回合），发 `回到大脑` 退出。附件先暂存，等你发下一句文字或「好了」再一起提交；3 分钟无活动会自动取消并回执，不会静默切回大脑。`问大脑：…` 只逃逸一句、不退出收件人；任务结束或被 `结束任务` 时收件人自动退出。再发 `#7` 换收件人时，已暂存的附件会**先提交给原来的任务**再切换，不会错投。
- 唯一的隐式续跑是裸「继续 / 接着跑 / continue」：存在可续跑的任务（有「等你回复」的，或没有活跃任务时存在「待继续」的）才交给任务侧；可续跑任务多条时它会回编号清单，不替你选。其它消息都归大脑。任务埋头跑时也一样。
- 任务编号**按用户单调递增、不复用**，且**跨重启不归零**。
- worker 每轮输出带 `🤖【任务】` 标记（**多条任务并存时为 `🤖【任务<编号>】`**）；跑一轮期间持续「正在输入中」（typing 不占连续发送上限）。
- **daemon 重启**、**provider 报错**（额度/密钥/计费/模型不可用）或**续跑接不上**时，任务标**「待继续」**并在 `任务列表` 可见；回「继续」（或 `#n 继续`）才拉进程续跑（按该 agent 支持的方式试 `session/load` → `session/resume`）。**普通回合失败**（进程退出/超时等）则仍停在**「等你回复」**——直接回 `#n 继续` 或补充内容，下一轮会重建进程并恢复上下文。接不上会如实说明「这次接不上」，并指出重试是同一结果、要重来就结束这条任务后重新派一条；半截回合的副作用可能已发生，续跑前会提示核对（**不会**自动续跑）。
- 并发上限默认 3（`WEMIND_MAX_WORKERS`），超出时派发被拒并提示。
- 完整用法见 [使用指南-远程任务（worker）](docs/使用指南/使用指南-远程任务（worker）.md)，实现细节见 [repowiki 07-远程任务-Worker](docs/repowiki/07-远程任务-Worker.md)，设计与原理见 [远程任务（Worker）human-in-the-loop 设计与实现](<docs/设计文档/远程任务（Worker）human-in-the-loop 设计与实现.md>)。

**本地终端入口**（与微信并列、管同一任务，**不依赖微信**）：在电脑前用 `wemind` 直接管 worker 任务，适合开任务时贴长描述 / 指定工作目录，或专注电脑工作不想掏手机时。

| 命令（`wemind …`）                                                                                                                                       | 作用                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `task "<描述>" [--cwd <目录>] [--agent <名字>] [<key\|label>]`                                                                                           | 本地派发任务（默认 cwd=终端当前目录，可指定项目目录——微信入口做不到）                  |
| `task-list [<key\|label>]`                                                                                                                               | 任务列表（CLI 里一条任务一段：编号、agent、状态、轮次、时长，再一行「最近输出」）      |
| `task-status [<key\|label>]`                                                                                                                             | 任务概览（任务表有记录时与 `task-list` 同一份；表为空才退回读 `task-state.json` 记录） |
| `task-reply <编号> "<内容>" [<key\|label>]`（编号与正文可分开或并成一个参数：`task-reply 2 "继续"` / `task-reply "#2" "继续"` / `task-reply "#2 继续"`） | 回复/发话给任务（不给编号 = 唯一那条；只给编号不给正文会报错并给出写法）               |
| `task-stop [<编号\|全部\|all>] [<key\|label>]`                                                                                                           | 结束任务（不给编号 = 唯一那条，多条并存回一份编号清单）                                |

机制为**文件桥**：CLI 原子写 `task-inbox/*.json`（先写临时文件再改名；带 `ack` 答复编号），daemon 独立定时器扫描分发到同一套 task-manager，命令的真实结果写回 `task-out/<id>.json`（CLI 短轮询后打印它，所以「已派发」不会说谎：达上限被拒会如实说），状态写 `task-state.json`（另有一份 `tasks.json` 供重启续跑）。CLI 的 `brain switch` / `session *` 则走**控制桥**（daemon 在跑就进程内执行、回话给你）。daemon 没跑时的行为分三种：**读命令**（`session list`、`session current`、`task-list`）照常能读，只是按「下次会用的那个大脑」列、附一行说明；**纯文件操作**（`session rename` / `delete`、不带 `--worker` 的 `brain switch`）可离线直改；**必须由 daemon 执行**的（`session resume`、`brain switch --worker`、`brain handoff`）会失败并提示先 `wemind start`——`resume` 要真的让 agent `load` 那条会话。`session new` 在离线时不会报错，但它只能**丢掉当前会话记录**（下条消息开新的），**名字不会生效**（命名要等会话真建好）。详见 [docs/机制与协议说明/本地双入口-命令派发与查看回复.md](docs/机制与协议说明/本地双入口-命令派发与查看回复.md)。

### 进度提示与连续发送上限

iLink 限制 bot 在用户回复前能**连续发送的消息数**（实测约 10；超出服务端以 `ret=-2` 拒绝，导致消息丢失）。daemon 据此管理发送：

- **三档进度**（按**最终答案发出时间**分档，不是 Agent 首字时间；daemon 不把流式正文分段发到微信）：
  - `<5s`：只发最终答案。
  - `5–15s`：第 5s 发 `🤖 收到，正在处理…`，然后发最终答案。
  - `≥15s`：第 5s 发 `🤖 收到，正在处理…`；第 15s 再发一条——正文已开始输出时是 `✍️ 正在整理回复…`，否则是 `⏳ 还在处理中…`；之后不再补发第三条固定进度，等最终答案（心跳/工具步骤仍照旧）。
  - 工具步骤、心跳、图片提示、重试提示都算「已有可见进度」：5s 时已有进度就不再发「收到」；第 15s 的第二条要求距上一条非确认进度 ≥5s，不满足就跳过（不延后补发），避免和 `🔧 步骤 N` 叠在一起。
  - 最终答案开始发送或回合失败时取消两个定时器，不会在答案之后再补进度。
  - `🔧 步骤 N 开始：…`：工具调用开始（默认文本形式）。首条即发，其后每 ≥15s 一条。文案优先用 agent 自己给的 purpose，否则从工具参数里取 command/路径/query（折行压平，超 60 字截断），避免把整段原始参数塞进微信。**工具耗时 ≥10s 才补发 `✅ 步骤 N 完成：…`**；短工具只留开始一条。结构化 item（`TOOL_CALL_START=11` / `TOOL_CALL_RESULT=12`）需 `WECHAT_TOOL_PROGRESS_ITEMS=1` 才启用——微信客户端目前不渲染它，因此不占连发额度、也不顶替固定提示；item 发送失败回退成文本时，那条文本仍计一条额度。
  - `🤔 还在思考/检索中…` / `⏳ 仍在处理中…（已 X 秒）`：静默满 15s 的第 1 次 / 第 2 次起心跳。
  - "正在输入中"（typing）每 5s 续发、**不计入**上限。
- **接近上限**：发到「上限-2」（默认第 8 条）仍无最终答案时，第 9 条改发 `⚠️ 接近微信连续消息上限…回复「继续」`，随后暂停进度（靠 typing 撑存活）、把最后一条额度留给最终答案。
- **「继续」**：回复「继续」即重置配额、恢复发送（长任务可多次）。**你发任何消息都会重置**该计数（服务端按"距上一条用户消息"计数）。
- 相关变量：`WECHAT_CONSEC_SEND_LIMIT`（默认 10）、`WECHAT_MIN_SEND_GAP_MS`（默认 1500，两条发送最小间隔）。
- 超长任务需放宽大脑超时：`WECHAT_BRAIN_CAP_MS`（默认 15min）、`WECHAT_BRAIN_IDLE_MS`（默认 120s）。

### Agent 工作模式、MCP 与终端等效

默认 `homeMode = direct`。两种模式：

- `direct`（默认）：**终端等效**。WeMind 在 daemon 启动/运行期不自动写 Agent 配置文件、不注入 `homeEnvVar` / 预设 env（用户显式执行 `wemind config agent ...` 时才会写并备份）；Agent 像在终端直接启动一样读取完整真实配置（技能、记忆、模型、权限、MCP、会话库都与终端共用）。WeMind **不会**把 Agent 已原生加载的 MCP catalog 再经 ACP 重发；只有用户显式配置微信独享的 `overlay.mcp.extra` 时，才把它补进会话。真实配置里若有微信 MCP，只告警、不阻止启动。
- `managed`：把配置完整复制到 `<账号>/brain-home` / `worker-home`，与真实配置隔离；MCP 激活、overlay、凭据同步都在副本内执行。适合需要 WeMind 托管 MCP、或希望微信侧与终端互不影响的场景。

`direct` 下终端改模型、加技能、写记忆，微信侧读到的是同一份。`managed` 下 WeMind 才按预设的 `inheritDirs` / `inheritFiles` 选择性继承真实配置里的技能/记忆；Windows 没有 symlink 权限时会回退到复制，副本**不保证双向同步**，日志会告警。可用 `WEMIND_BRAIN_REAL_HOME` / `WEMIND_BRAIN_INHERIT_DIRS` 覆盖继承来源，`WEMIND_BRAIN_INHERIT=0` 关闭 managed 继承。

**MCP 策略**：

- `direct`：完全由 Agent 自己的配置决定，WeMind 不维护激活集；`加载/卸载` 不拦截，原样当作普通消息交给 Agent 处理。
- `managed`：brain **默认不加载任何 MCP**（保证启动/首帧速度），激活集按 Agent 分键保存在 `<账号>/brain-mcps.json`。用户显式 `加载 <名>` 后，**该 Agent 之后所有由 WeMind 新建的 brain 会话**都会加载；`卸载` 后移除。切换 brain 时，新 Agent 用它自己的激活集（没加载过就是空），切回原 Agent 恢复原集合。worker 默认是全量 curated MCP，但**永久排除 `wechat`**；overlay 的 `mcp.disable` / `mcp.extra` 同时生效。MCP 多会拖慢启动/首帧，当前策略是**只警告，不自动禁用**。

需要某个 MCP 时，直接**在微信里发指令**（daemon 拦截处理，不进 brain）：

| 指令                                     | 作用                                                                 |
| ---------------------------------------- | -------------------------------------------------------------------- |
| `MCP` / `列出 MCP` / `/mcp` / `mcp list` | 列出该 Agent 的可选 MCP 与当前已激活                                 |
| `加载 <名>` / `load <名>`                | `managed`：加入激活集（`wechat` 永久禁止）；`direct`：原样转给 Agent |
| `卸载 <名>` / `unload <名>`              | `managed`：从激活集移除；`direct`：原样转给 Agent                    |
| `新会话 [名字]` / `/new`                 | 开启新 ACP 会话（清空多轮上下文）；给名字便于在 `会话列表` 里认出来  |

`managed` 下加载/卸载 MCP 时，**只有激活集真的变了** daemon 才会重启 ACP 进程以按新配置重载。重启按三态如实回执：`applied` 立即生效、下一条消息生效；`queued` 有回复正在生成时排到该回合结束（不打断输出，明确说「重启已排队到回合结束」），并在账号级 `runtime.json` 写 `pendingReload:{reason,at}`，daemon 重启读到会按当前配置重建后清掉并记 WARN；`failed` 只发生在切脑进行中，不重启并提示重试。重复加载已激活项、卸载未激活项都不会重启。`wemind config reload` 用同一套三态重启，还会重新 seed 槽位；微信「加载/卸载 MCP」与它都按三态如实回执。`direct` 下改 MCP 由 Agent 自己处理（它改完自己的配置后按 Agent 的规则生效）。激活的 MCP 等于对登录者全权开放（内置预设默认免审批），按需加载、用完可卸载。

CLI 管理入口：`wemind config show|home-mode|reload`、`wemind config agent show|get|set|unset|edit`（默认改真实配置）、`wemind config wechat show|edit`（只改微信 overlay）、`wemind config reply-style [concise|off]`（微信侧回复风格）、`wemind config delegation [auto|off]`（brain 主动派活开关）、`wemind workspace show|set|reset`、`wemind mcp list|enable|disable|add|remove`（仅 `managed` 的激活集）、`wemind env capture|show|clear`。直接编辑 `<账号>/agent-overrides/<agent>.json` 或 `<账号>/wechat-settings.json` 也可以；改真实配置前会备份并校验 mtime/hash，发现终端侧刚改过就拒绝覆盖。配置写入的边界：键路径经 `parseConfigPath()`，`__proto__` / `constructor` / `prototype` 一律拒绝；`config agent edit` 不给不存在的非 JSON/JSONC 文件（如 `~/.codex/config.toml`）预建 `{}`，只明确报错；`takeOpt()` 拒绝空值 / 缺值 / 下一个是 `--flag`；`config mcp disable` 在 `direct` 下先 `removeMcp()`，失败就不写 overlay、不再假成功，overlay 写失败会尽力把激活集加回去并报错；`config env clear` 区分「已删除」与「不存在」。`workspace.json` 损坏时 `config show` / `workspace show` 显示 `problem`，`workspace set` 拒绝写入并提示修复或 `workspace reset` 重建。daemon 启动时把 homeMode 快照成 `homeModeAtBoot`（poller / 快车道 / 微信设置告警只读快照，不逐条消息重读），迁移旧 `brain-home` / `worker-home` 用 `readPersistedHomeMode()` 只看磁盘持久值、不受 `WEMIND_HOME_MODE` 一次性覆盖影响；`configFingerprint()` 把 agent 名与模式入哈希，指纹不再恒为空、homeMode 变化会触发重建。

### 切换大脑 Agent（通用化）

daemon 的大脑通过 **ACP（Agent Client Protocol，JSON-RPC 2.0 over 标准输入输出）** 驱动，未配置时默认 `auto`（按 `opencode → cline → qoder → gemini → deepseek → kiro` 探测已安装者）。

**能不能接：四个必要条件**（详见 [docs/接入方案/接入其它-ACP-Agent.md](docs/接入方案/接入其它-ACP-Agent.md) §0）

| #   | 条件                              | 说明                                                                                                                                                                                                                                                                                                                   |
| --- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 有**可执行入口**                  | daemon 要把它**启动为子进程**；纯 HTTP API（OpenAI / Anthropic / Ollama）没有进程可启动，目前接不了                                                                                                                                                                                                                    |
| 2   | **实现 ACP**，或有 **ACP 适配器** | 原生实现：kiro / opencode / gemini（探针级实测 + 真机 E2E）/ DSH / Qoder / Cline；需适配器：Claude Code（`@agentclientprotocol/claude-agent-acp`，已探针级实测 + 真机微信单轮 E2E）、Codex（`@agentclientprotocol/codex-acp`，已探针级实测 + 真机 E2E）、pi（`pi-acp` + pi 本体，已探针级实测 + 真机 E2E，2026-11-01） |
| 3   | ACP 实现覆盖**最小方法集**        | 至少 `initialize` + `session/new` + 能流式回包的 `session/prompt`；先用 `wemind brain check` 真握手                                                                                                                                                                                                                    |
| 4   | 能**完成认证**且二进制可解析      | PATH 上能找到，或用 `--bin` 给绝对路径；`.cmd`/`.bat` 需经 shell                                                                                                                                                                                                                                                       |

> **「支持 ACP」四个字不足以说明可用**：`session/load`、`session/resume`、图片输入、MCP 传输、反向请求都是**可降级项**（agent 没实现就退到简单做法），按 agent 而异（见 `packages/wechat-daemon/src/agents/definitions/*.json` 的字段与 [docs/接入方案/接入其它-ACP-Agent.md](docs/接入方案/接入其它-ACP-Agent.md) §9）。接入前先跑 `wemind agent spec` + `wemind agent probe <bin> ...`（旧的 `scripts/acp-probe.mjs` 仍兼容）。

| 环境变量                  | 作用                                                                                           | 默认       |
| ------------------------- | ---------------------------------------------------------------------------------------------- | ---------- |
| `WEMIND_BRAIN`            | 选 agent（如 `kiro`、`opencode`、`deepseek`、`auto`）                                          | `auto`     |
| `WEMIND_BRAIN_BIN`        | 覆盖二进制（绝对路径或 PATH 上的名字）                                                         | 自动解析   |
| `WEMIND_BRAIN_ARGS`       | 覆盖进入 ACP 模式的启动参数（空格分隔，整段替换）                                              | 内置默认值 |
| `WEMIND_BRAIN_EXTRA_ARGS` | 追加启动参数（空格分隔，拼在预设/覆盖参数之后）                                                | 无         |
| `WEMIND_ACP_SESSION_MODE` | 覆盖/关闭预设的会话模式（`session/set_mode`）：`0`/`false`/`off`/`no` 关闭，其它值 = 该 modeId | 用预设值   |
| `WEMIND_BRAIN_HOME_ENV`   | 覆盖「agent 配置目录环境变量名」（仅 managed 指向账号副本）                                    | 内置默认值 |
| `WEMIND_BRAIN_REAL_HOME`  | 覆盖被继承的真实配置目录（默认取该 agent 的 `realHome`）                                       | 内置默认值 |
| `WECHAT_REAL_KIRO_HOME`   | 旧的 kiro 专用 realHome 覆盖（仍兼容；优先级低于 `WEMIND_BRAIN_REAL_HOME`）                    | —          |
| `COPILOT_HOME`            | 仅运行 Copilot CLI 时由 WeMind 给子进程设置，managed 下指向账号副本；不要手动固定              | 内部变量   |
| `KIRO_CLI_BIN`            | 旧的 kiro 专用二进制覆盖（仍兼容）                                                             | —          |
| `WEMIND_CONTROL_MCP`      | `0`/`false`/`off`/`no` = 关闭本地控制 MCP；默认开启（只绑 `127.0.0.1`）                        | 开启       |
| `WEMIND_CONTROL_BRAIN`    | `0`/`false`/`off`/`no` = 关闭 brain 自动注入 `wemind_control`；外部 MCP 不受影响               | 开启       |
| `WEMIND_CONTROL_PORT`     | 控制 MCP 固定端口；默认 `0` 由系统分配                                                         | `0`        |
| `WEMIND_CONTROL_AUTH`     | `0`/`false`/`off`/`no` = 关闭 Bearer（只保留 Host/Origin）                                     | 开启       |

`kiro`（内置）= `kiro-cli acp --trust-all-tools`；`managed` 下 `KIRO_HOME` 指向账号副本，`direct` 不注入、用真实 `~/.kiro`。要接入新 agent：**只给自己这台机器用**，先 `wemind agent spec` 看字段规格，再用 `wemind agent probe <bin> --args "…" --draft` 产草稿；补齐人工字段后先 `wemind agent check <文件> --schema`，再 `wemind agent check <文件>` 做真实握手，最后用 `wemind agent add <包目录|package.json|定义.json>` 安装（也可手工写 `~/.wemind/.agents/<name>.json`；`wemind agent list` / `show <name> [--explain]`；同名整条覆盖内置，无需改代码或发版；探针默认不发真实 prompt，`--deep` 才发）；需要自定义文件格式/凭据派生/启动前文件时，在定义里指向 adapter 插件（CJS/ESM 均可，安装即授权）；要随包发布内置定义，才改 `packages/wechat-daemon/src/agents/definitions/<name>.json` 并重新构建。持久化选择用 `wemind brain set <agent 名> [--bin ...] [--args "…"] [--extra-args "…"] [--shell|--no-shell] [--model ...] [--restart]`（写入 `<数据目录>/brain.json`，任何入口重启都复现；`--args` 是**整段替换**、`--extra-args` 追加在末尾——只加开关（如免确认）用后者，漏掉 `acp` 这类模式参数会握手超时，`wemind brain` 会给出警告；只给 agent 名且 daemon 在跑并认控制桥时会**立刻当场应用（不用重启）**，带 `--bin/--args/--extra-args/--shell/--model` 则只写盘——其中 `--bin`/`--args`/`--extra-args`/`--model` 的改动可由随后的 `wemind brain switch <同名 agent>` 当场应用（「是不是同一个」按 name/bin/args/model 判），`--shell` 要重启）。**模型**同样可配：`--model '["provider 路由","模型名"]'` 指定；**`--model auto` = 跟随你日常那个 agent 的默认**——DSH 读真实 `~/.dsh/profiles/acp/cordis.patch.yml`（优先你自己写的 `- id: acp`，否则 `agent-default-model`；具体值由你的 DSH 配置决定；读不到就不下发）。**运行时切换**用 `wemind brain switch <agent 名>` 或微信里发 `切换大脑 <agent 名>`——进程内换、失败自动退回原来那个，见 [`docs/repowiki/06-ACP-大脑与副本.md`](docs/repowiki/06-ACP-大脑与副本.md)。

> `wemind agent probe` 在 Windows 上对 `.cmd/.bat` 自动经 shell；无扩展名的 wrapper 才需要显式 `--shell`。

**ACP 帧与模型的边界**：`applyAcpModel()` 只吞 agent 明确回的 JSON-RPC error 帧（带数字 `code`）；超时、`acp process reset`、无进程、写帧失败一律抛出，让上层 kill 重建，不把「模型没设上」当成旧进程还能继续用。`session/prompt` 的响应帧也算首帧（只在回合结束回一帧的 agent 不会误报「开局即卡死」），`clearAcpTurn()` 同时归零回合计时，不串到下一轮。`brain check` 起的自检副本在 `mcpDelivery: "acp"` 时同样剥离全部 MCP 条目，按真实投递方式验证。

**内置预设默认免审批**（每个 agent 用自己官方的机制，不是统一开关）：kiro `--trust-all-tools`、gemini `--acp --approval-mode yolo --skip-trust`、qoder `--acp --yolo`、cline `--acp --auto-approve true`、Copilot `--allow-all-tools`（不启用 `--allow-all`）、opencode 在 `managed` 写 `opencode.json` 的 `"permission": "allow"`（它没有 ACP 可用的 `--auto`；`direct` 用真实配置）、DSH `DSH_PERMISSION_MODE=danger-full-access`、claude-code 会话建立后 `session/set_mode bypassPermissions`、codex `agent-full-access`、pi 默认不逐次审批（无开关）。想收紧时**不用改预设**：`--args` 整段替换启动参数，`DSH_PERMISSION_MODE` / `INITIAL_AGENT_MODE` 这类审批开关属于「默认值」（`envDefaults`：daemon 进程环境里同名变量优先），`WEMIND_ACP_SESSION_MODE=0` 可关掉 claude-code / codex 的会话模式切换（其它非空值 = 换成该 modeId）。边缘情况下 agent 仍可能发权限请求（如 claude-code 的 ask 规则），WeMind **默认放行**（`WEMIND_ACP_AUTO_ALLOW=0` 恢复拒绝；空白串 / 未设置都按默认 yolo）。allow 候选项必须有非空字符串 `optionId`，一个合法项都没有就回 `cancelled` 并记 WARN，防非法 `selected` 把回合挂住。各 agent 的准确参数与出处见 [docs/接入方案/接入其它-ACP-Agent.md](docs/接入方案/接入其它-ACP-Agent.md) §5。

> 详细步骤、各 agent 需确认的 4 件事、MCP 副本差异、验证方法见 [docs/接入方案/接入其它-ACP-Agent.md](docs/接入方案/接入其它-ACP-Agent.md)。
>
> **OpenCode 已内置 agent**：`WEMIND_BRAIN=opencode` 即可让 `opencode acp` 当大脑（`direct` 用真实配置；`managed` 才把 `XDG_CONFIG_HOME` 指向账号副本、使用 curated MCP）。完整设计、M1 实测与风险见 **[docs/接入方案/接入-OpenCode.md](docs/接入方案/接入-OpenCode.md)**。
>
> **Claude Code 已内置（探针级实测 + 真机微信单轮 E2E）**：先 `npm i -g @agentclientprotocol/claude-agent-acp`（**Node ≥22**；Windows 得到 `claude-agent-acp.cmd`），再 `wemind brain set claude-code`。`direct` 直接用真实 `~/.claude`（与终端共用，WeMind 只读、不生成副本；`CLAUDE.md`/`skills`/`agents`/`commands` 即真实目录，MCP 走 ACP，目录取真实 `~/.claude.json`）；`managed` 才把 `CLAUDE_CONFIG_DIR` 指向 `<副本>/claude` 并同步登录态。免审批走 `session/set_mode bypassPermissions`。真机微信单轮 E2E 已通过（2026-10-31）；重启续聊/MCP/任务待复测。详见 **[docs/接入方案/接入-ClaudeCode.md](docs/接入方案/接入-ClaudeCode.md)**。
>
> **DeepSeek 已接入（官方 DSH，微信 brain + worker E2E 已通）**：`wemind brain set deepseek --bin "<...>\dsh.cmd"` 即用 `dsh --profile acp` 当大脑；内置配置已处理 `DSH_HOME`、`.credentials.yaml`、**默认模型跟随你日常 dsh**（`direct` 直接用真实 `~/.dsh`；`managed` 模式才复制 profile，provider/模型条目原样、MCP 条目全部剥离；读默认时优先你自己写的 `- id: acp`，否则 `agent-default-model`；**WeMind 不替你改 agent 的配置**：模型/凭据/路由都由 DSH 自己的 profile 决定，缺 `- id: acp` 时按 `wemind brain` 给的片段补到真实 profile；桌面端改模型后，重启 daemon 或 `wemind brain switch deepseek` 时跟着改；没写 `--model` 时读不到才回退旧 `deepseek-account/deepseek-flash`（rc.3 已失效，只记 WARN））、`session/resume`、**动态 MCP（`managed` 下副本剥离全部 MCP 条目后，`加载/卸载` 经 ACP `mcpServers` 生效；`direct` 由 DSH 自己读 profile，WeMind 不重发 catalog）**、图片拦截。实测与限制见 **[docs/接入方案/接入-DeepSeek.md](docs/接入方案/接入-DeepSeek.md)**（M3–M5 的验证结果见该文附录）。

> **Qoder 已内置 agent（M0–M3 已完成）**：`wemind brain set qoder` 即用 `qodercli --acp --yolo` 当大脑；`direct` 直接共用真实 `~/.qoder`（WeMind 只读：不写 `settings.json`、不同步 `.auth`，微信侧 MCP/overlay 不生效）；`managed` 才生成 `QODER_CONFIG_DIR`、同步 `.auth/user` + `.auth/machine_id`、把真实 `settings.json` 整份复制进副本（只剥 MCP 段、关自动更新）并写文件式 MCP。`memory/` 在两种模式下都共享。需先 `qoder login`。实测与限制见 **[docs/接入方案/接入-Qoder.md](docs/接入方案/接入-Qoder.md)**。
>
> **Cline 已内置 agent（原生 ACP，3.0.74 实测）**：装 `npm i -g cline` 后 `wemind brain set cline` 即用 `cline --acp --auto-approve true` 当大脑；`direct` 直接读真实 `~/.cline`（WeMind 不写、不同步）；仅 `managed` 才同步 `providers.json` / `models.json` 登录态与模型目录，并把文件式 MCP 写进 `<副本>/cline/mcp.json`。**认证**：ACP 只自动恢复 `cline` / `cline-pass` / `openai-codex`；自定义/API-key provider 由 WeMind 从 `providers.json` 自动派生 `CLINE_PROVIDER` + `CLINE_API_KEY`（父进程显式设了就不接管），通常无需手工配置。实测与限制见 **[docs/接入方案/接入-Cline.md](docs/接入方案/接入-Cline.md)**。
>
> **pi 已内置（探针级实测 + 真机 E2E，2026-11-01）**：先 `npm i -g @earendil-works/pi-coding-agent`（pi 本体，**Node ≥22.19**——它的 engines 要求，比适配器的 ≥20 更严）并在终端里 `pi` 登录/配好模型，再 `npm i -g pi-acp`（社区适配器），然后 `wemind brain set pi`。`direct` 不注入 `PI_CODING_AGENT_DIR`，用真实配置；`managed` 才指向副本根并按需生成/同步 `settings.json` / `auth.json` / `models*.json`。MCP 走 pi 自己的 `<配置根>/mcp.json`（`pi mcp list` 实测，kiro 格式）；免审批无需开关（pi 默认不逐次审批）；启动信息用 pi 自己的 `quietStartup` 在生成的 settings 里关掉（仅 managed，不进微信回复）。**只装适配器不够**——`requiresBins: ["pi"]` 会提前报「运行时 pi 缺失」。**不在自动探测**，只能显式选用。详见 **[docs/接入方案/接入-pi.md](docs/接入方案/接入-pi.md)**。

### 收发消息与媒体

- **收文本 / 图片 / 语音 / 文件 / 视频**：daemon 支持 iLink 的这五类 item；引用某条消息时，只把微信随消息下发的 `title` / `message_item` 作为 `[引用消息] …` 前缀交给大脑（实测常只给 `svr_id`，此时是「内容未缓存」占位，引用正文缓存暂未实现）；只引用、不输入正文时会明确提示用户补文字，不静默丢也不拿空 prompt 问大脑。表情包、位置、小程序、合并转发等类型协议里没有，会明确告知不支持而不是静默丢。
- **收图**（用户发图 → 大脑看图）：daemon 下载并 AES-128-ECB 解密入站图片，作为 ACP image 块喂给大脑——**前提是该 agent 真正接受图片**（kiro / opencode / qoder / gemini / claude-code / codex / pi 支持；DSH 官方 0.2.1-rc.2 与 **Cline 3.0.74** 实测不可用，带图会被友好拒绝；Cline 虽声明 `image:true`，但 ACP prompt 只保留 text 块。claude-code 的 ACP `promptCapabilities.image: true`，但本机网关对实测用的 1×1 PNG 报 400，属上游限制）。
- **收文件 / 视频 / 语音**：文件、视频和无微信转写的语音下载到 `<账号目录>/media/inbound/`（`managed` 模式仍是 `<managed>/media/inbound/`），prompt 里给大脑本地绝对路径。有微信转写的语音直接当文本，**不下载、也不算附件**（语音里的「结束任务」「继续」等指令照常生效）；无转写时用 `silk-wasm` 转 24kHz WAV，失败保留原始 SILK 并如实说明。媒体默认保留 30 天、总量 1GB，可调（见下方环境变量）；目录 0700 / 文件 0600；启动时清理，之后每次写入媒体时检查（至少间隔 1 小时才真正清理一次，**节流按目录分别记时**，`direct` 与 `managed` 两份 inbound 目录不互相饿死）。
- **发图**（大脑发图 → 用户）：大脑在回复里用 **Markdown 图片语法 `![](图片的 http 链接或本地文件绝对路径)`**，或直接给出**裸图片 URL**，daemon 会自动把它下载/读取后作为图片消息发出，并把剩余文字另发。大脑本身不会文生图，但能发：联网搜到的图、本地已有的图、自己用代码渲染保存的图表。底层走 `getUploadUrl` + AES-128-ECB 加密上传 CDN（`no_need_thumb`，免缩略图）。**URL 只接受公网 http(s)**：本机/内网/回环（`localhost`、私有 IP、链路本地、IPv6 映射）以及重定向到这些地址的请求一律拒绝（重定向逐跳校验、最多 3 跳）；本地文件绝对路径仍然可用。
- **发文件 / 视频**：大脑回复里写显式 `[附件](file:///绝对路径)` / `[文件](...)` / `[视频](...)`，daemon 读取本地文件并作为文件/视频消息发出（不是扫描普通链接；路径含 `)` 时用 `[附件](<路径>)`）。**允许任意本地绝对路径**，但读取前会 `realpath` 并拒绝凭证/状态类文件（`account.json`、`state.json`、`.env`、密钥、控制桥/任务目录，以及各 agent 的登录态：`.credentials.json/.yaml`、`.auth/`、`oauth_creds.json`、`providers.json`，连同 `brain-home`/`worker-home` 与真实 agent home 下的 `settings.json`/`models*.json`），**拒绝 UNC/网络路径**（`\\server\share`、`file://host/...`，含软链接目标）与 **Windows NTFS 数据流**（`文件::$DATA`）；单文件默认上限 25MB。硬链接无法从路径区分，属已接受风险。失败或额度不足时，最终文字里会保留原路径。
- **发语音**（bot 语音回复）暂不做（需 TTS + SILK，且语音回复体验通常不如文本）；大脑要表达音频时按文件发。
- **发给 worker 任务**：设了收件人（`#2` / `发给任务 2`）后，文字、图片、文件、视频、无转写语音都会交给那条任务；图片按 image 块喂给 worker agent（该 agent 不支持图片时会收到一条明确说明，不会臆测内容），文件/视频/语音落盘后把本地路径写进指令。附件先暂存，发下一句文字或「好了」时一并提交；3 分钟无活动自动取消。**任务结果也能发图片/文件/视频**：worker 在结果里写 `![](路径)` 或 `[附件](file:///路径)`，daemon 用与大脑相同的出站管线发出（各占一条连发额度，敏感文件同样受拦）。

### 长回复自动转 .md 文件

- 当大脑最终回复正文**超过阈值**（默认 1500 字，`WECHAT_REPLY_FILE_THRESHOLD` 可覆盖）时，daemon 不再把长文拆成多条文本，而是作为**单个 `.md` 文件**发送：一条消息、规避连续发送上限、阅读完整。
- 文件名由**内容生成合适标题**（取首个 Markdown 标题或首个非空行，清洗为合法文件名）；正文若无标题则在文件内前置一个 H1。发文件失败时**兜底回退为文本**。

### 开机自启（`wemind autostart`）

所有平台统一一条命令：

```powershell
wemind autostart install                  # 所有已登记账号
wemind autostart install --label 工作号    # 只装一个（也可 --key <key>）
wemind autostart status                   # 当前方式与冲突（none / native-only / pm2-only / mixed）
wemind autostart uninstall                # 卸载
```

**用哪种方式**：

- **装了 PM2** → 优先用 PM2 托管（实例名 `wemind-<key>`，崩溃 5s 重拉、退出码 75/78 不再重拉）。Linux/macOS 首次按提示执行一次 `pm2 startup` / `pm2 save`（只提示一次）；**Windows 上 `pm2 startup` 不原生支持**，`install` 会装一个登录任务 `wemind-autostart-pm2`，执行 `wemind start --all --runner pm2`。
- **没装 PM2** → 系统原生触发器：
  - **Windows**：登录触发的计划任务，以**当前用户**运行（不需要管理员），不限运行时长，触发 `wemind start --all`，崩溃重拉交给内置 watchdog；计划任务被受管策略拒绝时自动降级为 `HKCU\...\Run`（同样不需要管理员）。
  - **Linux**：`~/.config/systemd/user/wemind@<key>.service`，单元跑 `wemind daemon`（systemd 自己负责重拉）；要让服务在登出后继续运行，按提示执行一次 `loginctl enable-linger <用户>`。
  - **macOS**：`~/Library/LaunchAgents/dev.wemind.<key>.plist`，跑 `wemind daemon`（launchd 自己负责重拉）。
- **两套配置同时存在**会拉起同一个账号两次、抢同一个 bot token；`install` 会检测到并让你选择只保留哪一种，或全部清空重装。

手动一次拉起多个账号：`wemind start --all`，或 `wemind start <key1> <key2>`。

> **触发器只执行 `start` / `daemon`，不会再次执行 `autostart install`**：Windows 的 watchdog 负责重拉，Linux/macOS 的 supervisor 负责重拉，层次不重叠。

> **源码开发者**：同样可直接用 `wemind autostart install`——它记录的是当前正在执行的 `node` + `cli.js` 绝对路径（源码版即仓库的 `dist/cli.js`）。仓库里的 `scripts/run-daemon.ps1` **默认是薄壳**（转 `wemind start`，重拉交给内置 watchdog）；`-Mode shell` 保留旧的 PowerShell 监督循环。两者对同一账号**只用一套**。

> **node 由 fnm / nvm / Volta 管理时**：自启用 `node` 的绝对路径启动 daemon，本身不受影响；但 daemon 拉起的 ACP agent（尤其 npm 全局安装的 `.cmd`）仍靠登录会话的 PATH。若这些版本管理器只往交互 shell 注入 PATH，请把全局 bin 目录加进**系统/用户持久 PATH**，或用 `wemind brain set <agent> --bin "<绝对路径>"` 指定。

> **环境变量**：Windows 计划任务继承登录用户的环境（`setx` 设置的值可用）；Linux systemd / macOS launchd **不会读取 shell 配置**，API key 等请写进服务单元（systemd `Environment=` / `EnvironmentFile=`，launchd `EnvironmentVariables`）。只在当前终端临时 `export` / `$env:` 的值不会带过去。

> 常驻底层原理（三层进程树、后台守护进程循环、单实例守卫、开机自启、多账号隔离、pid 链与故障恢复）详见 [docs/部署与运维/daemon-常驻原理.md](docs/部署与运维/daemon-常驻原理.md)。
>
> **跨平台（Windows/Linux/macOS）常驻**：用 pm2 + 根目录 `ecosystem.config.cjs` 即可，详见 [docs/部署与运维/跨平台常驻-pm2.md](docs/部署与运维/跨平台常驻-pm2.md)。上面的 PowerShell 方案为 Windows 专用，二者对同一账号**只用一套**。

## 多账号管理

支持登录多个微信账号，每个账号一份独立目录 `~/.wemind/<key>/`，`key` 由微信 **botId** 派生（唯一、自动获取；当前 iLink 接口不返回昵称/微信号，故用 botId，另存可编辑的 `label` 别名）。账号清单记录在 `~/.wemind/accounts.json`。不同账号 = 不同 token = 各跑一个 daemon，互不冲突。

> **key / label / 默认账号 / 登录者（owner）是四个不同概念**：`key`（botId 派生）是唯一标识、也是目录名，系统据它区分；`label` 是人类可读别名（可改、可重复、**无任何权限含义**；`--label 工作号` 里的「工作号」只是随手起的别名——**别用「主号」「主账号」这类词**，它们会被误读成「有权限的那个账号」）；**默认账号**（`set-default` 设置、`list` 标 `[默认]`、**首个登记的账号自动成为它**）只决定「CLI 里省略账号时用哪个」；**登录者（owner）是按账号算的**——每个账号的登录者就是扫码登录它的那个微信号（`account.json` 的 `userId`），它决定微信侧那四条「仅登录者」命令（`AI`/`切换大脑`/`切换任务大脑`/`交接`）谁能发。**它不是「主号」**：一个账号的登录者跟别的账号没有任何关系，不存在「一个账号拥有其它账号权限」这回事。下列命令多数 **可用 key 或 label 选择账号**（label 唯一匹配时）；`start`/`stop` 与会话/任务类命令**省略账号 = 默认账号**。

**新增一个账号（推荐：一条命令）** —— 在终端跑：

```powershell
wemind login --label 工作号 --start
```

它会：自动生成二维码（**过期自动刷新**、终端直接显示 + 自动打开 PNG）→ 你用要登录的微信扫码确认 → 自动按 botId 归档登记 → `--start` 顺带启动该账号 daemon。整条命令在你终端里跑，二维码原生渲染、不怕过期。

管理命令（`wemind <command>`）：

| 命令                           | 作用                                                                    |
| ------------------------------ | ----------------------------------------------------------------------- |
| `login [--label 名] [--start]` | **一条命令完成扫码登录**：自刷新二维码 + 自动归档（`--start` 顺带启动） |
| `list`                         | 列出账号、别名、botId、运行状态                                         |
| `start [<key\|label>]`         | 启动 daemon（省略账号 = 默认账号）                                      |
| `stop [<key\|label>]`          | 停止 daemon + brain + 全部 worker 进程树（省略账号 = 默认账号）         |
| `logout <key\|label>`          | 停 daemon + 通知下线 + 清凭证（保留目录，可重登）                       |
| `delete <key\|label>`          | 停 daemon + 删除目录 + 移除注册                                         |
| `label <key\|label> <新别名>`  | 改别名                                                                  |
| `set-default <key\|label>`     | 设默认账号                                                              |
| `adopt <key> [--label 名]`     | 把已存在的账号目录登记进注册表                                          |
| `allowlist <key\|label>`       | 查看该账号的登录者白名单（allowFrom）                                   |
| `allow <key\|label> <userId>`  | （兜底）把某 userId 加入白名单                                          |
| `revoke <key\|label> <userId>` | （兜底）从白名单移除某 userId                                           |

### 多账号下的「换大脑」：范围、限制、两个入口的区别

**N 个账号 = N 个 daemon**：每个账号各有自己的 `brain.json`、会话指针、overlay、工作区、MCP 激活集与进程树，互不干扰。`direct` 下 Agent 的真实配置、技能、记忆与会话库是同一 OS 用户的共享基线；`managed` 模式才按账号复制隔离。换大脑是**账号级**的（一个 daemon 同一时刻只有一个活跃对话大脑），**切一个账号不会影响任何别的账号**。两个入口的对照：

|             | 微信里发 `切换大脑 X`                                                                   | 本机 CLI `wemind brain switch X [<key\|label>]`                                                                                      |
| ----------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 作用对象    | **只作用于收到这条消息的那个账号**——消息进的是哪个 daemon，就切哪个                     | **可指定任意账号**（省略 = 默认账号）                                                                                                |
| 谁能做      | 只有该账号的**登录者**（= 唯一能给这个 bot 发消息的人；微信平台限制，别人根本发不进来） | 能在本机敲命令的人（= 机主）：不经过微信、不需要登录态，也**不受「仅登录者」限制**                                                   |
| daemon 在跑 | 进程内**换大脑（不用重启）**：不打断在途回合，失败自动退回原来那个                      | 同样经控制桥当场换（等它回话；`brain switch` 的超时自动放大到 等在途回合结束+启动新大脑+15s）                                        |
| daemon 没跑 | —（没有 daemon 就没有微信侧）                                                           | `brain switch` **只写该账号的 `brain.json`**，答复注明「下次启动生效」；`--worker` 设的默认任务大脑**只存在进程内**，必须先有 daemon |

限制与边界：

- **没有跨账号操作**：微信侧天然只影响「消息进来的那个账号」；CLI 要切别的账号必须**显式写 `key`/`label`**，也没有「一次切全部」的命令——逐个账号切即可。查看与自检同理：`wemind brain [show] [<key\|label>]`、`wemind brain check [<key\|label>]`（省略 = 默认账号）。
- **一个账号一个活跃大脑**：切换是账号级全局，不是「每条会话/每条任务一套」。想用别的 agent 跑任务，用「切换任务大脑」或 `任务 <agent 名>：正文`（worker 侧，与对话大脑互不影响）。
- **CLI 的可达范围 = 本机**：控制桥是本地文件桥，只接受**agent 名与纯数据**（不接受自定义 bin/args，所以 `brain switch` 带 `--bin` 会被拒，那是 `brain set` 的活），只有能访问 `~/.wemind/<key>/` 的本机用户能用——**没有远程/网络入口**。
- **写入磁盘口径两个入口一致**：都是**新大脑启动成功才写 `brain.json`**，失败退回不改盘。
- **`WEMIND_BRAIN` 环境变量会压过一切**：它存在时，重启后仍回到它指的大脑（切换答复里有警告）。
- **环境变量是进程级的，不是账号级的**：`WEMIND_BRAIN`、API key、`WEMIND_MAX_WORKERS` 等由启动 daemon 的 shell 提供，同一 shell 启动的 N 个账号会一起继承——`WEMIND_BRAIN` 会同时压过每个账号的 `brain.json`（重启后都回到它指的大脑），`WEMIND_MAX_WORKERS` 是**每个 daemon 各自**的上限（N 个账号合计最多 N × 值）。用 `scripts/run-all-daemons.ps1` 拉起多账号时可设 `WEMIND_MAX_WORKERS_TOTAL`，脚本会按账号数均分后注入每个子进程（只覆盖它拉起的 daemon，已在运行的需重启）；单独 `wemind start` 的账号仍各按自己的值。要按账号取不同值，就分开环境启动；持久的大脑选择用各账号的 `wemind brain set`。
- **共享是默认，隔离是显式选项**：`direct` 下所有账号按设计共享同一份 Agent 真实配置/技能/记忆/会话库；WeMind 只按账号隔离 token、会话指针、overlay、工作区、MCP 激活集、任务与日志。`codex` 没有配置目录环境变量、`pi-acp` 仍读部分真实 `~/.pi` 路径、`qoder` 的 `memory/` 共享，这些在 `direct` 下不再是“缺口”，而是终端等效的预期行为。**同一台机器上多个账号由不同的人使用**时，必须使用不同 OS 用户或 `managed` 模式。详见 [repowiki 06](docs/repowiki/06-ACP-大脑与副本.md#多账号下的范围两个入口)。

**自启全部账号**：`wemind autostart install` 默认就是所有已登记账号（见上文「开机自启」）。装「全部」时 Windows 原生任务用 `start --all`，之后新登录的账号下次登录也会被拉起；当初只装了部分账号的，重新跑一次 `install`。源码仓库里的 `scripts/run-all-daemons.ps1` 也能一次性手动拉起全部账号（各账号单实例守卫，重复运行安全）。

## 常见问题

**装完打不开 / 提示命令不存在**

```bash
npm i -g @wemind/cli                # 重新全局安装（升级也是同一条命令）
wemind version                      # 确认装上且版本正确
```

不想全局安装、只想临时跑一次时用 `npx -y @wemind/cli version`（`npx` 按包名解析，`npx wemind` 不可用）；不带版本号时 npx 会解析 `latest`，要固定版本可写 `@wemind/cli@<版本号>` 或改用全局安装。

**扫码后一直卡在加载**
切到手机流量（关掉 WiFi）再扫一次；二维码过期会自动刷新（`wemind login` 的整体登录窗口是 15 分钟，超时会提示重新扫码；MCP 形态的二维码本身 5 分钟内有效，过期后重新调 `login_qrcode`）。

**登录成功但发给它没反应**

1. `wemind list` 看是否「运行中」，`wemind brain check` 看大脑是否可用；
2. 看日志：`~/.wemind/<账号>/daemon.log`，搜 `prompt ok`（有 = 大脑回了）或 `prompt FAIL`（有 = 大脑出错）；
3. 大脑不可用会以退出码 **78** 退出；同账号已有实例以 **75** 退出，两者都会**停止自动重启**——先修大脑或处理残留实例，再 `wemind start <账号>`。

**回复到一半停了 / 让我回「继续」**
这是微信**连续发送上限（约 10 条）**的保护：进度消息也占额度。回复「继续」即可接着来；长任务建议拆小。

**两个 bot 抢消息 / 同一条消息回两遍**
同一 bot token **只能有一个程序收消息**。检查是否同时跑了 `wemind` daemon 和 `@wemind/wechat-mcp`，或同一账号被启用了两套常驻（pm2 + 内置后台守护进程），二选一。

**改了代码/升级后行为没变**
正在运行的 daemon 不会自动换代码：`wemind stop <账号> && wemind start <账号>`。

**安全提示**
daemon 的**内置预设默认免审批**（每个 agent 用自己官方的开关；见上节），**消息一旦被接受**即可让 AI 在本机执行工具。**微信平台只发送登录者本人的消息**（必须扫码登录该 bot 才能给它发消息），代码里另有**登录者白名单（allowFrom）**作为兜底：默认拒绝、默认只放行「登录者」（扫码登录这个 bot 的那个微信号，登录时自动写入），**请勿清空**。详见 [安全说明](#安全说明) 与[daemon 一节的「安全（务必读）」](#daemon脱离-ide终端常驻自动收发)。

更多排障：[docs/ai/recipes/debug-daemon.md](docs/ai/recipes/debug-daemon.md) ｜ 面向新手的完整 FAQ：[docs/使用指南/新手教程.md](docs/使用指南/新手教程.md) §常见问题

## 致谢

- Fork 自 [Howardzhangdqs/mcp-wechat-server](https://github.com/Howardzhangdqs/mcp-wechat-server)（MIT）。
- iLink 协议细节、session-guard 与上下线通知实现借鉴自微信官方插件 [Tencent/openclaw-weixin](https://github.com/Tencent/openclaw-weixin)（MIT）。

## 许可证

[MIT](LICENSE) —— 沿用原项目 [Howardzhangdqs/mcp-wechat-server](https://github.com/Howardzhangdqs/mcp-wechat-server)（同为 MIT）。

---

> **最后核对**：2026-11-17 ｜ 本文档描述当前分支的最新代码，已发布版本见 [CHANGELOG](docs/发布与变更记录/CHANGELOG.md) 与 npm；接入类结论请看对应文档的「实测/假设」标注。
