# 接入其它 AI Agent（ACP 配置指南）

> **最后核对**：2026-11-17 ｜ **状态**：内置 10 个预设——kiro/opencode/deepseek/qoder/cline 已实测，**gemini 已探针级实测 + 真机 E2E（0.66.0，2026-11-01）**、**claude-code 已实测（探针级 + 真机微信单轮 E2E）**、**codex 已实测（探针级 + 真机 E2E）**、**pi 已探针级实测 + 真机 E2E（2026-11-01）**、**Copilot CLI 已探针级实测 + 真机 E2E（1.0.108，Windows，2026-11-15）**。P2 起支持用户自助接入：`wemind agent spec` + `probe --draft` + `agent check`，本机定义无需 WeMind 发版。默认 `homeMode=direct`：WeMind 在 daemon 启动/运行期不自动写 Agent 配置（显式 `wemind config agent ...` 例外），Agent 完全使用真实配置/技能/记忆/会话库；`managed` 才是账号副本。
>
> 本文说明如何把 WeMind daemon 的「大脑」从默认的 `auto` 换成另一个 ACP agent（默认 `auto` 按 `opencode → cline → qoder → gemini → deepseek → kiro` 探测已安装者，kiro 排最后）。**多数原生 ACP agent 可以零代码接入；但 ACP 不是完全统一的能力集**——缺 `session/load`、会发反向请求、没有 activity 帧或图片能力不同，都需要协议层适配（见 §9）。
>
> 只想查“这台机器能选哪些 AI、怎么换”：看[功能手册 11](../功能手册/11-AI-大脑与-Agent.md)；想自己接一个新 Agent 的逐步说明：看[功能手册 12](../功能手册/12-自定义-Agent.md)。本文保留完整的接入与实测细节。

---

## 0. 一句话版本（先看这段，30 秒判断能不能接）

> WeMind 的大脑必须是一个**可启动的命令行程序**（executable CLI：daemon 以子进程方式运行它，spawn as a child process），并且**实现 ACP 协议**（implements the ACP protocol：原生实现 built-in，或经由 **ACP 适配器** adapter 桥接 bridged），通过**标准输入输出**（stdin/stdout，即 stdio）交换 **JSON-RPC** 帧；其 ACP 实现至少要支持 `initialize`、`session/new`，以及能**流式**（streaming）回包的 `session/prompt`。`session/load`、`session/resume`、**图片输入**（image input）、**MCP 传输**（MCP transport）、**反向请求**（reverse request）这些是**可降级项**（optional / degradable capabilities），按**agent 配置字段**（preset fields）逐项适配。
>
> 反过来说：**没有 CLI 入口的裸 HTTP API**（bare HTTP API，如 OpenAI / Anthropic / Ollama）目前接不了——那需要抽象 `Brain` 接口（`Brain` interface abstraction）并另写一个 HTTP 实现（见 §9）。

拆成可判断的四个必要条件（four prerequisites）：

| #   | 条件                                                                                                              | 怎么判断                                                                                                                                                                          | 不满足怎么办                                                               |
| --- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 1   | 有**可执行入口**（executable entry point：CLI 或可被 `spawn` 的程序）                                             | 终端里能直接跑起来                                                                                                                                                                | 没有进程可启动 → 只能走 §9 的「第二档：裸 API 适配器」（未实现）           |
| 2   | **实现 ACP**（implements ACP），或有 **ACP 适配器**（ACP adapter）                                                | 官方文档的 ACP / 「agent client protocol」章节；或社区适配器项目                                                                                                                  | 有 CLI 但无 ACP → 找/写适配器（如 `claude-agent-acp`、`codex-acp`）；见 §5 |
| 3   | ACP 实现覆盖**最小方法集**（minimal method set）                                                                  | 跑 `wemind agent probe <bin> ...` 看 `initialize` + `session/new`；`wemind agent check <文件>` 做真实握手；旧 [`scripts/acp-probe.mjs`](../../scripts/acp-probe.mjs) 仍是兼容薄壳 | `session/new` 或流式 `session/update` 缺失 → 不可用，放弃                  |
| 4   | 能**完成自身认证**（agent's own authentication）并在 daemon 环境里可解析（resolvable on PATH / by absolute path） | 二进制在 `PATH` 上（或 `--bin` 给绝对路径）、模型/登录态已就绪                                                                                                                    | 配 `--bin` 绝对路径、`homeEnvVar`、凭据同步；见 §7 平台注意                |

> 「支持 ACP」这四个字**不足以**说明可用：同一**协议**（protocol）的不同**实现**（implementation），能力差别很大。第 3 项才是真正决定能不能接入的那一步。
>
> **术语约定**：本文一律用「**实现/支持 ACP**」——ACP 是协议（规范），实现才是一个程序；其它术语见 [`docs/ai/术语表.md`](../ai/术语表.md)。

---

## 1. 工作原理

WeMind 的 daemon 把一个 agent CLI 当作常驻「大脑」：用 `child_process.spawn()` 把它**启动为子进程**，再通过 **ACP（Agent Client Protocol，JSON-RPC 2.0 over 标准输入输出，每行一个 JSON 消息）** 与它通信。ACP 由 Zed 提出，kiro-cli、Gemini CLI、opencode、DeepSeek Harness 等都已实现。

daemon 使用 ACP 的一个**最小方法集**，但不同 agent 的可用能力不同：

- `initialize` —— 握手；返回 `agentCapabilities`（是否支持 load/resume、image、MCP）；**WeMind 当前不解析该回包**：image / restore / `acpMcpServers` / `mcpDelivery` 等能力全部来自 `brain-agents.ts` 的预设字段，不要误读为自动适配；
- `session/new` —— 新建会话；
- `session/load` —— 按 sessionId 恢复会话（**不是所有 agent 都实现**）；
- `session/resume` —— 部分 agent（如 DSH）用它恢复持久会话；
- `session/prompt` —— 发一轮提问；
- `session/update`（通知）—— 流式回包：`agent_message_chunk`（正文）、`tool_call`/`tool_call_update`（工具进度）等；
- `session/request_permission`（反向请求）—— agent 向 client 发请求；不应答会挂起。

因此「接入一个新 agent」主要是告诉 WeMind **怎么把它以 ACP 模式启动起来**；协议层能复用，但**能力差异要按 agent 补**（见 §9）。

相关代码：

- `packages/wechat-daemon/src/agents/definitions/*.json` —— 内置 agent 定义（本文主角的数据）；
- `packages/wechat-daemon/src/agents/agent-registry.ts` —— 静态加载定义、展开 `~`、校验并挂代码 hook；
- `packages/wechat-daemon/src/agents/brain-agents.ts` —— 预设解析/探测逻辑；
- `packages/wechat-daemon/src/acp/brain-acp.ts` —— ACP 客户端（协议层；缺 load/反向请求时需要改）；
- `packages/wechat-daemon/src/tasks/worker-acp.ts` —— worker 的 ACP 客户端；协议层（帧分类、超时、模型与模式、回放静默）brain 与 worker 共用 `acp/protocol/acp-connection.ts`，只有进程生命周期与会话持久化各自实现。

---

## 2. 接入一个 agent 需要确认的 4 件事

| #   | 信息                   | 说明                                                                                                                               | kiro 的取值                       |
| --- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| 1   | **二进制名/路径**      | 可执行文件名（在 PATH 上）或绝对路径                                                                                               | `kiro-cli`（Win：`kiro-cli.exe`） |
| 2   | **ACP 启动参数**       | 让该 CLI 进入「ACP server over stdio」模式的命令行参数                                                                             | `acp --trust-all-tools`           |
| 3   | **配置目录环境变量名** | 该 agent 读取其配置/数据目录的环境变量名；WeMind 仅在 `managed` 把它指向账号副本，用于 MCP 挂载与隔离；`direct` 不注入。没有就留空 | `KIRO_HOME`                       |
| 4   | **ACP 兼容性**         | 该 CLI 是否实现了 ACP 的最小方法集；**还要看** `initialize.agentCapabilities` 的 `load/resume/image/mcp` 与是否会发反向请求        | 是                                |

> 第 1、2 项几乎所有 agent 都有；第 3 项各家差异较大（见 §6 配置来源与 MCP 策略）；第 4 项是前提——不支持 ACP 的 agent 走不了这条路，得用「第二档：裸 LLM API 适配器」（尚未实现，见 §9）。
>
> **不要只看「支持 ACP」四个字**：`session/load`、图片、MCP 传输、权限请求都可能不同。接入前先跑 `wemind agent probe <bin> ...`，把 `initialize` 能力与一次 prompt 的 `session/update` 类型记录下来；旧的 `scripts/acp-probe.mjs` 只是把它转给 CLI。

---

## 3. 配置方式 A：选大脑（推荐写入磁盘持久；环境变量为一次性覆盖）

**选择存在「账号级配置文件」里**（`<数据目录>/brain.json`），任何入口重启都能复现；`wemind brain` 是切换它的正门：

| 命令                                                                                                                                             | 作用                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wemind brain [<key\|label>]`                                                                                                                    | 查看：配置、生效值、来源、二进制是否可用                                                                                                                                                                                                                                                                                                |
| `wemind brain set <agent 名\|auto> [--bin X] [--args "…"] [--extra-args "…"] [--shell\|--no-shell] [--model X\|auto] [--restart] [<key\|label>]` | 写入 brain.json；daemon 在跑且认控制桥时，**只给 agent 名**会当场热切换（成功才写入磁盘，失败不改 brain.json）；带 `--bin`/`--args`/`--extra-args`/`--shell`/`--model` 不能由它当场应用（控制桥只认 agent 名）——重启后生效，或（除 `--shell` 外）随后 `wemind brain switch <同名 agent>` 当场应用；`--restart` 顺带重启 daemon 立即生效 |
| `wemind brain unset [<key\|label>]`                                                                                                              | 删除 brain.json，回退到自动探测/默认                                                                                                                                                                                                                                                                                                    |
| `wemind brain check [<key\|label>]`                                                                                                              | 真起一个进程跑 ACP 握手（`initialize` + `session/new`；预设带 `sessionMode` 时再补一次 `session/set_mode`，失败只写进结论不判整体失败），验证「不仅找得到、而且能实现 ACP」                                                                                                                                                             |

```powershell
wemind brain set opencode --restart    # 切到 OpenCode 并立即重启 daemon
wemind brain                            # 查看当前大脑
wemind brain check                      # 真机自检（真实 ACP 握手）
```

`brain.json` 形如（`bin` / `args` / `shell` / `homeEnvVar` 可选，用于**覆盖该 agent**的启动细节）：

```json
{ "agent": "opencode" }
```

> `--bin` / `--args` 只覆盖**已知 agent**的启动细节（例如把 `opencode` agent 指向绝对路径的 `opencode.exe`）。
> 全新 agent 请先按 §4 加一条 agent——agent 携带副本/MCP 约定，光有二进制不足以接进来。

### 3.1 选择优先级（`resolveAgent()`）

```
agent：  WEMIND_BRAIN(env)  >  brain.json 的 agent  >  auto（自动探测）
参数：   WEMIND_BRAIN_ARGS（整段替换）  >  brain.json 的 args  >  presets[agent 名].args  >  预设 args
追加：   WEMIND_BRAIN_EXTRA_ARGS  >  brain.json 的 extraArgs  >  presets[agent 名].extraArgs（拼在「参数」结果之后）
```

- **`auto`（未配置时的默认）**：按 `opencode → cline → qoder → gemini → deepseek → kiro` 取第一个**二进制在 PATH 上可解析**的 agent；适配器类（`claude-code`/`codex`/`pi`）不参与（独立安装、各有认证，误选中会让「装了但没登录」的机器静默换脑；显式选用更安全）。
- 一个都没装 → daemon **启动即失败并说人话**（不再「跑起来、第一条消息才炸」），提示安装或 `wemind brain set`。

### 3.2 环境变量（一次性覆盖，优先级最高）

临时试别的 agent 用它；**别写进 profile**。那等于把隐式默认换成另一个值固定死，换个入口重启仍会变。给 daemon 进程设这些变量，优先级高于 brain.json 与内置默认值：

| 环境变量                    | 作用                                                                                                                                                                                                                                          | 默认                                                                                                         |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `WEMIND_BRAIN`              | 选用哪个 agent（见 §5），如 `kiro` / `opencode` / `auto`                                                                                                                                                                                      | `auto`（自动探测）                                                                                           |
| `WEMIND_BRAIN_BIN`          | 覆盖二进制（绝对路径或 PATH 上的名字）                                                                                                                                                                                                        | 默认自动在 PATH 解析                                                                                         |
| `WEMIND_BRAIN_ARGS`         | 覆盖 ACP 启动参数（**空格分隔、整段替换**）                                                                                                                                                                                                   | 内置默认值                                                                                                   |
| `WEMIND_BRAIN_EXTRA_ARGS`   | 追加 ACP 启动参数（**空格分隔**，拼在预设/覆盖参数之后；只加开关时用它，不会漏掉 `acp`）                                                                                                                                                      | 无                                                                                                           |
| `WEMIND_ACP_SESSION_MODE`   | 覆盖/关闭预设的 `sessionMode`：`0`/`false`/`off`/`no` 关闭 `session/set_mode`，其它非空值 = 该 modeId（影响 claude-code / codex 的免审批）                                                                                                    | 用预设值                                                                                                     |
| `WEMIND_BRAIN_HOME_ENV`     | 覆盖「配置目录环境变量名」（仅 managed 指向账号副本）                                                                                                                                                                                         | 内置默认值                                                                                                   |
| `WEMIND_BRAIN_SHELL`        | 是否经 shell 启动（`1`/`true` 开）；npx/`.cmd`/`.bat` 类适配器在 Windows 需要                                                                                                                                                                 | 所选 agent 定义的 `shell`（10 个内置定义里 8 个是 `true`，仅 kiro / qoder 为 `false`）；不是全局默认 `false` |
| `WEMIND_BRAIN_INHERIT`      | 是否继承真实配置目录的记忆/规则/技能（见 §6.5）                                                                                                                                                                                               | `1`（开）                                                                                                    |
| `WEMIND_BRAIN_REAL_HOME`    | 覆盖真实配置目录（managed 继承与配置指纹的来源）                                                                                                                                                                                              | 配置里的 `realHome`                                                                                          |
| `WEMIND_BRAIN_INHERIT_DIRS` | 覆盖继承的子目录清单（逗号/空格分隔）                                                                                                                                                                                                         | 配置里的 `inheritDirs`                                                                                       |
| `WEMIND_MCP_CATALOG`        | 覆盖可选 MCP 的来源文件路径（默认取该 agent 真实配置目录下的 `catalogFile`：kiro `settings/mcp.json`、opencode `opencode.json`、qoder `settings.json`、cline `data/settings/cline_mcp_settings.json`、gemini `settings.json`、pi `mcp.json`） | `<realHome>/<catalogFile>`                                                                                   |
| `KIRO_CLI_BIN`              | 旧的 kiro 专用二进制覆盖（仅 `kiro` agent、且未设 `WEMIND_BRAIN_BIN` 时生效）                                                                                                                                                                 | —                                                                                                            |

解析优先级（`resolveAgent()`）：

```
二进制：WEMIND_BRAIN_BIN  >  (kiro agent 时) KIRO_CLI_BIN  >  brain.json 的 bin  >  PATH 查找  >  agent 裸名
参数：  WEMIND_BRAIN_ARGS（空格切分）  >  brain.json 的 args  >  agent args
追加：  WEMIND_BRAIN_EXTRA_ARGS（空格切分）  >  brain.json 的 extraArgs  >  （拼在上面结果之后）
目录变量：WEMIND_BRAIN_HOME_ENV  >  brain.json 的 homeEnvVar  >  agent homeEnvVar
```

### 例子

完全用环境变量接入一个假想的 `acme-agent`（它用 `acme-agent serve --acp` 进入 ACP，配置目录环境变量是 `ACME_HOME`）：

```powershell
$env:WEMIND_BRAIN_BIN      = "acme-agent"
$env:WEMIND_BRAIN_ARGS     = "serve --acp"
$env:WEMIND_BRAIN_HOME_ENV = "ACME_HOME"
# 然后照常启动 daemon
```

> 这些变量需要对 **daemon 进程**生效。若用 `scripts/run-daemon.ps1` / `run-all-daemons.ps1` 启动，请在脚本里或计划任务的环境中设置（注意：多账号用 `Start-Process -Environment` 显式传，靠 `$env:` 继承不可靠）。

---

## 4. 配置方式 B：定义文件（用户本机 / 内置开发）

### 4.1 本机定义（用户自助，无需改代码或发版）

只给自己这台机器接入一个新 agent 时，把定义写到 `~/.wemind/.agents/<name>.json`（`WEMIND_HOME` 改根目录；`WEMIND_AGENTS_DIR` 可单独覆盖这个目录）。文件名必须与定义里的 `name` 完全一致（小写字母/数字开头，后接小写字母、数字、`.`、`_`、`-`）：

```json
{
  "schemaVersion": 1,
  "name": "acme",
  "bin": "acme-agent",
  "binWin": "acme-agent.exe",
  "args": ["serve", "--acp"],
  "homeEnvVar": "ACME_HOME",
  "notes": ["没有就删掉 homeEnvVar；实测结论与踩坑写在这里（JSON 没有注释）"]
}
```

合并与覆盖：

- **优先级**：内置 < 本机定义 < `brain.json` 的字段覆盖 < 一次性环境变量。
- **同名是整条替换，不做字段合并**：本机的 `kiro.json` 会完全替换内置 `kiro`，没写的字段回到默认值，不会继承内置值。只想改几个启动字段，用 `wemind brain set <名> --bin/--args/--extra-args/--model`。
- **坏定义 fail-closed**：JSON 语法、未知字段、类型、`schemaVersion`、文件名与 `name` 不一致、`name: "auto"` 都会让这份定义不可用；它仍然按文件名遮住同名内置（不会静默回退到旧定义）。选择它时退出码 78，错误里给出文件与修法。
- **插件边界**：纯数据能表达时不需要 adapter；自定义 MCP 格式、凭据派生、启动前文件生成才写 `adapter`。模块可来自包名、绝对路径或相对路径，`apiVersion` 必须为 1；未知 hook、缺少方法或解析失败都会 fail-closed。`agent add` 安装定义包时会把相对路径的 adapter 复制到 `~/.wemind/.agents/adapters/<name>/`，运行期不联网拉取。

查看与校验（都无需重启 daemon）：

```powershell
wemind agent spec                       # 字段规格、自动/人工边界、正反例、JSON Schema
wemind agent list                       # 内置/本机来源、可用性、探测记录、损坏文件
wemind agent show acme --explain        # 最终生效值 + 每一层来源
wemind agent check acme --schema        # 只校验数据面，不启动进程
wemind agent check acme                 # 默认起进程做真实 ACP 握手
wemind agent check acme --deep          # 握手后再发一条真实 prompt
wemind agent add ./acme-agent-pack      # 复制安装定义包（可带相对路径 adapter）
wemind agent remove acme                # 只删本机/数据包层；同名内置恢复
wemind brain switch acme                # 建议先 check；daemon 在跑时热切换
```

新增/修改/删除定义后，daemon 在下一次解析或指令匹配时会按目录指纹自动重读（没有文件监听线程）；已经常驻的大脑进程不会自己换，需要 `wemind brain switch <名>` 或 `wemind config reload`。

#### 4.1.1 用户/agent 自助接入闭环（P2）

用户或当前大脑（包括 Test Agent 自己）按下面五步就能在本机接入，不需要等 WeMind 改代码或发版：

1. **读规格**：`wemind agent spec`。这份内容与 `wemind agent spec --json` 同源，列出每个字段的含义、必填性、获取位置，并明确区分：
   - `自动`：探针能填（`restore`、`acpMcpServers`、`mcpDelivery`、`sessionMode` 候选等）；
   - `--deep`：探针发真实回合才敢下结论（`images`、`replayOnLoad`、首帧耗时等）；
   - `人工`：探针推不出的领域知识（`realHome`、`configSubdir`、`mcpFormat`、`mcpConfigFile`、`catalogFile`、凭据/继承清单、`requiresBins`、启动参数等）。
2. **探测并产草稿**：`wemind agent probe <bin> --args <进入 ACP 的参数> --draft`。默认只做 `initialize` + `session/new` + load/resume，**不发真实 prompt**；默认用临时假 MCP 测 `session/new.mcpServers`，`--no-mcp-test` 可关闭。只有显式 `--deep` 才发真实 prompt（会产生费用，并可能把测试对话写进 agent 自己的会话历史）；`--image` / `--tool` 也必须配合 `--deep`。Windows 的 `.cmd/.bat` 自动经 shell；无扩展名的 wrapper 才需要显式 `--shell`。草稿只填协议层结论，`notes` 会列出仍需人工补的字段。
3. **补领域字段**：按 `agent spec` 的字段表补齐目录、文件格式、凭据与依赖；不要凭记忆猜字段——未知字段会整份拒绝（例如 `realhome` 不是 `realHome`）。
4. **先校验数据，再验真实握手**：把草稿保存到临时 `.json`，先跑 `wemind agent check <文件> --schema` 修 schema；再跑 `wemind agent check <文件>` 做真实 ACP 握手；需要验证完整回合时加 `--deep`。真实握手失败不会伪造成功，也不会替用户改 agent 配置。
5. **安装并选择**：用 `wemind agent add <包目录|package.json|定义.json>` 复制安装（也可手工保存为 `~/.wemind/.agents/<name>.json`，文件名必须与 `name` 完全一致），再运行 `wemind agent list` / `wemind agent show <name> --explain`，最后由用户明确要求时运行 `wemind brain switch <name>`。**不要自动切换大脑**；在微信里只需回一句「要切过去就说『切到 <name>』」。

**可依赖的边界**：

- 探针成功只代表**协议层可用**；`realHome` / MCP 文件格式 / 凭据 / 继承目录仍必须人工补，不能把「probe ok」当成「适配完成」。
- `session/new` 接受非空 `mcpServers` 只代表协议上没拒绝，**不代表 agent 真的加载了工具**；MCP 仍需按 §6 做真机验证。
- 定义写完**不会自动切换**；坏定义 fail-closed，不会静默回退同名内置。
- 外部 adapter 现在可以加载：CJS 立即生效，ESM 由 CLI/daemon 启动时预加载；修改插件后运行 `wemind config reload` 或重启 daemon。插件只补文件格式与 spawn 前准备，不能接管会话协议或反向请求。

兼容入口：旧的 `node scripts/acp-probe.mjs` 会转成 `wemind agent probe`，继续支持 `ACP_BIN` / `ACP_ARGS` / `ACP_HOME_ENV` / `ACP_HOME` 等变量，并默认带 `--deep` 保持旧脚本行为；`ACP_NO_PROMPT=1` 可改成只做协议探测。新脚本/文档应优先使用 `wemind agent ...`。

#### 4.1.2 定义包与插件分发

`wemind agent add <包目录|package.json|定义.json>` 是**复制安装**，不会在运行期联网拉取。包根可用三种声明方式：

```text
acme-agent-pack/
  package.json          # { "wemind": { "definition": "wemind-agent.json" } }
  wemind-agent.json     # 单定义（name 必须与文件名一致）
  adapter.cjs           # 可选；定义里写 "./adapter.cjs"
```

- 单定义：包根 `wemind-agent.json`，或 `package.json` 的 `wemind.definition`。
- 多定义：`package.json` 的 `wemind.definitions` 指向目录（默认 `agents/*.json`）。
- 共享 adapter：`package.json` 的 `wemind.adapter` 可指定一个相对路径模块；安装时会被复制到每个定义对应的 `adapters/<name>/` 并改写 `adapter.module`。
- 相对路径 adapter 必须是 `.js` / `.cjs` / `.mjs` 且自包含；若插件要引用同包的其它模块，推荐把适配器发布成 npm 包，在定义里直接写包名。

安装结果写入 `~/.wemind/.agents/`，来源记录在 `.sources.json`；`wemind agent list` 显示「数据包」。`wemind agent remove <name>` 只删这一层，同名内置定义会恢复。安装会先写盘再预加载 adapter；预加载失败会回滚本次写入，不留下半套定义。

### 4.2 内置定义（开发，随包发布）

内置 agent 是纯数据：在 `packages/wechat-daemon/src/agents/definitions/` 放一份 `<name>.json`（文件名必须与 `name` 相同）：

```json
{
  "schemaVersion": 1,
  "name": "acme",
  "bin": "acme-agent",
  "binWin": "acme-agent.exe",
  "args": ["serve", "--acp"],
  "homeEnvVar": "ACME_HOME",
  "notes": ["没有就删掉 homeEnvVar；实测结论与踩坑写在这里（JSON 没有注释）"]
}
```

`agent-registry.ts` 在构建期静态导入这些 JSON 并按 `agent-definition.ts` 的契约校验（未知字段、类型错误、版本不符都会直接失败）；`~` 在 `realHome` / `fallbackBinPaths` / `extraConfigFiles` 里展开为当前用户家目录。

写内置定义前先跑 `wemind agent spec`，再用 `wemind agent probe <bin> ... --draft` 产草稿；协议层结论写进定义字段，人工领域字段按 `agent spec` 的「去哪里找」逐项补。内置定义仍随包发布，但本机定义不需要发版。

> **不要因二进制存在就一律加入 `AUTO_PROBE_ORDER`**：`claude-code` / `codex` / `pi` 是适配器，`copilot` 虽是原生 ACP，但二进制存在都不代表运行账号已登录；这四者均显式选用，避免「装了但没登录」的机器静默换脑。其它原生 ACP 按实际启动条件与耗时决定是否加入。

然后构建并选用（推荐写入磁盘持久）：

```powershell
npm run build
wemind brain set acme --restart          # 写入 brain.json 并重启 daemon
# 或一次性覆盖（仅对本次启动的 daemon 生效）：$env:WEMIND_BRAIN = "acme"
```

#### 4.2.1 先跑探针，再决定写哪些字段

用 `wemind agent probe <bin> --args … --deep` 真起一个进程（`--image` 测带图 prompt，`--mcp '<JSON>'` 测 ACP 传入的 mcpServers，`--tool` 测工具调用是否触发权限请求，`--hard-kill` 测强杀后能否恢复），回答 6 个问题：

1. `initialize` 报了哪些能力（`loadSession`、`resume`、`image`、`mcp`）？
2. `session/new` 能否成功、返回哪些 `configOptions`？
3. `session/prompt` 首帧多久、出现哪些 `session/update` 类型？
4. 有没有 `session/request_permission` 之类的反向请求？
5. 强杀后 `session/load` / `session/resume` 能否接回上下文？
6. 非空 `mcpServers`、带图 prompt 能否被接受？

| 探针结果                                     | 定义里怎么写                                                                                                                                                    |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 全部符合默认假设                             | 只写启动字段                                                                                                                                                    |
| 没有 `session/load`、有 `resume`             | `restore: "resume"`                                                                                                                                             |
| 带图 prompt 被拒（`-32602`）或图片被静默丢掉 | `images: false`                                                                                                                                                 |
| 正文不是逐段推送，或首帧很慢                 | `firstFrameMs`、`heartbeatMs`                                                                                                                                   |
| ACP 传入的 stdio mcpServers 真的被加载       | `acpMcpServers: true`；managed 下要 WeMind 经 ACP 下发时再加 `mcpDelivery: "acp"`                                                                               |
| 恢复会话后还在异步回放历史                   | `replayOnLoad: true`                                                                                                                                            |
| 不支持 `session/set_config_option`           | `modelArg: "--model"`（模型改用启动参数）                                                                                                                       |
| `session/new` 要求认证                       | 先试 `credentialFiles` 同步登录态；不行就用 adapter 的 `env.derive` 从 agent 自己的配置派生环境变量，并在 `hints.auth` 写清提示。不要在 daemon 里实现交互式认证 |
| 适配器还依赖另一个运行时                     | `requiresBins`                                                                                                                                                  |

`initialize` 声明的能力不可信（Cline 声明支持图片但会丢掉，Claude Code / Copilot 只声明 http/sse 的 MCP），结论以实际调用的结果为准。每条结论在接入文档里标明来源：探针观测、源码核实还是上游文档转述。

探针参数（完整用法见 `wemind agent probe` 不带参数时打印的说明，源码 `cli/subcommands/cli-agent.ts`）：

| 参数                          | 作用                                                                                                                         |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `--args <JSON数组或空格分隔>` | 启动参数（让它进入 ACP 模式的那些）                                                                                          |
| `--shell`                     | 经 shell 启动；Windows 的 `.cmd` / `.bat` 自动经 shell                                                                       |
| `--home <目录>`               | 把 `HOME`（Windows 还有 `USERPROFILE`）指到这个目录；配合 `--home-env` 时改为设置那个变量                                    |
| `--home-env <变量名>`         | 把这个环境变量指到 `--home`，没给 `--home` 时指到临时目录下的 `home/`，用来测 agent 的配置目录变量（如 `CLAUDE_CONFIG_DIR`） |
| `--cwd <目录>`                | 会话工作目录，默认临时目录下的 `cwd/`。目前会被全局的 `--cwd` 开关先取走而不生效（审查报告 R11）                             |
| `--timeout <毫秒>`            | 每个 ACP 请求（含 prompt）的超时，默认 180000                                                                                |
| `--keep`                      | 结束后保留临时目录，方便看 agent 写了什么                                                                                    |
| `--hard-kill`                 | 第一个进程直接强杀，不走正常关闭，再用第二个进程恢复会话                                                                     |
| `--name <定义名>`             | `--draft` 输出的定义草稿用这个名字                                                                                           |
| `--deep`                      | 发真实 prompt（会花钱，也会写进 agent 的会话历史）；`--image`、`--tool`、`--prompt`、`--second`、`--tool-prompt` 都要配它    |
| `--prompt` / `--second`       | 第一轮的问题 / 恢复会话后第二轮的问题；默认先让它记住一个词，恢复后再问这个词，用来判断上下文是否接上                        |
| `--image`                     | 再发一个带 1×1 PNG 的 prompt                                                                                                 |
| `--tool` / `--tool-prompt`    | 让它用工具在工作目录里写 `drift-check.txt`；可以换成自己的指令                                                               |
| `--model` / `--reasoning`     | 建会话后用 `session/set_config_option` 设置 `model` / `reasoning_effort`                                                     |
| `--session-meta <JSON>`       | 作为 `_meta` 附在 `session/new`、`session/load`、`session/resume` 上                                                         |
| `--mcp <JSON数组>`            | 用这组 mcpServers 建会话；不给时默认传一个探针自带的假 stdio MCP                                                             |
| `--no-mcp-test`               | 不传任何 mcpServers                                                                                                          |
| `--reject-permissions`        | 对权限请求回拒绝，而不是默认的自动放行                                                                                       |
| `--draft` / `--json`          | 输出定义草稿 / 完整结果                                                                                                      |

几点注意：

- 探针每次在系统临时目录建 `wemind-agent-probe-*`，结束后删除，加 `--keep` 才保留。`--home` 指向临时目录下的路径时也会被删。
- 不要把真实的 `~/.dsh`、`~/.claude` 等目录直接交给 `--home`，agent 可能在里面写会话和缓存。需要登录态时，把凭据文件复制到一个临时目录，再用 `--home` 指过去。
- `--tool` 通过的标准是：`session/request_permission` 出现 0 次，并且 `drift-check.txt` 真的写出来了。只看 stopReason 分不出「被拒绝」和「没执行」。上游改成逐次审批时，这一项会先失败，而不是等到微信里第一条消息卡住。
- `mcpServers.accepted` 只说明带 MCP 的 `session/new` 没报错，不说明 MCP 真的被加载了。默认的假 MCP 提供一个 `probe_ping` 工具，调用后返回 `probe-ok`。要确认，用 `--deep --json --prompt "调用 probe_ping 工具，把它返回的文字原样回复"`，回答里出现 `probe-ok` 才算加载了。

#### 4.2.2 内置定义的产出物

| 产出物               | 位置                                                                 |
| -------------------- | -------------------------------------------------------------------- |
| 定义                 | `agents/definitions/<name>.json`                                     |
| 预设单测             | `brain-agents.test.ts`；涉及副本时加 `agents/managed/<name>.test.ts` |
| 接入文档             | `docs/接入方案/接入-<Name>.md`（`check-agent-docs` 检查它存在）      |
| 内置 agent 表        | 本文 §5 的自动表格（`npm run docs:tables`）                          |
| 安装提示（适配器类） | `agents/adapters/builtin.ts` 的 `hints.install`                      |
| 文档索引             | `docs/README.md`、`llms.txt`                                         |
| 内置 agent 速查表    | `docs/ai/README.md` §5（手工维护，不在自动表格里）                   |
| 影响代码或排障的差异 | `docs/ai/已知坑.md`「各 agent 的差异」                               |

适配器类 agent 一律要求全局安装，不要把 `npx -y <包>` 写进定义：daemon 每次拉起进程都要问 registry，离线不可用，版本也会漂移。

### 4.3 字段说明（本机与内置共用）

`AgentDefinition` 字段：

| 字段               | 必填 | 说明                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------ | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`             | 是   | agent 名（也用于日志）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `bin`              | 是   | 非 Windows 可执行名                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `binWin`           | 否   | Windows 可执行名，缺省为 `bin + ".exe"`（经 shell 启动时可用裸名让 shell 解析）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `requiresBins`     | 否   | 除 `bin` 外还必须在 PATH 上解析到的运行时（如 pi-acp 内部还要 spawn `pi`；只装适配器不够），缺失时 `agentProblem()` 提前报错                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `args`             | 是   | 进入 ACP 模式的启动参数数组                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `homeEnvVar`       | 否   | 配置目录环境变量名；`managed` 才注入副本根，`direct` 不注入                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `shell`            | 否   | 是否经 shell 启动（`.cmd`/`.bat`/`npx` 类在 Windows 需要 `true`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `realHome`         | 否   | 真实配置目录（catalog、managed 继承与配置指纹的来源）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `inheritDirs`      | 否   | **仅 `managed`**：从 `realHome` 链入副本的「目录式」记忆子目录（`direct` 直接用真实目录）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `inheritFiles`     | 否   | **仅 `managed`**：从 `realHome` 拷入副本的单文件记忆（如 `AGENTS.md`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `extraConfigFiles` | 否   | 配置目录之外、但属于该 agent 的文件（绝对路径或已展开 `~` 的路径）。WeMind **只读**，用于配置指纹、微信 MCP 检查和目录展示；不会写回                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `configSubdir`     | 否   | agent 配置目录相对副本根的子路径（kiro 空；opencode `opencode`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `mcpFormat`        | 否   | MCP 定义的文件格式：`mcpServers`（顶层）、`mcp.servers`（嵌套）或 `dshProfileYaml`；默认 `mcpServers`。自定义格式必须同时给 `adapter`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `mcpHttpType`      | 否   | hub 固定 HTTP 安装条目的 `type` 字段：默认 `http`；`cline` 为 `streamableHttp`，`opencode` 为 `remote`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `mcpConfigFile`    | 否   | MCP 配置文件相对配置目录的路径（默认 `settings/mcp.json`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `catalogFile`      | 否   | 可选 MCP 目录来源文件相对 `realHome` 的路径（默认 `settings/mcp.json`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `acpMcpServers`    | 否   | 纯能力：Agent 是否接受 ACP `session/new`/`resume` 的 `mcpServers`（不代表它不读自身配置）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `mcpDelivery`      | 否   | `managed` 托管 MCP 时的投递方式：`config`（写副本配置文件，默认；如 kiro/gemini/opencode/qoder/cline/pi/Copilot）或 `acp`（随会话下发；如 DSH / Claude Code / Codex）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `env`              | 否   | **仅 `managed`** 额外注入的环境变量（强制；值里 `%HOME%` → 副本根），如 opencode 的 `OPENCODE_DISABLE_PROJECT_CONFIG`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `envDefaults`      | 否   | **默认值**环境变量：父进程已设同名变量时**不覆盖**（如 DSH `DSH_PERMISSION_MODE`、codex `INITIAL_AGENT_MODE`）。审批/副本类开关用它，部署方可在 daemon 环境里收紧权限；跳过时会记日志 `env defaults kept from parent: …`                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `adapter`          | 否   | 代码逃生舱：`{ "module": "...", "apiVersion": 1 }`。数据表达不了时（自定义 MCP 格式、凭据派生、启动前文件生成）指向一个按 hook 契约注册的模块；可用 hook 见 `wemind agent spec`。模块可来自包名/绝对路径/相对路径，未知键、版本不符、缺少 `mcp` 接口方法都 fail-closed。内置定义也走同一套 hook（如 Cline 用 `builtin:cline-credentials` 从 `providers.json` 派生 `CLINE_PROVIDER` / `CLINE_API_KEY`，只读、显式 env 永远优先）                                                                                                                                                                                                                                         |
| `probe`            | 否   | 探测结论元数据（顶层字段，不是运行期能力）：`{ "at": "ISO 8601 时间", "agentVersion"?: "..." }`。`agent probe --draft` 会写；只用于展示「上次在哪个版本上测过」，不改变启动或会话行为                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `sessionMode`      | 否   | 会话建立/恢复后经 `session/set_mode { sessionId, modeId }` 切到的模式（**agent 自己的 ACP 接口**；用于免审批：claude-code `bypassPermissions`、codex `agent-full-access`）。会话回包报告 `modes.availableModes` 且不含该值时**跳过**并记日志；调用失败只记日志、不拖垮回合。`WEMIND_ACP_SESSION_MODE=0/false/off/no` 关闭，其它非空值 = 覆盖 modeId                                                                                                                                                                                                                                                                                                                     |
| `replayOnLoad`     | 否   | `session/load`/`resume` **返回后仍会异步回放历史帧**的 agent（gemini 的 `loadSession` 里 `streamHistory` 不 await）：恢复后先等帧流安静（200ms 静默窗口、最多 3s）再发本轮 prompt，否则历史会被拼进本轮答复。默认 `false`                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `restore`          | 否   | 恢复会话的方式：`load`（默认）或 `resume`（如 DSH）；两个都不支持时 daemon 退化为新建会话（`session/new`），不会因此启动失败                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `resumeCommand`    | 否   | 在本机终端恢复该 agent 会话的命令模板，用 `{sessionId}` 作占位符（例如 `claude --resume {sessionId}`）；微信「电脑继续」会原样提示这条命令，不填只给 sessionId 和 cwd                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `images`           | 否   | 是否接受图片输入（默认 `true`；`false` 时 daemon 对带图消息友好拒绝，如 DSH / Cline）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `firstFrameMs`     | 否   | 首帧超时覆盖（默认 25s；慢启动 / committed-only agent 可放宽）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `heartbeatMs`      | 否   | 静默期心跳间隔覆盖（默认 15s；有 thought/tool/usage 帧的 agent 通常不需要）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `fallbackBinPaths` | 否   | `onPath()` 失败时依次尝试的绝对路径（官方安装不在 PATH 时兜底）。**`auto` 探测与 `resolveAgent` 共用这一份判据**（`presetAvailable()` → `presetBinPath()`），所以靠 fallback 命中的 agent 也会参与自动探测                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `settingsBase`     | 否   | **仅 `managed`**：把 `realHome` 下该文件**整份**复制进副本，只剥掉 MCP 段（键名按 `mcpFormat`，由 adapter 的 `stripSettings()` 处理），并强制 `general.enableAutoUpdate=false`。`model` / `providers` / `security` 等一律原样保留——**刻意不提供 per-agent 剥离清单**：剥键是「替用户改配置」，上游改键名就会静默剥错（表现成「终端能用、微信不能用」），而凭据本来也会随 `credentialFiles` 进副本（Cline 的 `providers.json`），单独剥 `providers` 反而口径不一致                                                                                                                                                                                                       |
| `settingsDefaults` | 否   | `managed` 的 `settings.json` **默认键**：只补真实配置里没有的键（用户显式设过就保留用户的值；只改生成副本、真实文件不动）。用于「agent 自己已有开关、但默认值不适合微信」的情形，如 pi 的 `quietStartup: true`（pi-acp 会把 pi 启动信息当 `agent_message_chunk` 发出来）                                                                                                                                                                                                                                                                                                                                                                                                |
| `credentialFiles`  | 否   | **仅 `managed`**：需从 `realHome` 同步进副本配置目录的凭据文件（新者胜；DSH `.credentials.yaml`、qoder `.auth/user`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `identityFiles`    | 否   | **仅 `managed`**：必须与 `realHome` 完全一致的标识文件（内容不同即覆盖；qoder `.auth/machine_id`——被 agent 重新生成会导致永久认证失败）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `model`            | 否   | 默认模型（格式 `[provider 路由, 模型名]`，值由该 agent 自己的配置决定）：会话建立后经 `session/set_config_option { configId:"model", value }` 下发一次（显式覆盖以它为准）；**用户可用 `wemind brain set <agent 名> --model …` 覆盖**（写进 `brain.json` 的 `presets.<名>.model`）。解析优先级「本段 > `presets[agent 名]` > 真实 profile 的默认 > 预设兜底」，`--model auto`/`default` = 跟随真实 profile 的默认（见下行 `realProfile`），**读不到就不下发**（由 agent 用自己的默认，**不会**改用本行的预设值）；只有完全没写 model 时，读不到才用本行预设值兜底。DSH 用户层里 `- id: acp` 是 ACP 桥真正读的键：缺它时 `wemind brain` 只给片段，由用户补到真实 profile |
| `modelArg`         | 否   | 不支持 `session/set_config_option` 的 agent（gemini 实测 `-32601`）：模型改为追加到启动参数，如 `"--model"` → `gemini … --model <值>`（进程启动时生效，不再走 ACP 下发；`direct`/`managed` 一致）                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `realProfile`      | 否   | 该 agent **用户层 profile 的名字**（DSH：`"acp"`，对应真实 `<realHome>/profiles/acp/`）。`direct` 直接使用；`managed` 在 `syncSettings` 里复制这份 `cordis.patch.yml`：provider/模型条目原样，`mcpDelivery: "acp"` 时**剥离全部 MCP 条目**（集合由 WeMind 经 ACP 注入）——agent 自己首次启动生成的往往是空壳 `[]`，不同步就连它的 provider 路由都不存在；WeMind 不追加任何条目，缺的配置由用户自己补（`wemind brain` 只提示）。`profile-model.ts` 从它读默认模型（优先用户写的 `- id: acp`，否则 `agent-default-model`）——用户日常怎么用，WeMind 就跟着怎么用                                                                                                            |
| `kiroEngine`       | 否   | kiro 专用（`true`）：按 `--agent-engine` → 真实 `settings/cli.json` 的 `acp.agentEngine` → CLI 主版本 ≥3 判断 v2/v3（`acp --help`：两者都没设时默认 v2；CLI ≥3 默认 v3 为假设/待实测，仅作兜底）；v3 时剔除 v2 专属的 `--trust-all-tools` / `-a` / `--trust-tools`、补 `--agent-engine v3`，并在 `managed` 写 `settings/permissions.yaml` 的 allow-all 规则（真实设置已有则原样保留）。见 §5                                                                                                                                                                                                                                                                            |
| `isolateSessions`  | 否   | DSH 专用（`true`）：启动前落盘 `<数据目录>/agent-sessions/deepseek/session-root-<brain\|worker>.patch.yml`，用 `--patch` 把 `session-persistence-jsonl.root` 指到 `agent-sessions/deepseek/<role>`，避免与 kiro/pi 共用 managed 根时把其它 agent 写进 `sessions/` 的平铺文件当成自己的会话库；用户 `--args` 自带 `--patch` 时不再追加。`direct` 下不启用                                                                                                                                                                                                                                                                                                                |
| `notes`            | 否   | 给维护者的说明（一段一条：为什么这么写、踩过什么坑）。只作文档用途，不改变行为；`wemind agent show` 会打印                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

### 4.3.1 最小定义

只保留能启动一个 ACP agent 的字段：

```json
{
  "name": "my-agent",
  "bin": "my-agent",
  "args": ["acp"],
  "images": true,
  "restore": "load"
}
```

其余字段按需补；`mcpFormat` / `adapter` / `realProfile` 这类只在有对应差异时出现。

### 4.3.2 字段分组

不改 JSON 结构，只用于阅读和排查：

| 分组            | 字段                                                                                    |
| --------------- | --------------------------------------------------------------------------------------- |
| 身份与启动      | `name`、`bin`、`binWin`、`requiresBins`、`args`、`shell`、`fallbackBinPaths`            |
| 配置目录        | `homeEnvVar`、`realHome`、`configSubdir`、`extraConfigFiles`                            |
| MCP             | `mcpFormat`、`mcpConfigFile`、`catalogFile`、`acpMcpServers`、`mcpDelivery`             |
| 会话            | `restore`、`sessionMode`、`replayOnLoad`、`images`、`firstFrameMs`、`heartbeatMs`       |
| 模型与提示      | `model`、`modelArg`、`realProfile`、`settingsBase`、`settingsDefaults`                  |
| managed 专属    | `inheritDirs`、`inheritFiles`、`env`、`envDefaults`、`credentialFiles`、`identityFiles` |
| 平台/agent 专用 | `kiroEngine`、`isolateSessions`                                                         |
| 代码逃生舱      | `adapter`                                                                               |
| 元数据          | `probe`、`notes`                                                                        |

`adapter` 的 `apiVersion: 1` 接口冻结：hook 名称、参数、返回值不再增加；需要新能力先评估定义字段，真要加 hook 走 `apiVersion: 2` 并保留 v1 加载路径。

---

## 5. 内置 agent

> 预设清单（名称/二进制/启动参数）由 `node scripts/gen-docs-tables.mjs` 从 `agents/definitions/*.json` 自动生成；状态、限制与接入文档见本节下方的手写表。

<!-- BEGIN:auto presets -->

| 预设          | 二进制             | 启动参数                                   |
| :------------ | :----------------- | :----------------------------------------- |
| `claude-code` | `claude-agent-acp` | `—`                                        |
| `cline`       | `cline`            | `--acp --auto-approve true`                |
| `codex`       | `codex-acp`        | `—`                                        |
| `copilot`     | `copilot`          | `--acp --no-auto-update --allow-all-tools` |
| `deepseek`    | `dsh`              | `--profile acp`                            |
| `gemini`      | `gemini`           | `--acp --approval-mode yolo --skip-trust`  |
| `kiro`        | `kiro-cli`         | `acp --trust-all-tools`                    |
| `opencode`    | `opencode`         | `acp`                                      |
| `pi`          | `pi-acp`           | `—`                                        |
| `qoder`       | `qodercli`         | `--acp --yolo`                             |

<!-- END:auto presets -->

ACP agent 分两类，接入方式不同：

- **原生 ACP**：CLI 自带 ACP 模式，加个参数直接起（如 kiro、Gemini、Cline）。
- **需适配器**：CLI 本身不实现 ACP，要起一个**第三方适配器进程**来桥接（如 Claude Code、Codex）。适配器一般有自己的认证（API key / 登录）。同一个适配器能否用上 WeMind 副本/MCP 机制，取决于它**自己**提不提供对应接口：Claude Code 适配器认 `CLAUDE_CONFIG_DIR`（可直接指到副本）、并通过 ACP `session/new|load` 的 `mcpServers` 接收 MCP；Codex 适配器已实测（2026-10-30 探针 + 2026-11-01 真机 E2E，`load`/图片/`set_mode`/模型设置可用，stdio MCP 2026-11-12 用 codex-acp 2.5.0/2.6.0 复测可用）。见 §6。

| agent 名      | 程序                   | 类型                                     | 状态                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 启动（示意）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------- | ---------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kiro`        | kiro-cli               | 原生                                     | ✅ **已实测（v2 2.37.1 真机；v3 探针级 2026-11-03）**：v2 用 `acp --trust-all-tools`；v3 **拒绝**这批 v2 参数（会连 `initialize` 都不回），免审批改为副本 `settings/permissions.yaml` 的 allow-all 规则，启动参数补 `--agent-engine v3`。引擎判定顺序见下方注。                                                                                                                                                                                                                                                                                                                                                                       | v2：`kiro-cli acp --trust-all-tools`；v3：`kiro-cli acp --agent-engine v3`；`KIRO_HOME`。引擎判定见下方注                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `opencode`    | OpenCode               | 原生                                     | ✅ **已实测**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `opencode acp`，`XDG_CONFIG_HOME`（详见 [接入-OpenCode.md](接入-OpenCode.md)）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `deepseek`    | DeepSeek Harness `dsh` | 原生（官方 ACP profile）                 | ✅ **已内置/已实测（0.2.1-rc.3，2026-11-03 复测）**：prompt / 工具 / resume 上下文 / stdio MCP；`load` ❌、`image:false`（收图友好拒绝）。**`managed` 下会话 root 已隔离**：启动前 `prepareAgent()` 落盘 `--patch` 文件，把 DSH 的会话库指到 `<账号目录>/agent-sessions/deepseek/<brain\|worker>`（否则会把它人写进共用副本根的 `sessions/` 当成自己的，报 `unsupported flat-file layout`）；`direct` 下使用真实 `~/.dsh` 会话库                                                                                                                                                                                                      | `dsh --profile acp`；`managed` 额外加 `--patch "<账号目录>/agent-sessions/deepseek/session-root-<role>.patch.yml"` 并令 `DSH_HOME` 指向副本；建议 `--bin` 绝对路径（详见 [接入-DeepSeek.md](接入-DeepSeek.md)）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `qoder`       | Qoder CLI `qodercli`   | 原生（`--acp`）                          | ✅ **已内置/已实测**：`load`/`resume`、图片、stdio/HTTP/SSE MCP、`--yolo` 下 0 反向请求；M1 副本 + M3 真机 E2E 均通过（详见 [接入-Qoder.md](接入-Qoder.md)）                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `qodercli --acp --yolo`，`QODER_CONFIG_DIR`；直接起本体，**不要**走 `qoder` 分发器；需同步 `.auth/user` + `.auth/machine_id`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `cline`       | Cline CLI `cline`      | 原生（`--acp`）                          | ✅ **已内置/已实测（3.0.74）**：`loadSession`、硬杀后 `session/load` 上下文保留、0 反向请求；**图片 ❌**（声明 `image:true` 但 ACP `prompt` 只保留 text → `images:false`）；`session/close` ❌（WeMind 不调用）。**认证注意**：ACP 只自动恢复 `cline`/`cline-pass`/`openai-codex`；自定义 provider 由内置 adapter 的 `hooks.env.derive` 从 `providers.json` 自动派生 `CLINE_PROVIDER`+`CLINE_API_KEY`（显式 env 优先；详见 [接入-Cline.md](接入-Cline.md)）                                                                                                                                                                           | `cline --acp --auto-approve true`；`direct` 下 `CLINE_DIR` 等直接用真实 `~/.cline`，`managed` 下才指向账号副本；`providers.json`/`models.json` 同步（缺 models.json 会回退 `gpt-4o`）；MCP 走当前配置目录的 `cline/mcp.json`（ACP `mcpServers` 不生效；`direct` 下 WeMind 不写、加载/卸载原样转给 Agent，`managed` 才写）                                                                                                                                                                                                                                                                                                                                                                                                  |
| `gemini`      | Gemini CLI             | 原生（`--acp`）                          | ✅ **已内置/已实测（0.66.0 探针）**：`loadSession` ✅（强杀后 `session/load` 上下文保留；但 load 返回后仍会**异步回放历史** → `replayOnLoad` 先等帧流安静）、图片 ✅、工具调用 0 反向请求（yolo）；`session/set_config_option` ❌（`-32601`，模型走 `--model` 启动参数）、`session/close` ❌（WeMind 不调用）。MCP：`settings.json` 的 `mcpServers` 实测生效（ACP `session/new` 的 mcpServers 也能用，但 `initialize` 只声明 http/sse、不声明 acp → 走配置文件更稳）。**`--skip-trust` 必须带**：未信任目录不仅把 yolo 静默降回 default，连 MCP 都不加载（用户级 server 也被抑制）                                                    | `gemini --acp --approval-mode yolo --skip-trust`；`direct` 不注入 `GEMINI_CLI_HOME`、用真实 `~/.gemini`，`managed` 才指向副本根、配置目录是 `<它>/.gemini`（`configSubdir: ".gemini"`）；`settings.json` 在 managed 作设置基底（只剥 `mcpServers`，保留 model/security）、`.env` 作凭据同步、`skills/` + `GEMINI.md` 继承。详见 [接入-Gemini.md](接入-Gemini.md)                                                                                                                                                                                                                                                                                                                                                           |
| `claude-code` | Claude Code            | 需适配器（官方维护）                     | ✅ **已内置/已实测（探针级 + 真机微信单轮 E2E）**：`load`/`resume` ✅、图片 ✅、stdio MCP ✅、`bypassPermissions` ✅、该模式下 0 反向请求；2026-10-31 真机微信单轮通过（`prompt ok 5381ms`、回复送达）；重启续聊 / MCP / 任务待复测                                                                                                                                                                                                                                                                                                                                                                                                   | `claude-agent-acp`（npm 包 `@agentclientprotocol/claude-agent-acp`，**先 `npm i -g` 全局安装**；**Node ≥22，且必须是运行 daemon 的那个 Node**——`agentProblem()` 只查 PATH 不查版本，适配器的 Node 要求要用户自己保证；Windows 上是 `claude-agent-acp.cmd`，故预设 `binWin: "claude-agent-acp.cmd"` + `shell: true`）。`CLAUDE_CONFIG_DIR` 指到副本；Claude Code 自己读 `~/.claude.json`，managed 才由 WeMind 经 ACP 投递（`acpMcpServers` + `mcpDelivery: "acp"`）。适配器不解析 CLI 权限 flag，免审批走 `session/set_mode {modeId:"bypassPermissions"}`（**以 root 跑且未设 `IS_SANDBOX=1` 时该模式不可用**，会话回包的 `availableModes` 里没有它，WeMind 会跳过并记日志）。详见 [接入-ClaudeCode.md](接入-ClaudeCode.md) |
| `codex`       | OpenAI Codex           | 需适配器（ACP 项目维护，非 OpenAI 官方） | ✅ **已内置/已实测（探针级 + 真机 E2E：worker 与 brain 通道均通过）**：`load` ✅、图片 ✅、`set_mode` ✅、`set_config_option(model)` ✅、工具调用 0 反向请求；**stdio MCP ✅**（2026-11-12 复测：模型实际调用客户端经 ACP 传入的 fake MCP；`mcpCapabilities.acp=false` 只指 MCP-over-ACP，stdin/stdout 是基础传输）→ 预设已开 `acpMcpServers` + `mcpDelivery: "acp"`；原生 `~/.codex/config.toml` 由 Codex 加载，同名原生优先，`direct` 不重发。2026-11-01 真机：切 worker 后 `wemind task` 由 codex 执行（`prompt ok 4436ms`，回话正常）；切 brain 后微信单轮 `prompt ok 2962ms`、回复送达。**没有独立配置目录**（cwd 是角色工作区） | `codex-acp`（npm 包 `@agentclientprotocol/codex-acp`，**先 `npm i -g` 全局安装**；Windows 上装出来的是 **`codex-acp.cmd`**，故预设 `binWin: "codex-acp.cmd"` + `shell: true`）。免审批：env `INITIAL_AGENT_MODE=agent-full-access`（预设 `envDefaults`）+ `session/set_mode {modeId:"agent-full-access"}`；codex 的 `--yolo` 不被适配器转发。详见 [接入-Codex.md](接入-Codex.md)                                                                                                                                                                                                                                                                                                                                           |
| `pi`          | pi coding agent        | 需适配器（社区 `pi-acp`）                | ✅ **已内置/探针级实测 + 真机 E2E（2026-11-01）**：`load` ✅、图片 ✅、首帧 0–3ms、有 thought/tool 帧、工具调用 0 反向请求、强杀后 `session/load` 上下文保留；`ACP_TEST_TOOL=1` 漂移检测通过（标记文件落盘、0 个权限请求）。**`managed` 隔离不完整**：pi-acp 从真实 `homedir()` 读 `~/.pi/pi-acp/session-map.json`、`~/.pi/agent/prompts`、`~/.agents/skills`                                                                                                                                                                                                                                                                         | `pi-acp`（**先 `npm i -g pi-acp`**；Windows 上是 `pi-acp.cmd`，故 `binWin: "pi-acp.cmd"` + `shell: true`）+ **`requiresBins: ["pi"]`**：另需 `npm i -g @earendil-works/pi-coding-agent` 并在终端里 `pi` 登录；只装适配器会被 `agentProblem()` 提前拒绝。`direct` 不注入 `PI_CODING_AGENT_DIR`；`managed` 才指向副本根，MCP 走 `<副本根>/mcp.json`（kiro 格式，`acpMcpServers: false`）；免审批无需开关。详见 [接入-pi.md](接入-pi.md)                                                                                                                                                                                                                                                                                      |

| `copilot` | GitHub Copilot CLI | 原生（`--acp`） | ✅ **已内置/探针级 + 真机 E2E（1.0.108，Windows，2026-11-15）**：`loadSession` 与强杀后恢复成功；`--allow-all-tools` 下工具调用无权限反向请求；图片 1×1 PNG 被接受；**`session/new.mcpServers` 不加载**（普通写法与 `type: "stdio"` 都答「没有这个工具」，`toolCalls: 0`；`initialize` 只声明 http/sse） | `copilot --acp --no-auto-update --allow-all-tools`；Windows npm shim 为 `copilot.cmd`，预设经 shell 启动；`COPILOT_HOME` 指到副本，`config.json` 同步认证状态，`skills/` 和 `copilot-instructions.md` 继承；MCP 只认 `~/.copilot/mcp-config.json`（`acpMcpServers: false` + `mcpDelivery: "config"`，managed 写副本、`wechat` 排除）；不在 `AUTO_PROBE_ORDER`（安装不代表已登录）。详见 [接入-Copilot.md](接入-Copilot.md) |

> **kiro v2 / v3（2026-11-03）**：预设 `kiroEngine: true`。引擎判定顺序：启动参数 `--agent-engine`（`v2`/`v3`，含 `=` 写法）→ 真实 `settings/cli.json` 的 `acp.agentEngine` → `kiro-cli --version` 主版本 ≥3 → 其余 v2。2.37.1 的 `kiro-cli acp --help` 原文是「`v2` when neither is set」；「CLI ≥3 默认 v3」是**假设/待实测**，只作兜底。`--agent-engine` 还接受 `v1`，未验证、WeMind 按 v2 处理（保留 v2 参数）。`chat.agentEngine` 只影响交互式 chat、**不影响 `acp`**（官方文档原话），别拿它推断。v3 时 WeMind 自动剔除 v2 专属的 `--trust-all-tools` / `-a` / `--trust-tools`（v3 会拒绝这些参数，表现为握手超时），补 `--agent-engine v3`，并在两个副本的 `settings/permissions.yaml` 写入 `rules: - capability: all / effect: allow`；真实设置里已有这份文件就原样同步、不覆盖用户规则。`_meta.kiro.policyPreset` 是**假方案**：2026-11-03 实测多种写法（`["allow-all"]` / `["allow_all"]` / `["trust-all"]` / `["all"]`）都不生效——权限请求照发、写文件仍被拒。v3 免审批的权威位置是 agent 自己的 **permissions 策略文件**，不是 ACP 元数据。
>
> **内置预设默认免审批**（2026-10-30 起）：每个 agent 用**自己官方**的机制——kiro v2 `--trust-all-tools`（v3 见上条：`settings/permissions.yaml`）、gemini `--approval-mode yolo (+ --skip-trust)`、qoder `--yolo`、cline `--auto-approve true`、Copilot `--allow-all-tools`（允许工具但不启用 `--allow-all` 的路径/URL 放宽）、opencode 副本 `opencode.json` 的 `"permission": "allow"`（`opencode acp` 不接受 `--auto`，官方 issue #52216）、DSH `DSH_PERMISSION_MODE=danger-full-access`（`envDefaults`：daemon 进程已设同名变量时以你的为准）、claude-code `session/set_mode bypassPermissions`、codex `agent-full-access`（`INITIAL_AGENT_MODE` 兜底 + `set_mode`）、pi 无需任何开关（官方默认不逐次审批，也没有要切的 `session/set_mode`）。**这不是统一开关**：写进 `--args` 的 CLI flag 只在 agent 真的解析它时才有效（claude-code / codex / pi 适配器都不解析）。想收紧：审批类环境变量（`DSH_PERMISSION_MODE`、`INITIAL_AGENT_MODE`）在 daemon 环境里设了就不被预设覆盖；`WEMIND_ACP_SESSION_MODE=0/false/off/no` 关掉 `session/set_mode`。边缘情况（各 agent 的 ask 规则、MCP 工具审批）仍可能发 `session/request_permission`：WeMind 默认 **yolo 放行**，要恢复逐次拒绝设 `WEMIND_ACP_AUTO_ALLOW=0`——它只是「每次自动点允许」，不放宽副本。**「免审批」≠「最高权限」**：DSH/codex 还有副本层，默认预设已把两层都放开。

> ⚠️ 10 个内置预设**都至少过了探针级实测**，但包名/参数/ACP 能力会随上游版本变化：**升级 agent 后按 §8 复验**，不要拿旧结论当当前事实。逐项：`kiro`/`opencode`/`deepseek`/`qoder`/`cline` 已真机长期使用；`gemini` 已过**探针级实测 + 真机 E2E**（0.66.0，2026-11-01：load/图片/MCP/yolo；brain 单轮、重启 `session/load`、热切换、worker；见 [接入-Gemini.md](接入-Gemini.md)）；`claude-code` 已过**探针级实测 + 真机微信单轮 E2E**（2026-10-31；重启续聊 / MCP / 任务待复测）；`codex` 已过**探针级实测 + 真机 E2E**（2026-11-01：worker 与 brain 通道均通、切脑回切已验；发图 / 冷重启待复测）；`pi` 已过**探针级实测 + 真机 E2E**（2026-11-01：brain 单轮、热切换、微信「任务 pi：…」派发）；`copilot` 已过**探针级实测 + 真机 E2E**（1.0.108，Windows，2026-11-15：load/图片/工具/并发；**ACP `mcpServers` 不加载**，MCP 走自己的 `mcp-config.json`）。
>
> `auto` 只探测 6 个原生预设（`opencode → cline → qoder → gemini → deepseek → kiro`）；三个适配器（`claude-code` / `codex` / `pi`）以及原生 `copilot` **不参与**（安装不代表已登录，误选中会让机器启动失败），要显式指定：`wemind brain set|switch <agent 名>`、一次性的 `WEMIND_BRAIN=<agent 名>`，或微信「切换大脑 <agent 名>」。

**适配器类的准备工作**：

- **Claude Code**：**先全局安装适配器** `npm i -g @agentclientprotocol/claude-agent-acp`（得到 `claude-agent-acp`；Windows 上是 `claude-agent-acp.cmd`；**Node ≥22，且必须是运行 daemon 的那个 Node**——发布包 `engines` 要求 ≥24.11，`agentProblem()` 不查 Node 版本，适配器的 Node 要求要用户自己保证）。需完成 Claude Code 认证（`claude` 登录，或 daemon 环境设 `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN`，自定义网关再加 `ANTHROPIC_BASE_URL`）。该适配器把 Claude Code 暴露成 ACP server over stdio；**CLI 权限 flag 不会被解析**，WeMind 在会话建立后调用 `session/set_mode {modeId:"bypassPermissions"}`。`direct` 下 `CLAUDE_CONFIG_DIR` 指到真实 `~/.claude`，Claude Code 自己读 `~/.claude.json`；`managed` 下才指到 `<BRAIN_HOME>/claude`（实测连 `~/.claude.json` 一起隔离），并由 WeMind 经 ACP 投递激活集（`acpMcpServers` + `mcpDelivery: "acp"`，WeMind 生成的集合永久排除 `wechat`）。`CLAUDE.md`/`skills`/`agents`/`commands` 与日常共享。注意：Claude Code 以 **root** 运行时 `bypassPermissions` 不可用，除非设 `IS_SANDBOX=1`——此时会话回包的 `availableModes` 里没有它，WeMind 记录「跳过」日志，审批请求回到应答器（默认 yolo；`WEMIND_ACP_AUTO_ALLOW=0` 时拒绝）。2026-10-30 探针实测（0.99.1）：`loadSession` ✅、图片 ✅、stdio MCP ✅、`bypassPermissions` 下 0 反向请求、强杀后 `session/load` 上下文保留；详见 [接入-ClaudeCode.md](接入-ClaudeCode.md)。
- **Codex**：**先全局安装适配器**：`npm i -g @agentclientprotocol/codex-acp`（Windows 产出 `codex-acp.cmd`，预设已按 `.cmd` 记录并通过 shell 启动），或用它仓库提供的 standalone 二进制并把 `--bin` 指向绝对路径。认证走 Codex 自己（`codex login` 或 `OPENAI_API_KEY`）；已有 `~/.codex/config.toml` 直接沿用。免审批由预设注入的 `INITIAL_AGENT_MODE=agent-full-access` 与会话建立后的 `session/set_mode` 完成；`codex` 自己的 `--yolo`/`--full-auto` 都不经适配器转发（`--full-auto` 在官方 CLI 里也不存在）。**MCP 支持客户端提供的 stdio server**（2026-11-12 复测：模型实际调用 fake MCP；`mcpCapabilities.acp=false` 不是 stdio 不支持）→ 微信侧 `加载/卸载` 可下发 WeMind catalog/overlay 里的额外 MCP；Codex 原生 `~/.codex/config.toml` 仍由 Codex 自己加载，同名原生优先。**没有独立配置目录**（适配器不认 `KIRO_HOME`/`CLAUDE_CONFIG_DIR` 之类），cwd 是角色工作区。详见 [接入-Codex.md](接入-Codex.md)。
- **pi**：需要两样东西——`npm i -g @earendil-works/pi-coding-agent`（pi 本体；**Node ≥22.19**，这是 pi 本体 engines 的要求，比 `pi-acp` 的 ≥20 更严；先在终端里 `pi` 登录/配好模型）与 `npm i -g pi-acp`（社区适配器）。**只装适配器不够**：预设的 `requiresBins: ["pi"]` 会让 `agentProblem()` 提前报「运行时 pi 缺失」并给出两条安装命令。`direct` 不注入 `PI_CODING_AGENT_DIR`、直接用真实文件；`managed` 下才指向副本根并 junction `skills/`、复制 `AGENTS.md`。预设用 `settingsDefaults: { quietStartup: true }` 关掉 pi-acp 当消息发出来的启动信息（用户显式设过则保留）；worker 侧 `managed` 每次派发前按该任务 agent 重备配置（否则 `--agent pi` 会拿空配置跑）；MCP 在 `managed` 走 pi 自己的 `<副本根>/mcp.json`（kiro 格式，`pi mcp list` 实测），适配器不读取 ACP `mcpServers` → `acpMcpServers: false`；`direct` 由 pi 自己读真实配置。免审批无需开关。`managed` 隔离不完整（适配器从真实 `homedir()` 读 session-map / prompts / skills）。详见 [接入-pi.md](接入-pi.md)。

> **适配器的安装口径（统一）**：**优先全局安装**（`npm i -g <适配器包>`），**不把 `npx -y` 当默认路径**。daemon 常驻、worker 每条任务起进程，两种方式的实际差别：

| 维度         | 全局安装（推荐）                         | `npx -y <包>`                                                   |
| ------------ | ---------------------------------------- | --------------------------------------------------------------- |
| 首次启动     | 装一次即可                               | 现下（适配器 + 它依赖的 agent 本体/平台二进制，常见 100 MB 级） |
| 之后每次启动 | PATH 上直接起进程（~1 s）                | 多一层 `npm exec` 解析 + **每次都要问 registry**（离线即失败）  |
| daemon 常驻  | ✅ 适合                                  | ❌ 热切换/重启时反复拉起，且要联网                              |
| 版本         | 由 `npm i -g` 固定，可复现               | 默认取 latest，静默漂移                                         |
| 出问题时     | `npm ls -g` / `where <bin>` 一眼可见     | 藏在 npm `_npx` 缓存里，难排查                                  |
| 路径判定     | 按精确文件名（Windows 上是 `<bin>.cmd`） | 走 `npx` 裸名，PATH 上永远「有」→ **不能用来判断装没装**        |

`npx` 只作为「不想装、且能接受每次联网」的兜底：`wemind brain set <agent 名> --bin npx --args "-y <包名>" --shell`。
WeMind 侧的落点：找不到适配器二进制时，`agentProblem()` 会**直接给出可粘贴的 `npm i -g …` 命令**（内置 adapter 的 `hints.install`）。原生 ACP 的 agent（如 Cline）不需要适配器。`cline-acp` 已归档，直接用 `cline --acp`。

---

## 6. 配置来源与 MCP 策略（重要差异点）

自 2026-11-13 起默认 `homeMode=direct`：WeMind 在 daemon 启动/运行期**不自动写 Agent 配置**（显式 `wemind config agent ...` 例外），Agent 直接读真实 home。技能、记忆、规则、MCP、会话库与终端完全同一份；文件式 Agent 由自己加载 MCP，`acpMcpServers` 的 Agent 也先由自己读真实配置。WeMind 只补 `overlay.mcp.extra`（并减去 `mcp.disable`），**不重发 catalog**。微信里的 `加载 / 卸载 MCP` 在 `direct` 下原样转给 Agent，由它自己决定是否/如何改配置。

`homeMode=managed` 是显式隔离选项：它使用 `BRAIN_HOME` / `<账号>/brain-home`（由 `WECHAT_BRAIN_HOME` 决定）完整复制配置，适合需要强隔离的场景。下文未特别说明时，`配置根` 指 managed 根。

两种模式的 MCP 策略不同：

1. **读真实 catalog**——两种模式都从该 Agent 的「真实」配置目录读可选名单（`catalogPath()` 用 `realHome`）；
2. **direct 不写**——Agent 真实配置里有什么就加载什么；WeMind 不维护激活集；
3. **managed 才写副本**——通过微信指令 `加载/卸载 <MCP>` 改的是账号副本里的配置文件或 ACP `mcpServers`，**不写真实 MCP 文件**；brain 默认空、worker 全量减 `wechat`；
4. **回环防护**——WeMind 自己生成的集合永久排除 `wechat`；Agent 真实配置里的微信 MCP 只告警，由用户自行删除。

实现方式是：`managed` 下把 `homeEnvVar`（kiro 是 `KIRO_HOME`）指向副本根，再按该 agent 的 MCP 约定写副本里的配置文件（kiro 是 `settings/mcp.json`，`mcpServers` 格式）；`direct` 不注入、不生成任何副本。

**注意**：这套「副本 + MCP 配置」现在**按 agent 分派**（agent 配置字段驱动，见 `brain-agents.ts`）：

- `homeEnvVar` 决定 `managed` 下把哪个环境变量指向副本根（kiro 用 `KIRO_HOME`；opencode 用 `XDG_CONFIG_HOME`）；
- `configSubdir` 决定 agent 配置目录相对副本根的位置（kiro 与 pi 空=根；opencode `opencode`；claude-code `claude`；gemini `.gemini`——它的 `GEMINI_CLI_HOME` 是「家目录」，配置目录在 `<它>/.gemini`）；
- `mcpFormat` / `mcpConfigFile` / `catalogFile` 决定 MCP 文件的结构与路径（`mcpFormat: "mcpServers"`：顶层 `mcpServers`，如 kiro 的 `settings/mcp.json`、pi 的 `mcp.json`、gemini 的 `settings.json`；`mcpFormat: "mcp.servers"`：嵌套 `mcp.servers`，如 opencode 的 `opencode.json`）。

因此：**kiro、opencode、qoder、cline、pi、gemini、Copilot 在 `managed` 下开箱支持「微信里动态加载/卸载 MCP」**（qoder 用 `QODER_CONFIG_DIR` + `settings.json` 的 `mcpServers`；cline 用 `CLINE_MCP_SETTINGS_PATH` → `cline/mcp.json`；pi 用 `<副本根>/mcp.json`；gemini 用 `<副本>/.gemini/settings.json`；Copilot 用副本的 `mcp-config.json`）；**DSH、Claude Code 与 Codex 用 `acpMcpServers: true` + `mcpDelivery: "acp"`**。不写配置文件，集合由 `toAcpMcpServers()` 转成 ACP 声明随 `session/new|resume` 下发（DSH 已真机验证；Claude Code 与 Codex 探针实测 stdio MCP 可用）。`direct` 下这些动态指令原样转给 Agent，由 Agent 自己处理；WeMind 不重发 catalog。

- 若该 agent 也用「某个 HOME 环境变量 + 兼容结构」，设对 `homeEnvVar` 即可，MCP 挂载大概率可用；
- 该 agent 完全不需要配置目录时，把 `homeEnvVar` 留空，仅做隔离 cwd。

> 简言之：**对话/工具是通用的；「动态挂 MCP」依赖该 agent 的配置约定，跨 agent 不保证开箱即用。**

---

## 6.5 继承记忆 / 规则 / 技能（按 agent 配置）

为了让微信里的大脑和你日常使用同一 agent 时读到**同样的记忆、规则、技能**，`direct`（默认）让 Agent 直接读真实目录，天然双向；`managed` 才按下面的 `inheritDirs` / `inheritFiles` 清单把「知识/记忆」类子目录链入/复制进账号副本。`managed` 下 WeMind 生成的 MCP 集永久排除 `wechat`；`direct` 发现真实配置里有微信 MCP 只告警、不阻止启动。

这一项**按 agent 配置驱动**（不同 agent 目录布局/记忆机制不同）：

| agent 配置字段 / 环境变量                                             | 含义                                                                  |
| --------------------------------------------------------------------- | --------------------------------------------------------------------- |
| 配置里的 `realHome` / `WEMIND_BRAIN_REAL_HOME`                        | 真实配置目录（catalog、managed 继承与配置指纹的来源）                 |
| 配置里的 `inheritDirs` / `WEMIND_BRAIN_INHERIT_DIRS`（逗号/空格分隔） | `managed` 下从 `realHome` 继承的子目录清单（`direct` 直接用真实目录） |
| `WEMIND_BRAIN_INHERIT=0`                                              | 关闭 `managed` 的继承                                                 |

- **kiro 已预置**：`realHome=~/.kiro`，`inheritDirs=steering,memories,skills,agents,powers,tasks,extensions`。
- **qoder 已预置**：`realHome=~/.qoder`，`inheritDirs=memory,skills,agents,commands`，`inheritFiles=AGENTS.md`。M3 实测：`memory/`（用户画像/偏好）存在并以 junction 与日常使用共享，大脑可读到真实记忆；`skills/agents/commands` 与 `AGENTS.md` 在 Qoder 1.1.78 不存在，当前是空操作，保留以便上游新增后自动生效。
- **并非「其它 agent 默认不继承」**：10 个内置预设里 **9 个**都配了 `inheritDirs`（只有 codex 例外——适配器不认副本配置目录，无从继承）。记忆机制差异靠**按 agent 配置**吸收：**单文件式记忆用 `inheritFiles`**（opencode 的 `AGENTS.md`、Claude Code 的 `CLAUDE.md`、gemini 的 `GEMINI.md`、Copilot 的 `copilot-instructions.md`），**目录式用 `inheritDirs`**（kiro 的 `steering/memories/skills/...`、cline 的 `rules/skills/agents`、qoder 的 `memory/skills/agents/commands`）。接新 agent 时按它自己的目录布局填这两个字段即可，不需要改继承机制。
- **Claude Code 已预置**：`realHome=~/.claude`，`inheritDirs=skills,agents,commands`，`inheritFiles=CLAUDE.md`；`settings.json` / `plugins/` 不继承（插件可自带 MCP，且 settings 常含网关凭据）。
- 仅当目标 agent 用「配置目录 + 目录式记忆」模型时此继承才直接可用。

## 7. 平台注意（Windows）

- 定义里的 `shell` 默认值是 `false`（直接 spawn 二进制），对 `.exe`（如 `kiro-cli.exe`）没问题；但 **10 个内置定义里 8 个显式设了 `shell: true`**，不要把它当成全局默认。
- 若某 agent 在 Windows 上是 `.cmd` / `.bat` / 经 `npx` 启动（如 `claude-agent-acp.cmd`、`gemini.cmd`、`npx.cmd`），`shell: false` 直接 spawn 会失败。本项目已支持经 shell 启动：
  - agent 定义里设 `shell: true`（内置的 claude-code / gemini / opencode / cline / copilot / deepseek / pi / codex 已设；kiro / qoder 不需要）；或运行时设 `WEMIND_BRAIN_SHELL=1`。
  - 经 shell 启动时，二进制用「裸名」让 shell 从 PATH 解析（避免带空格的全路径在 shell 下出问题）。
  - 参数由我们自己逐条加引号拼成**一条命令串**再交给 shell（`spawn-agent.ts` 的 `spawnAgent`），**不传 `args` 数组**——Node 20+ 对「`shell:true` + args 数组」会报 DEP0190（args 只按空格拼接、不做转义），参数含空格会被拆开、含 `&`/`|` 等 cmd 元字符则会被 shell 自行解释。三处启动点（对话大脑 / 任务 worker / `brain check`）都走这个入口。
- 仍可用 `WEMIND_BRAIN_BIN` 指向真正的 `.exe` / node 入口绕开 shim（则无需 shell）。

---

## 8. 验证是否接入成功

1. 启动 daemon 后，在微信给 bot 发一条消息；
2. 看该账号日志 `~/.wemind/<key>/daemon.log`，应出现：

   ```
   [wemind/wechat-daemon/acp] spawn <name> acp pid=<pid> bin=<解析到的二进制> args=[<启动参数>]
   [wemind/wechat-daemon/acp] initialized
   [wemind/wechat-daemon/acp] → session/new#... 或 session/load#...
   [wemind/wechat-daemon/acp] → session/prompt#... (idle=... cap=...)
   [wemind/wechat-daemon/acp] prompt ok <耗时>ms chunks=<n> updateTypes=[...]
   [wemind/wechat-daemon] replied to <user>: <回复前若干字>
   ```

   - 没有 `spawn` 行 / 立刻 `acp exited` → 二进制或参数不对（检查 §2 第 1、2 项）；
   - 卡在 `initialize` 超时 → 该 agent 可能不是 ACP，或参数没真正进入 ACP server 模式（检查 §2 第 4 项）；
   - `prompt ok` 出现即表示一轮成功。

3. 也可不经微信、直接验证选择与连通性：

   ```powershell
   wemind brain          # 查看：解析到哪个 agent/二进制、来源、是否可用
   wemind brain check    # 真起一个 agent 进程跑 ACP 握手（initialize + session/new）
   ```

   想直接看解析对象（不走 CLI）：

   ```powershell
   npx tsx -e "import { resolveAgent } from './packages/wechat-daemon/src/agents/brain-agents.ts'; console.log(resolveAgent())"
   ```

4. 真机验收（新接入或改了定义后逐项过）：
   - 发一条消息，日志依次出现 `spawn → initialized → session/new|load|resume → prompt ok`，微信收到回复；
   - 停掉 daemon 再启动，追问上一轮的内容，上下文还在；
   - 跑一个 30 秒以上的长任务，不会因首帧或空闲超时被误杀，进度不刷屏；
   - 发图，按定义的 `images` 正确处理（支持就描述，不支持就明确说明）；
   - 让它写一个文件，不会卡在权限请求上；
   - `wemind brain switch <name>` 热切换成功，再切回原大脑能接回旧会话；
   - `wemind task "…" --agent <name>` 能跑通，结束后进程留在池里复用，空闲 5 分钟后回收；
   - 如果要支持 managed：两个账号都切到 managed 各发一条消息，各自的 `~/.wemind/<key>/brain-home/` 下都生成了副本；在一个账号里「加载 <MCP>」后，另一个账号的 `brain-mcps.json` 不变。

---

## 9. 适用范围与限制

- 本指南覆盖「**实现 ACP 的 agent CLI**」。这是接入成本最低的一档，但**不等于零适配**：先跑能力探针，再决定是否需要改 `brain-acp.ts` / `worker-acp.ts`。
- **能力差异清单**（接入前逐条确认）：
  - **会话恢复**：有 `session/load`？只有 `session/resume`？都没有？当前客户端会按配置里的 `restore` 选 `load`/`resume`；DSH 走 `resume`，其余 agent 先 `load`，失败再试 `resume`/`new`。会话映射按 agent 分开存（`brain-sessions.json` 键 `<agent>:<userId>`，`worker-sessions.json` 键 `<agent>:task-<编号>@<userId>`），切换大脑互不覆盖，切回原大脑仍能恢复；
  - **图片**：探针看 `initialize.promptCapabilities.image` 是否为 true？false 时带图 `session/prompt` 会报 `-32602`。**结论要写进定义里的 `images` 字段**——WeMind 运行时不读这个回包（见 §4 与 [AGENTS.md「能力以 agent 定义为准」](../../AGENTS.md)），不写就等于默认支持；
  - **MCP**：走 agent 配置文件，还是 ACP `session/new` 的 `mcpServers`？支持 stdio/HTTP 哪些传输？
  - **反向请求**：是否会发 `session/request_permission` / `fs/*` / `terminal/*`？brain、worker、`brain check` 三处共用 `acp-reverse.ts` 的应答器（唯一实现）：权限请求默认 yolo 放行（`WEMIND_ACP_AUTO_ALLOW=0` 恢复逐次拒绝），未知 method 回 `-32601`，不会挂起；
  - **进度**：是否逐 token 发 `agent_message_chunk`？committed-only 时 15s 心跳会烧连发额度；
  - **Windows**：二进制是 `.exe` 还是 `.cmd`/`npx`？后者必须 `shell:true`，`binWin` 要写实际文件名。
- **不支持 ACP 的对象**（如直接调 OpenAI / Anthropic / Ollama 等 LLM HTTP API）走不了本路，需要「第二档：API 适配器」。**注意：仓库当前没有 `Brain` 接口抽象；当前建议先不抽**——ACP 是唯一实现，先不抽接口避免增加间接层；等 API 适配器真正立项时，再抽 `askBrain`/`newSession`/`restart` 契约并改 `index.ts` 调用方，然后写 HTTP 实现（自行维护多轮历史与工具循环）。纯对话容易，复刻 kiro 那样的「会用工具的 agent」相当于自造迷你 agent。该档尚未实现。
- 另：**MCP 服务模式**（`@wemind/wechat-mcp`）与本文无关且本就 agent 无关——任何支持 MCP 的客户端（Claude Desktop、Cursor、kiro IDE 等）都能直接驱动 WeMind 收发微信，不需要 daemon 这套大脑。

---

## 10. 速查

```text
选择大脑（推荐，写入磁盘持久）：
  wemind brain set <agent 名|auto> [--bin X] [--args "…"] [--shell|--no-shell] [--model X|auto] [--restart]   # 写入 <数据目录>/brain.json
  wemind brain / wemind brain check                                 # 查看 / 真机自检
  （未配置时默认 auto：按 opencode → cline → qoder → gemini → deepseek → kiro 探测已安装者）

一次性覆盖（仅本次启动的进程）：
  WEMIND_BRAIN_BIN=<二进制>
  WEMIND_BRAIN_ARGS=<进入 ACP 的参数，空格分隔>
  WEMIND_BRAIN_HOME_ENV=<配置目录环境变量名，没有则不设>

长期接入（加 agent）：
  用户本机（不用发版）：写 ~/.wemind/.agents/<名字>.json（WEMIND_AGENTS_DIR 可覆盖目录；文件名与 name 相同）
                        或 wemind agent add <包目录|package.json|定义.json> → wemind agent check <名字> → wemind brain switch <名字>
  内置开发（随包发布）：在 agents/definitions/ 加一份 <名字>.json → npm run build → wemind brain set <键>

验证：
  看 daemon.log 的 [wemind/wechat-daemon/acp] spawn / prompt ok；或 wemind brain check
  接入前先跑：wemind agent spec → wemind agent probe <bin> --draft（旧 node scripts/acp-probe.mjs 只在源码检出中兼容）
  注意：brain check 默认 60s，冷启动慢的 agent 仍可能误报
```

---

## 11. 附录：ACP 生态可接入 agent 清单（参考）

> **这不是 WeMind 的支持清单。** 下面只说明「上游有哪些 agent 实现了 ACP（或提供 ACP 适配器）」；WeMind **内置**的只有 §5 的 10 个（均已至少探针级实测：kiro/opencode/deepseek/qoder/cline/claude-code/codex/gemini/pi/copilot）。未内置的 agent 需要你按 §2–§5 自行配置、按 §8 验证——文档列出 ≠ 已适配。
>
> 来源：ACP 官方站 `agentclientprotocol.com/get-started/agents`（截至 2026 年；生态在扩大，以官方为准）。
> ACP 通用介绍见知识库笔记《ACP（Agent Client Protocol）详解》。

**原生支持 ACP（可直接配 agent/环境变量接入，理论可当 WeMind 大脑/工作机）**：

- 已内置：Kiro CLI（✅ 已实测）、OpenCode（✅ 已实测）、DeepSeek Harness（✅ 已实测）、Qoder CLI（✅ 已实测）、Cline CLI（✅ 已实测）、Gemini CLI（✅ 探针级实测 + 真机 E2E，0.66.0）。
- 未内置（示例/评估）：Goose、OpenHands、Cursor、GitHub Copilot（公开预览）、Junie（JetBrains）、Kimi CLI、Hermes Agent、Docker cagent、fast-agent、Augment Code、Factory Droid、AgentPool、AutoDev、Blackbox AI、Code Assistant、crow-cli、Minion Code、Mistral Vibe、fount、OpenClaw…

**需经适配器（CLI 本身不原生实现 ACP，需先起桥接进程）**：

- 已内置：Claude Code → `@agentclientprotocol/claude-agent-acp`（**全局安装**，旧包 `@zed-industries/claude-code-acp` 已弃用；探针级 + 真机微信单轮 E2E）；Codex CLI → `@agentclientprotocol/codex-acp`（**ACP 项目官方维护，非 OpenAI 官方**；**全局安装**，探针级 + 真机 E2E）；Pi → `pi-acp`（社区维护，**全局安装**，另需 `@earendil-works/pi-coding-agent` 本体；探针级实测 + 真机 E2E（2026-11-01））。
- 未内置：Bub → `bub-acp-server`…

> 接入任一 agent 的通用步骤见本文 §2–§5；带「适配器」的先 `npm i -g <适配器包>`（npx 只作兜底），再把 `WEMIND_BRAIN_BIN/ARGS` 指向适配器启动命令。除 §5 里已实测的内置预设（kiro / opencode / deepseek / qoder / cline，加上 gemini：探针级 + 真机 E2E（0.66.0，2026-11-01）、claude-code：探针级 + 真机微信单轮 E2E、codex：探针级 + 真机 E2E、pi：探针级 + 真机 E2E）外，均建议先实测。
>
> 远程 ACP（HTTP/WebSocket）官方仍在完善——成熟后可把工作机部署到独立/更强机器（见《受控 ACP 工作机（Worker）设计文档》）。

> **日志格式说明（2026-11-11，历史实测记录不改正文）**：本文记录的日志线索沿用当时的写法；现行运行日志统一由 `core/logging.ts` 的 `createLogger(scope)` 输出为 `[wemind/<scope>][INFO|WARN|ERROR|DEBUG] …`，全部 stderr。ACP 帧级关键线索（`spawn` / `initialized` / `session/new` / `prompt ok`）归 **INFO**（排障必须可见），`prompt FAIL` 与自愈归 **WARN**。CLI 用户输出走 stdout 的 `print()`，无前缀无级别；`wemind log --errors` 精确认 `[ERROR]/[WARN]` 标记，升级前写入的旧日志仍按关键词兼容。详见 [`AGENTS.md`](../../AGENTS.md) 与 [`repowiki/11`](../repowiki/11-开发指南.md)。
