# Agent 自助接入：guide 与 verify 设计与实现

> 状态：已实现（2026-12-15，分支 `feat/agent-self-onboarding`）。
> 关联：`docs/使用指南/05-换大脑与接入新-Agent.md`、`docs/功能手册/12-自定义-Agent.md`、`docs/接入方案/接入其它-ACP-Agent.md`。

## 1. 背景与目标

新装的 Agent（首个实例：oi）在接入 WeMind 时暴露了三类问题：

1. **第一任大脑没有入口**：新 Agent 不知道从哪开始。`~/.wemind` 没有入口文档；给大脑的系统提示 `BRAIN_SYSTEM_HINT` 只在**已经接上之后**首轮注入；`agent spec` 的命令写死 `wemind`，源码运行（`node dist/cli.js`）或不在 PATH 时第一步就断。
2. **没有一条「验到底」的命令**：`brain switch` 成功只代表握手成功，不代表第一次真实对话能过（免审批 `sessionMode`、MCP 投递、图片、`contextKept`）。第一句话卡住时，错误要到用户那里才暴露。
3. **说明书不在本机**：规格在 `agent spec`，完整流程只在仓库文档里。

目标：**用户安装 WeMind 后，给 Agent 发一句（由 WeMind 提供）话，Agent 就能从零把接入做到验证通过**，且不改 WeMind 源码。

非目标：

- 不自动替用户切换大脑；只有用户明确说「把你自己接成大脑」时，Agent 才能执行 `verify --switch`。
- 不新增 `~/.wemind/AGENT.md`（用户已否决：维护麻烦、可被篡改）。入口由 CLI 输出承担。
- 不改内置 agent 适配层；不改微信侧交互协议。

## 2. 命令面

### 2.1 `wemind agent guide [--json] [--message]`

输出本机 agent 自助接入指南。正文里所有示例命令按**本机实际调用方式**回显前缀：

- 从 PATH 调用（`wemind`）→ 示例就是 `wemind …`
- 源码运行（`node D:\...\dist\cli.js`）→ 示例是 `node "D:\...\dist\cli.js" …`

实现：`cli/cli-invocation.ts` 新增 `cliCommand()`（默认从 `process.argv[1]` 判断，`.js/.mjs/.cjs` → `node "<abs>"`），可传入覆盖值供测试与 MCP 侧使用。

指南结构（`--json` 时同内容结构化）：

1. 目标与边界（不改源码、只加一份定义）
2. 第 0 步 看状态：`list`，确认 daemon、账号、默认账号
3. 第 1 步 读字段契约：`agent spec --json`（唯一事实来源，未知字段整份拒绝）
4. 第 2 步 探测入口拿草稿：`agent probe … --draft`
5. 第 3 步 补探针推不出的字段（`realHome`、`mcpFormat/mcpConfigFile`、`sessionMode`、`requiresBins`、`inheritDirs`、`notes`）
6. 第 4 步 安装与两步校验：写 `~/.wemind/.agents/<name>.json` 或 `agent add`；`check --schema` → `check`
7. 第 5 步 一条命令验到底：`agent verify <name>`；全绿后再 `agent verify <name> --switch`
8. 失败对照表（未知字段/文件名、initialize 超时看 args、握手过但第一句话卡住看 sessionMode、任务通道看 daemon.log 四行）
9. 完成后要向用户报告：切的是哪个账号、verify 结果、managed/凭据还缺什么
10. 一句话模板（末节，与 `--message` 相同）

`--message` 只输出那句话，便于直接复制：

> 本机装了 WeMind。运行 `{CLI} agent guide`，按里面把你自己接成 WeMind 的大脑，不要改 WeMind 源码；接完把 verify 结果和切的是哪个账号告诉我。

指南**不重复**完整字段表：只列必填与最常填错的十来行，其余指向 `agent spec`。

### 2.2 `wemind agent verify <name|文件.json> [--switch] [--deep] [--wait <秒>] [--timeout <毫秒>] [--key <账号>] [--json]`

依次做四步，每步单独报结果，失败即指出下一步该看哪里：

| 步骤         | 做什么                                                                                                             | 失败提示                                          |
| :----------- | :----------------------------------------------------------------------------------------------------------------- | :------------------------------------------------ |
| 1/4 定义有效 | `validateAgentDefinition`（schema）                                                                                | `check --schema` 报的字段/文件名问题              |
| 2/4 真机握手 | `checkAgent`（起进程 + initialize + session/new，`--deep` 透传）                                                   | 看 initialize 失败原因与 args 提示                |
| 3/4 任务通道 | 经 daemon `dispatch` 以 `--agent` 派一条「只回复 OK」，轮询 task-state 等首轮输出（`--wait` 默认 120s）            | 进程起不来/首轮超时；看 `task-list` 与 daemon.log |
| 4/4 日志核对 | 从派发前的文件偏移读 `daemon.log`，要求出现 `spawn <name> worker` → `initialized` → `session/new ok` → `prompt ok` | 缺哪一行就报哪一步                                |

- 第 3 步只在定义**已安装**时执行；传文件且未安装 → 停在 2/4，提示先 `agent add`。
- 第 3 步的测试任务结束后自动 `task-end`，不留在任务列表里（`--keep-task` 可保留）。
- `--switch` 语义：四步全绿后执行 `brain switch <name>`；输出会写明账号。**不能不带 `--switch` 自动切**。
- `--switch` 成功也会在第 4 步之后追加第 5 步「切换大脑」（`steps` 里 `id:5, ok:true/ false`，`total` 随之变 5，头改「全部完成」而不是「四步全过」）。
- `--json`：`{schemaVersion:1, ok, agent, key, steps:[{id, title, ok, detail, skipped?}]}`；`--switch` 的结果就是第 5 个 step。
- 退出码：整体全过才保持原值（0），任何一步红就是 1；`--wait`/`--timeout` 必须是大于 0 的数，否则立刻报错。

### 2.3 `wemind <命令> [子命令] --help|-h` 通用支持

`runManage` 入口拦截：命令链上任意位置出现 `--help`/`-h`（以及原有 `help`）时，打印**该命令的用法**并退出 0，不再走进子命令参数解析。

- `agent` → `AGENT_USAGE`；`log` → `LOG_USAGE`
- 其它命令：从 `helpText()` 中按命令名抽取对应条目（首 token 匹配），保底打印完整帮助
- 修复：`wemind brain --help` 不再报「未知参数」

### 2.4 大脑切换与账号回显

`brain switch`（含 `--worker`、`auto`）输出追加一行：

```
账号：<key>（<label>）· 默认账号 <key>（<label>）· 其它账号未改动
```

只在 CLI 层追加，daemon 侧文案不变（微信侧指令仍走桥）。

### 2.5 系统提示与 spec 的命令前缀

- `BRAIN_SYSTEM_HINT` 改为函数 `brainSystemHint(cli)`：接入入口改为 `{CLI} agent guide`（不再是 `agent spec`），保留「不要凭记忆猜字段」与「不要替用户自动切换」。
- `agent-spec.ts`：`agentSpecMarkdown(cli = "wemind")`、`COMMANDS` 由函数按前缀生成；流程步骤 4–5 增加 `agent verify`，并保留「不自动切换」。
- spec 的「自助接入流程」从五步改为：probe → 补字段 → check --schema → check → verify →（用户明确授权时）switch。

## 3. 探针稳定性（contextKept 抖动）

现状：恢复会话后只 `sleep(400)` 就发 prompt；回放未稳时算出的 `contextKept=false` 一票否决，造成假红。

改法（`acp/agent-probe.ts`）：

1. 恢复后等待回放稳定：轮询 `drainAcpReplay`/收帧静默（静默 ≥800ms 或上限 5s），不再固定 400ms。
2. `prompt2` 的 `contextKept` 判否时，等 1s 再补发一次同一问题，仍判否才记 false。
3. 三态化输出：`contextKept: true | false | null`（null = 未测/两次都不稳），`null` 不再让整份结果转红；文案写明「上下文保持未确认，不代表失败」。
4. 保持 `agent check` 的 fail-closed：只有 `contextKept === false`（两次都答错）才影响 `ok`。

## 4. 控制 MCP 的 agent 工具（只读）

在 `control-mcp/server/tools.ts` 注册：

| 工具                 | 作用                                                      |
| :------------------- | :-------------------------------------------------------- |
| `wemind_agent_guide` | 返回本机接入指南（同 `agent guide`），含命令前缀          |
| `wemind_agent_spec`  | 返回字段表（markdown 或 `--json` 结构）                   |
| `wemind_agent_list`  | 定义来源、可用性、探测记录                                |
| `wemind_agent_check` | 只做 schema 校验与定义摘要（不 spawn，避免 MCP 调用卡住） |

**不提供** `add`/`switch`：写盘与换脑仍由 CLI 执行（调用方有 shell），避免 LLM 工具直接改本机定义或切大脑。指南文本会明确写这一边界。

## 5. UI API 目录

- 新增 `GET /api/v1`（及 `/api/v1/`）：返回 `{apiVersion, routes:[{method, path, description}]}`，覆盖 health/overview/tasks/logs/tui-theme/config/chat。
- 路由表 `UI_API_ROUTES` 与 `routeApi` 共用一份，避免目录与实现漂移。
- 已知路径但方法不支持时返回 405 且带 `Allow` 头（当前一律 404）。

## 6. 文档修正

- `docs/功能手册/12-自定义-Agent.md`：两处「定义放好后要 `config reload` 或重启」改为「daemon 按定义目录指纹自动重读，下一次解析即生效；`config reload` 只用于清除缓存/异常场景」。
- `docs/使用指南/05-换大脑与接入新-Agent.md`「接入一个没内置的 agent」：加 `agent guide` 入口、`agent verify` 步骤与一句话模板。
- 本设计文档 + `helpText()` 增加 `agent guide`/`agent verify` 两行。

## 7. 测试

单元/集成（vitest）：

- `cli/cli-invocation.test.ts`：PATH 与 node 两种前缀、含空格路径加引号。
- `agents/agent-guide.test.ts`：guide 文本含本机前缀、`--message` 只有一句、`--json` 结构、不出现未替换的 `wemind` 硬编码。
- `cli/subcommands/cli-agent-verify.test.ts`（mock 握手/任务/日志）：四步全绿、schema 失败、握手失败、任务超时、日志缺行、未安装只到 2/4、`--switch` 调用顺序、测试任务自动 end。
- `acp/agent-probe`：contextKept 三态、抖动重试后不红。
- `ui-api/server.test.ts`：目录覆盖全部已实现路由、405 + Allow、非法百分号编码 400。
- `control-mcp/server/server.test.ts`：四个只读工具存在、check 不 spawn。
- `cli/manage.test.ts`：`brain --help`、`agent probe --help` 退出 0 且打印用法。

验收：

- `npm run verify:code`、`npm run verify:docs`。
- 独立数据目录（`WECHAT_DATA_DIR` 指向临时目录）从零演练：probe → check → add → verify（不切）；再故意写坏定义，确认 verify 定位到 1/4。
- 不碰现网账号大脑；真机切换需用户另行授权。

## 8. 风险与取舍

- `agent verify` 第 3 步会真实起 agent 并花一次 prompt 的钱；默认提示语明确告知。
- 日志四行核对依赖 INFO 日志级别与 daemon.log 未被轮转；读取失败时第 4 步记为「跳过」而不是失败（第 3 步已有真实回复），并在输出里说明。
- 指南随版本演进可能与实现漂移：指南里的命令与字段由 `agentSpecJson()` 与 CLI 实际 usage 常量的测试交叉约束（测试断言 guide 中的每个命令片段都能在帮助文本中找到）。
