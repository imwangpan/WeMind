# AGENTS.md

> **最后核对**：2026-12-19

给 AI 协作者（也给人）的入口。文档与代码不一致时，以代码为准。

## 项目是什么

WeMind 把个人微信接到本机的 AI agent（Claude Code、Codex、Kiro、OpenCode 等），两种用法共用一个 iLink 内核：

- `@wemind/wechat-mcp`（命令 `wemind-mcp`）：MCP server，由 MCP 客户端拉消息。
- `@wemind/cli`（命令 `wemind`）：常驻 daemon，自带大脑和 worker 进程池；内置本机控制 MCP（`wemind control-mcp`），让 brain 或其它本机 Agent 查任务、派活、续跑、结束。
- `packages/wechat-ilink-core`：私有 JIT 源码包，构建时内联，不发布；`apps/website`：官网。

同一个 bot token 同时只能有一个程序收消息，两种形态二选一。包名不等于命令名：只能 `npx -y @wemind/cli`。

## 先读什么

1. 本文。
2. [`docs/ai/README.md`](docs/ai/README.md)：数据流、内置 agent、默认参数；术语查 [`术语表.md`](docs/ai/术语表.md)，找代码看 [`代码地图.md`](docs/ai/代码地图.md)，硬约束看 [`硬约束.md`](docs/ai/硬约束.md)。
3. [`docs/ai/已知坑.md`](docs/ai/已知坑.md)：改到对应模块前查。

按需看 [`docs/repowiki/02`](docs/repowiki/02-系统架构.md)（架构）、[`05 §5.1`](docs/repowiki/05-daemon.md)（模块）、[`10 §10.9`](docs/repowiki/10-部署与运维.md)（排障）、[`11`](docs/repowiki/11-开发指南.md)（验收）；不要一上来通读 `docs/repowiki/`。

## 目录（只列顶层）

`packages/wechat-daemon/src/`：`daemon/boot/index.ts` 启动装配、`daemon/loops/` 三个循环、`daemon/turn/` 回合；`daemon/` 路由、媒体与 `task-delegation.ts`；`control-mcp/` 本地控制 MCP 的 server/client/shared；`acp/` 大脑与协议；`agents/` 定义与配置；`tasks/` 任务与进程池；`sessions/` 会话；`cli/` 命令；`ipc/` 控制桥；`shared/` 工具。
`apps/tui/`：Go 写的本机 TUI；`apps/web/`：Web 管理界面（暂停）；`packages/tui/`：TUI 全局分发的元包；`packages/ui-contract/`：本地 UI API 的 OpenAPI 契约与生成类型。
`scripts/`：构建、检查、发布与文档守卫。`docs/`：索引见 [`docs/README.md`](docs/README.md)。

## 常用命令

```powershell
npm run build / test / lint / format:check
npm run verify                                  # 提交前必跑，CI 同口径
npx tsx packages/wechat-daemon/src/cli.ts <命令>  # 从源码跑 CLI
wemind rebuild                                  # 源码运行中应用最新代码：隔离构建→延迟替换→启动校验/回滚
wemind upgrade                                  # npm 全局安装版升级：先排期，再停服务、安装并校验/回滚
wemind login|list|start|stop|log|brain|agent|task ...  # 常用子命令
wemind control-mcp proxy|print-config|install|remove|status|instructions  # 本机控制 MCP
```

完整命令表见 [`docs/使用指南/命令参考.md`](docs/使用指南/命令参考.md)。

## 硬约束

改代码前必须遵守。完整说明、边界和测试见 [`docs/ai/硬约束.md`](docs/ai/硬约束.md)；这里只列规则。UI 客户端（TUI/Web）的数据访问见该文件第 22 条：daemon 持有的数据一律走本地 UI API，本地只存非权威偏好。

1. **单实例收消息**：同一个 bot token 只能有一个程序长轮询，MCP 和 daemon 二选一。daemon 启动查 `daemon.pid` 和进程身份，查不清就拒绝启动。托管的 MCP 集永远排除微信 MCP，按名字和定义（command/args/url/env）判；agent 原生配置里有微信 MCP 只告警。
2. **能力以 agent 定义为准**：图片、会话恢复、MCP 投递写在 `agents/definitions/*.json` 或 `~/.wemind/.agents/<name>.json`；运行时不解析 `initialize` 回包，只有 `agent probe --deep` 读。adapter 只补文件格式、启动前准备、引擎差异等，不能接管会话恢复、回合、权限应答或安全名单。
3. **先用 agent 自己的能力**：模型、MCP、权限、会话、技能优先用 agent 自己的配置和接口；没有开关才写适配，并在注释里写清补的是哪个缺口。
4. **反向请求只有一个应答器**：大脑、worker、`brain check`、`agent probe` 都走 `acp/protocol/acp-reverse.ts`；权限默认自动放行（`WEMIND_ACP_AUTO_ALLOW=0` 关闭），其它方法回 `-32601`。
5. **连接级错误要重建进程**：`applyAcpModel()` 只吞 agent 明确回的、带数字 `code` 的 JSON-RPC 错误；超时、进程重置、写入失败抛给上层，大脑 `reset()`、worker `kill()`。`applyAcpSessionMode()` 失败只记日志。
6. **会话指针**：只看 `brain-sessions.json` / `worker-sessions.json`；先写盘成功再改内存。`session-registry.json` 只展示，写失败只记日志。恢复会话接不上就报错，不偷偷新建。进程池取用/回收见 `tasks/worker-pool.ts`。
7. **direct 不写 agent 配置**：默认 `homeMode=direct`，daemon 运行期不写 agent 文件；只有用户显式 `wemind config agent set|unset|edit` 才改，`set`/`unset` 备份，`edit` 不备份。`managed` 才生成按账号隔离的 `brain-home`/`worker-home`。MCP 读写入口走 `McpAdapter`，不要在核心文件按 agent 名或格式加分支。给 `mcpDelivery: "config"` 的 Agent 装控制 MCP 也遵守这条：`managed` 自动写副本，`direct` 只接受用户显式 `wemind control-mcp install --agent <name>`。
8. **微信连发额度**：约 10 条，所有可见消息共用，最后一条留给最终答案。5 秒内答完只发答案；5 秒发「收到」；15 秒发第二条；工具耗时 10 秒以上才补「完成」。结构化 item 默认关闭。
9. **消息 ID 是 uint64 字符串**：不要 `Number(id)` 或 `a > b`；解析用 `parseJsonWithLosslessIds()`，比较、取最大、去重用 `compareMessageIds` / `maxMessageId` / `rememberMessageId`。
10. **收发文件和图片**：入站文件/视频/无转写语音存 `media/inbound/`，prompt 给绝对路径；有转写语音当文字。出站文件和视频只认 `[附件]`/`[文件]`/`[视频]`，图片认 `![]()` 和裸 URL；代码块里的不算。读文件前查 UNC、NTFS 数据流、敏感名单、25MB，图片 10MB 且不能用「允许敏感文件」放行；敏感名单在 `attachments.ts`，内置定义的 `credentialFiles`/`identityFiles` 要同步。
11. **起子进程用 `spawnAgent()`**：不要直接 `spawn(..., { shell: true })`。Windows 的 `.cmd`/`.bat` 经 shell，参数逐个加引号，并设 `NoDefaultCurrentDirectoryInExePath=1`；PowerShell 用 `resolvePowerShell()`；进程身份 `ours/other/unknown`，`unknown` 不能当 `other`。
12. **控制桥只收 agent 名和纯数据**：没有 `bin/args/shell`；请求 id 只允许 `[A-Za-z0-9._-]`；配置键路径拒绝 `__proto__`、`constructor`、`prototype`。
13. **账号数据隔离**：每个账号在 `<根>/<key>/`（默认 `~/.wemind`），会话、任务、overlay、工作区、媒体不跨账号；`<根>/.agents/` 是整机共享。启动器经 `launcherEnv()` 丢弃 `WECHAT_DATA_DIR`；开机自启只跑 `start` 或 `daemon`，systemd/launchd 跑 `wemind daemon`。
14. **core 是 JIT 源码包**：入口指向 `src/index.ts`，没有构建步骤和 `dist/`，不要加回去。两个发布包 `noEmit: true`，tsdown 内联 core（`alwaysBundle` + `failOnWarn`）；`prepack-guard` 拒绝 `@wemind/*` 裸 import；sourcemap 用 `describeError()` 映射回 `.ts`。
15. **两个输出出口**：运行日志用 `createLogger(scope)` 写 stderr，前缀/级别由 logger 生成；CLI 结果用 `print()` 写 stdout。MCP 的 stdout 是 JSON-RPC 通道，不能写日志。
16. **密钥不进代码和 agent 定义**：由 daemon 的进程环境提供。
17. **运行时与发布**：只支持 Node ≥ 24.11；Bun 只验证过能启动，不对外承诺。判断运行时看 `process.versions.bun`。`@wemind/cli` 版本以 `packages/wechat-daemon/package.json` 为准，`package-lock.json` 同步；不要给 `@wemind/cli` 加第二个 bin。
18. **重启用不在被停那条链上的进程**：`wemind restart` 杀 wrapper / daemon / brain / worker 整条链。重启**别的账号**可以；**不能用自己的子孙进程重启自己**——`taskkill /T` 覆盖整棵子树，Windows 的 `detached` 只换控制台不换父进程，能不能活看竞态。要重启自己所在的账号用 `wemind restart --detach [--delay 秒]`：它登记一条一次性计划任务（Linux 用 `systemd-run` 瞬时单元）由系统在 30 秒后执行 `wemind restart`，整条链（含 wrapper）都换掉，跑完自动删任务。**这一点 Agent 自己就能做，不必先问人**；唯一禁止的是在树内直接 `stop`/`start` 自己（会被 `/T` 连带杀掉、没人再拉起）。命令分工：`start` 只启动（已在跑只提示），`stop` 只停止，`restart` 先停整链再起；三条命令**不带参数都 = 全部账号**（多号分两次起会各跑一套旧代码）。
19. **应用最新代码用安全更新，不直接覆盖运行中的 `dist`、不停自己**：源码运行中用 `wemind rebuild`（隔离构建到 `.dist.next`，由独立编排器延迟停服替换并启动校验，失败按阶段回滚）；npm 全局安装版升级用 `wemind upgrade`；不要直接跑 `npm run build` 或其它构建命令写 `dist`，也不要手工 `kill` / `stop` 当前账号来应用更新。`npm run build` 检测到 daemon 正从该仓库 `dist` 运行时会拒绝写 `dist`（只在确认安全的手工构建时才可设 `WEMIND_ALLOW_LIVE_BUILD=1`），这是兜底拦截，不是更新流程；状态和失败排查用 `wemind update-status`。

## 改代码的流程

1. 在 [`docs/ai/代码地图.md`](docs/ai/代码地图.md) 找入口，读代码，再查 [`docs/ai/已知坑.md`](docs/ai/已知坑.md)。
2. 同一个提交里完成：代码、测试（正常 + 失败）、受影响的文档。
3. 用户行为、命令、参数、环境变量、数据文件变了：同步用户文档和 `docs/repowiki/`；新增环境变量或命令跑 `npm run docs:tables`；新增/移动文档同步 `docs/README.md` 和 `llms.txt`。用户能感知的功能新增、修改或删除，还要同步 `docs/功能手册/功能清单.md` 和对应章节，并更新章首的“最后核对”日期。
4. 只有硬约束本身变了才改本文件；坑写进 `docs/ai/已知坑.md`；变更记录写进 `docs/发布与变更记录/CHANGELOG.md`。
5. 提交前跑 `npm run verify`；`npm install` 会启用 `.githooks/pre-commit`，它只跑快速检查。
6. 并行开发用 git worktree，放仓库根的 `.worktrees/<分支名>/`；合并或放弃后先清掉 worktree 里的 `node_modules`/`dist` 等忽略产物（Windows 先用 `cmd /c rmdir /s /q node_modules` 处理 junction），再 `git worktree remove --force`，最后 `git worktree prune` 并删分支；不要只删目录不 prune。
7. 回合相关的共享行为（入站装配、引用、附件、出站发送与回执、聊天记录、回合进度与收尾）统一改公共回合内核（`daemon/turn/`）；brain 与 worker 只保留适配层。新增或修改这类行为时，必须同时补 brain 与 worker 的对照测试，不能只在某一条调用链上打补丁。

## 写作约定

完整规则见 [`docs/ai/写作约定.md`](docs/ai/写作约定.md)。最常用的：

- 代码注释用中文，解释「为什么」；一段一行，不按列宽手工折行。
- 微信回执、CLI 提示等用户文案用日常口语，不用内部术语；改文案同步改测试里的断言。
- 文档写当前行为，不写「以前怎样」；历史放 CHANGELOG 或 git 历史。
- 不要引用本文的条目编号；按条目名引用，或直接写理由。

## 文档索引

[`docs/README.md`](docs/README.md) 是全库索引；[`llms.txt`](llms.txt) 是机器可读索引。
