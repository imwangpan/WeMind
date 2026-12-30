# 12 自定义 Agent

> 最后核对：2026-12-30

**一句话**：内置的 10 个不够用时，自己写一份定义文件，就能把别的 ACP Agent 接进来。

内置 Agent 的清单和“为什么会接到 Agent 上”看 [11 AI 大脑与 Agent](11-AI-大脑与-Agent.md)。

## 12.1 什么时候需要自定义

**一句话**：对方会说 ACP，但不在内置列表里，或者内置那份参数不对、要改。

| 情况                                  | 要不要自定义         |
| ------------------------------------- | -------------------- |
| 用的是内置 10 个之一，只是没装/没登录 | 不用，装好登录就行   |
| 内置那份的启动参数在你机器上不对      | 要，覆盖同名定义     |
| 新出的工具支持 ACP，内置还没有        | 要，新建一份         |
| 只有 HTTP API，没有命令行             | 接不了，不用试       |
| 命令行不支持 ACP                      | 接不了，除非有适配器 |

**边界**：

- 定义文件只描述“怎么启动、有什么能力”，不改 Agent 本身的行为。
- 需要写代码才能补的差异（特殊文件格式、凭据派生）要用 `adapter`，见 12.10。

## 12.2 从零接入：五步

**一句话**：探测拿草稿 → 补探针猜不出的字段 → 校验 → 装进定义目录 → 切过去。

**步骤**：

1. **探测**：`wemind agent probe <程序名> --args <进入 ACP 的参数> --draft`
   - 得到一份协议层草稿；`--args` 要你自己从 `--help` 里找，探针不替你猜。
   - Windows 的 `.cmd/.bat` 会自动经 shell；无扩展名的 wrapper 才需要 `--shell`。
2. **补字段**：`realHome`、`mcpFormat`、`mcpConfigFile`、凭据/继承清单这些探针推不出来，要手填。
3. **校验 schema**：`wemind agent check <文件> --schema`，先把字段名、必填项、格式问题修掉。
4. **真实握手**：`wemind agent check <文件>`，真把程序启动起来握一次手。
5. **安装并切换**：`wemind agent add <文件或包目录>`，再 `wemind agent list` 确认、`wemind brain switch <名字>` 切过去。

**边界**：

- 探针默认**不发真实 prompt**；只有 `--deep` 才会花钱，并可能写进那个 Agent 自己的会话历史。
- 装好后不要替别人自动切大脑；自己用就 `brain switch`。
- 定义文件放好后 **不用重启**：daemon 按定义目录指纹重读，下一次解析（新建/切换会话）就用新定义；`wemind config reload` 只在缓存异常或适配插件模块变了时用。

**依据**：`packages/wechat-daemon/src/cli/subcommands/cli-agent.ts` 的 `AGENT_USAGE` 与 `spec` 输出。

## 12.3 `agent probe`：先确认它真能干活

**一句话**：探针会真启动程序、握个手、开个会话，看它会不会说话。

```
wemind agent probe kiro-cli
wemind agent probe claude-agent-acp --deep          # 真发一句，看它回不回
wemind agent probe claude-agent-acp --deep --image   # 顺便试收图
wemind agent probe claude-agent-acp --deep --draft   # 输出可用的定义草稿
```

| 开关                     | 作用                          |
| ------------------------ | ----------------------------- |
| `--deep`                 | 真发一轮 prompt，而不只是握手 |
| `--image`                | 带一张 1×1 PNG 试一次         |
| `--tool`                 | 试工具调用                    |
| `--draft`                | 输出一份能直接保存的定义 JSON |
| `--timeout`              | 单步超时上限                  |
| `--keep` / `--hard-kill` | 探测完不杀进程 / 强制杀       |
| `--json`                 | 机器可读输出                  |
| `--no-mcp-test`          | 跳过 MCP 投递测试             |
| `--reject-permissions`   | 试“权限请求被拒绝”时的行为    |

**边界**：

- 探测通过 ≠ 微信里一定好用：还要过“真机一轮对话”。
- 探测结论会写进定义的 `probe` 字段；`agent list` 里那个时间就是它。
- `--deep` 会产生真实调用费用。

**依据**：`packages/wechat-daemon/src/acp/agent-probe.ts`、`packages/wechat-daemon/src/acp/brain-check.ts`。

## 12.4 定义文件长什么样：字段表

**一句话**：一个 JSON，文件名叫 `<name>.json`，字段名写错会直接报错，不会静默忽略。

**最常改的几项**：

| 字段               | 必填 | 干什么                                                                                                                       |
| ------------------ | ---- | ---------------------------------------------------------------------------------------------------------------------------- |
| `name`             | 是   | Agent 名，也是文件名、`brain.json` 的键、指令里填的名字；小写字母/数字开头，只含小写字母、数字、`.`、`_`、`-`；不能叫 `auto` |
| `bin`              | 是   | PATH 上的程序名（非 Windows）                                                                                                |
| `binWin`           | 否   | Windows 下的程序名；`.cmd` 要写全，如 `dsh.cmd`                                                                              |
| `args`             | 是   | 进入 ACP 模式的启动参数，可以是空数组                                                                                        |
| `shell`            | 否   | 是否经 shell 启动；Windows 的 `.cmd/.bat` 要 `true`                                                                          |
| `requiresBins`     | 否   | 除 `bin` 外还必须在 PATH 上的依赖（适配器常需要本体 CLI）                                                                    |
| `fallbackBinPaths` | 否   | PATH 找不到时的已知安装位置                                                                                                  |

**配置目录与隔离**：

| 字段               | 干什么                                               |
| ------------------ | ---------------------------------------------------- |
| `homeEnvVar`       | Agent 读取配置目录的环境变量名；`managed` 下指向副本 |
| `realHome`         | 真实配置目录（副本继承、指纹、危险路径判断都靠它）   |
| `configSubdir`     | 配置目录相对 `managed` 根的子路径                    |
| `inheritDirs`      | `managed` 下用 junction 链进副本的记忆/技能目录      |
| `inheritFiles`     | `managed` 下拷进副本的单文件记忆（如 `AGENTS.md`）   |
| `extraConfigFiles` | 配置目录之外、但属于该 Agent 的文件（只读）          |
| `credentialFiles`  | `managed` 下从真实目录同步的凭据文件（新的赢）       |
| `identityFiles`    | 必须与真实目录一致的标识文件（不同就覆盖）           |
| `isolateSessions`  | `managed` 下把会话存到账号目录                       |

**MCP 与能力**：

| 字段                           | 干什么                                                               |
| ------------------------------ | -------------------------------------------------------------------- |
| `mcpDelivery`                  | `acp`（随会话下发）或 `config`（写配置文件）                         |
| `mcpFormat`                    | MCP 文件格式；内置只认 `mcpServers`、`mcp.servers`、`dshProfileYaml` |
| `mcpConfigFile`                | MCP 配置文件相对配置目录的路径                                       |
| `acpMcpServers`                | 该 Agent 是否接受会话里的 `mcpServers`                               |
| `restore`                      | `load` 或 `resume`；都不支持就退化为新建会话                         |
| `replayOnLoad`                 | 恢复后仍异步回放历史，要等安静再提问                                 |
| `images`                       | 是否收图（默认 `true`）                                              |
| `sessionMode`                  | 会话建立后 `session/set_mode` 切到的模式（免审批）                   |
| `model` / `modelArg`           | 默认模型；不支持 `set_config_option` 时追加到启动参数                |
| `firstFrameMs` / `heartbeatMs` | 首帧超时、静默心跳的覆盖值                                           |

**其他**：

- `env` / `envDefaults`：`managed` 下注入的环境变量；`envDefaults` 在父进程已设时以父进程为准。
- `settingsBase` / `settingsDefaults`：整份复制的设置文件及其默认键。
- `realProfile`、`kiroEngine`：特定 Agent 的专用语义，由 adapter 解释。
- `notes`：写给维护者看的说明，不影响行为，`agent show` 会打印。

**边界**：

- 完整字段、必填项和“怎么找值”以 `wemind agent spec` 的输出为准，那张表由代码里的定义结构生成。
- 已经废弃/改名的字段不会兼容；`schemaVersion` 对不上直接拒绝（fail-closed）。
- 同名会**整条覆盖**内置定义，不做字段合并——少写一项就是真的没有。

**依据**：`packages/wechat-daemon/src/agents/agent-definition.ts`、`wemind agent spec` 输出。

## 12.5 校验：`agent check`

**一句话**：先查格式，再真握手；两关都过才算能用。

```
wemind agent check my-agent.json --schema   # 只查格式，不起进程
wemind agent check my-agent.json            # 真握手
wemind agent check kiro                     # 查一个已装的定义
```

**你会看到**：

- 成功：一行结论 + 探测到的能力（会话恢复、收图、MCP）。
- 失败：指出第几个字段、哪个值不合法，或握手的哪一步超时。

**边界**：

- `--schema` 不启动程序，适合反复改字段时快速迭代。
- 真握手会启动进程；超时用 `--timeout` 控制。
- 校验通过只是“定义合法 + 能握手”，不代表任务能跑通。

**依据**：`packages/wechat-daemon/src/acp/brain-check.ts`、`packages/wechat-daemon/src/agents/agent-definition.ts:parseAgentDefinition`。

## 12.6 安装与移除

```
wemind agent add ./my-agent            # 目录，内含 package.json 或定义.json
wemind agent add ./my-agent.json       # 直接给定义文件
wemind agent remove my-agent
```

**你会看到**：`add` 会打印装到哪个文件；`remove` 只能删“本机/数据包”的定义，内置的删不掉（也不该删）。

**边界**：

- 安装目录是 `<总根>/.agents/`（默认 `C:\Users\<你>\.wemind\.agents\`），**整机共享**，不属于某个账号。
- 同名会整条覆盖内置定义；想恢复内置的，把自定义文件删掉即可。
- 用 `WEMIND_AGENTS_DIR` 可以换目录，但整机共享的语义不变。

**依据**：`packages/wechat-daemon/src/cli/subcommands/cli-agent.ts`、`packages/wechat-daemon/src/agents/agent-registry.ts:agentsDir`。

## 12.7 常见错误

| 现象                            | 原因                                                   | 怎么办                                                                                 |
| ------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `agent list` 里显示「定义损坏」 | JSON 语法错、字段名不认识、`schemaVersion` 不对        | 按提示的文件和第一条问题改；再 `agent check`                                           |
| 握手超时                        | 参数不对（没进 ACP 模式）、程序要交互登录              | 先手动跑一遍那个程序；确认 `args`                                                      |
| 启动报“找不到程序”              | `bin`/`binWin` 写错，或不在 PATH                       | `where.exe <名字>`；或用 `fallbackBinPaths`                                            |
| Windows 上起不来                | `.cmd/.bat` 没设 `shell: true`，或 `binWin` 没写扩展名 | 补 `shell` 和完整文件名                                                                |
| 收图后模型说看不见              | `images` 没写 `false`，WeMind 把图发过去了             | 定义里设 `images: false`，会提前友好拒绝                                               |
| MCP 装上了但没生效              | `mcpDelivery` 选错，或格式不支持                       | 用 `acp` 或写对 `mcpFormat`/`mcpConfigFile`                                            |
| 定义改了没反应                  | 运行中进程/会话用的是旧定义，或文件不在定义目录        | 确认定义在 `~/.wemind/.agents/` 且文件名 = `name`；新开会话/任务重试；`--key` 指定账号 |

**依据**：`packages/wechat-daemon/src/agents/agent-definition.ts`、`packages/wechat-daemon/src/agents/agent-registry.ts`。

## 12.8 `agent guide`：先拿本机接入步骤

**一句话**：一条命令打印本机的接入流程、当前实际可用的命令写法，以及可粘贴给 Agent 的一句话模板。

```bash
wemind agent guide
wemind agent guide --message   # 给出一段可以粘贴给 Agent 的话
wemind agent guide --json      # 机器可读
```

**边界**：

- 只读输出，不探测、不安装、不切换大脑。
- 输出里的命令按当前调用方式回显（源码运行会写成 `node …/cli.js`，全局安装是 `wemind`）。
- 控制 MCP 也提供同名只读工具 `wemind_agent_guide`，方便本机 Agent 先查再问。

**依据**：`packages/wechat-daemon/src/agents/agent-guide.ts`、`packages/wechat-daemon/src/cli/subcommands/cli-agent.ts`。

## 12.9 `agent verify`：一条命令验到底

**一句话**：不走完“能握手”就切换，而是把定义、握手、真实任务和日志四步一次验完。

```bash
wemind agent verify 我的agent          # 定义 → 握手 → 真实任务首轮 → 日志四行；默认不切换大脑
wemind agent verify 我的agent --switch # 全部通过后才切换
wemind agent verify 我的agent --deep   # 顺带做一次真实对话检查
wemind agent verify 我的agent --wait 60 --json
```

**你会看到**：`✅ agent verify：<名字>（共 4 步，4 步通过）`，下面分步列出四行；失败时标出第一个 ❌ 和没跑到的步骤。

**边界**：

- 会真的派一个「只回复 OK」的任务并在 `daemon.log` 里核对 `spawn → initialized → session/new ok → prompt ok` 四行；默认不切换大脑，`--switch` 存在且通过后才走第五步切换。
- 默认只动目标账号；`--key <key|label>` 指定账号。
- 不等同于真机微信对话验收：图片、媒体、真实模型质量仍要另外确认。
- 相关参数见 `wemind agent verify --help`；`--wait` 是等任务首轮结果的秒数。

**依据**：`packages/wechat-daemon/src/cli/subcommands/cli-agent-verify.ts`。

## 12.10 最后手段：写 adapter

**一句话**：有些差异不是“填个字段”能解决的，要用代码补。这是逃生舱，不是常规做法。

**什么时候需要**：

- Agent 的配置文件格式不是三种内置格式之一。
- 启动前要生成/改写某个文件（比如把会话目录指到账号目录）。
- 凭据不是简单复制，要按规则派生。
- 引擎版本不同，启动参数要变。

**边界**：

- adapter 是一个模块，定义里用 `adapter: "builtin:<名字>"` 或路径引用；`agent list` 会显示 `adapter：…（会执行代码）`。
- adapter 只能补“文件格式、启动前准备、引擎差异”，不能接管会话恢复、回合、权限应答或安全名单。
- 写 adapter 要改代码、加测试，不是用户侧配置。

**依据**：`packages/wechat-daemon/src/agents/adapters/`、`AGENTS.md` 硬约束“能力以 agent 定义为准”。

## 相关文档

- [接入其它 ACP Agent](../接入方案/接入其它-ACP-Agent.md)：从零接入一个新 Agent 的长文。
- [代码地图](../ai/代码地图.md)：adapter、定义加载、探测器的代码入口。
- [09 MCP 形态](09-MCP-形态.md)：`mcpDelivery` 的另一种投递方式。
