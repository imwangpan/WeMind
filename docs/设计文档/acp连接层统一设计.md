# ACP 连接层统一设计（6.2）

> 最后核对：2026-12-19 ｜ 状态：已实施（2026-12-01），2026-12-19 补 brain-check 接入与连接层边界记录；实施记录见 §6。目标是把「和 agent 进程说话」收敛成一套实现。

## 0. 先看结论

现在协议细节已经集中在 `packages/wechat-daemon/src/acp/protocol/acp-connection.ts`：帧解码、请求/回合超时、模型与模式设置、回放静默都在这里，brain 和 worker 都在用。

真正重复的是**协议下面那一层「进程 + 连接」**：

- `acp/brain-acp.ts`：常驻一个 brain，负责热切换、自检、进程身份；
- `tasks/worker-acp.ts`：每条连接一个进程，负责进程池复用、任务会话；
- `acp/agent-probe.ts`：临时起一个进程做探针，超时/退出处理又是另一套；
- `cli/process-lifecycle.ts`：停 daemon 时按进程树杀，和上面三处的 kill 逻辑各写各的。

本设计只收敛这一层：**进程的 spawn / 写帧 / 读帧 / 退出 / 杀树** 只保留一份，brain、worker、probe 用组合复用它；会话、回合、模型、切换仍留在各自模块。

## 1. 现状盘点

### 1.1 三套 ACP 客户端

| 模块                  | 生命周期                 | 关键差异                                                                |
| --------------------- | ------------------------ | ----------------------------------------------------------------------- |
| `acp/brain-acp.ts`    | 常驻单进程               | `withBrainOp` 串行、热切换、`brain-sessions.json`、`waitWhileSwitching` |
| `tasks/worker-acp.ts` | 每连接一进程，进程池持有 | `task-<编号>@<用户>` 会话键、复用/回收、任务 cwd                        |
| `acp/agent-probe.ts`  | 临时进程，探完即杀       | 探针超时短、不需要会话持久化、要收集 stdout/stderr                      |

三处都在做：`spawnAgent()`、手写 stdin、`LineDecoder`、pending 表、exit/error 监听、kill。改一个超时或一个 Windows 杀进程细节，要改三处。

### 1.2 四条杀进程路径

- `brain-acp.ts`：`taskkill /T /F` 或 `child.kill()`，再 `disposeAgentProcess()`；
- `tasks/worker-acp.ts`：同样的 Windows/POSIX 分支，再清本连接会话；
- `acp/agent-probe.ts`：`disposeAgentProcess()` + 超时补杀；
- `cli/process-lifecycle.ts`：`killProcessTrees()` 先收集后代，POSIX 叶子往根 `SIGTERM`，再 `SIGKILL`；Windows `taskkill /T /F`。

### 1.3 core 里的重复

`wechat-ilink-core` 是 iLink HTTP 内核，不是 ACP 进程库。它目前没有第二套 ACP 进程实现；6.2 要收的是：

- 确认哪些导出只有测试或没有任何调用方（逐个用 `rg` 查，不按名字猜）；
- 不为了「看起来干净」删掉 `parseJsonWithLosslessIds`、`compareMessageIds` 这类协议必需但调用点少的函数；
- 真正重复的连接/会话状态逻辑，优先并入 `api/client.ts` 的内部 helper，不新增公开面。

## 2. 设计

### 2.1 新增 `acp/protocol/acp-process.ts`

一个类只负责「一个 agent 子进程」：

```ts
export interface AcpProcessOptions {
  agent: { bin: string; args: string[]; shell?: boolean };
  cwd: string;
  env: NodeJS.ProcessEnv;
  onFrame: (frame: any) => void;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null }) => void;
  onStderr?: (chunk: string) => void;
  onError?: (error: Error) => void;
  onStdinError?: (error: Error) => void;
  onUnparsedLine?: (line: string) => void;
}

export class AcpProcess {
  spawn(): void;
  write(payload: Record<string, unknown>, onError?: (error: Error) => void): boolean;
  kill(): void;
  dispose(): void;
  waitForExit(timeoutMs?: number): Promise<void>;
  get child(): ChildProcessWithoutNullStreams | undefined;
  get pid(): number | undefined;
  get alive(): boolean;
}
```

职责边界：

- `spawn()` 用 `spawnAgent()`，设 `NoDefaultCurrentDirectoryInExePath` 等既有平台处理；一个实例只允许 spawn 一次；
- 每个进程自己的 `LineDecoder`，不共享；
- stdout 回调先判 `child === this.child`，旧进程的残留帧直接丢；
- `write()` 内部走 `writeAcpFrame()`，写不进去时同步回调 `onError` 并返回 false，由上层 reject 对应 pending；
- `kill()` 统一走 `shared/process/kill-tree.ts`，只结束进程；`dispose()` = kill + destroy 三路 stdio + unref，供 probe / 自检复用；
- `onStdinError` 只在调用方显式传入时才挂 `stdin.on("error")`，brain / worker 保持原来只靠 exit / error 收尾的行为。

写帧失败还有一份共用实现：`acp-connection.ts` 的 `writeRequestFrame(proc, payload, pending, onUnhandledError?)`。按 payload 的数字 `id` 找到 pending，先 `clear()` 再删除并 reject；没有数字 id 的帧（反向请求应答）交给 `onUnhandledError` 记日志。brain 与 worker 的 `host.write` 都走它，不再各自写「写失败只打日志、请求挂到超时」的版本。

### 2.2 新增 `shared/process/kill-tree.ts`

```ts
export function killChildProcess(child: KillableChild | undefined, opts?: KillTreeOptions): void;
export function killProcessTree(pid: number, opts?: KillTreeOptions): void;
export function killProcessTrees(
  pids: Array<number | null | undefined>,
  opts?: KillTreeOptions,
): void;
export function descendantPids(pid: number): number[];
```

- `killChildProcess`：Windows 有 pid 就 `taskkill /PID <pid> /T /F`，失败或没有 pid 回退 Node 的 `child.kill()`；POSIX 收集后代后直接整棵树 `SIGKILL`。ACP 回合无法优雅取消，热路径不等 SIGTERM 的 800ms 宽限期。
- `killProcessTrees`：先按 `alive` 过滤、去重；Windows 逐 pid `taskkill /T /F`；POSIX 用 `descendantPids()` 收集后代（叶子到根）再带上自己，先 `SIGTERM`，等 800ms，仍存活的补 `SIGKILL`。
- `killProcessTree(pid)` 是单 pid 的转调；`descendantPids()` 从 `cli/process-lifecycle.ts` 搬来，`process-lifecycle` 继续 re-export 给 `manage.test.ts`。
- `KillTreeOptions` 的 `platform` / `taskkill` / `alive` 只用于单测注入，生产调用不传。

### 2.3 brain / worker / probe 怎么改

- **brain**：`AcpHost` 保留；内部把 `spawn + stdout + stdin + exit` 换成 `AcpProcess`，`pending` / `sessionId` / 切换状态仍留在 `brain-acp.ts`。`reset()` 调 `AcpProcess.kill()`，不改原来的「重置后再 spawn」顺序。
- **worker**：同样用 `AcpProcess`；`worker-acp.ts` 只保留任务侧差异（cwd、会话键、进程池归还、`WECHAT_BRAIN_HOME` 等），不再自己写 stdin/stdout/exit；`kill()` 里先摘进程再清连接状态。
- **probe**：`ProbeClient` 改成 `AcpProcess` + 探针专用 pending 超时；探完统一 `dispose()`，`waitForExit()` 等第一个探针真退出再起第二个。
- **process-lifecycle**：`killProcessTrees()` 改为调 `kill-tree.ts` 的统一实现，保留「先身份校验再杀」的顺序。
- **dispose-agent**：只保留 destroy 三路 stdio / unref，杀进程部分改调 `killChildProcess()`。

### 2.4 core 导出清理

先做审计脚本/一次性 `rg` 清单，不直接删：

1. 列出 `packages/wechat-ilink-core/src/index.ts` 的每个导出；
2. 排除 `wechat-mcp`、`wechat-daemon`、测试、`dist` 的引用；
3. 只对「零引用且不属于协议契约」的导出标 `@internal` 或移到 `src/internal/`；
4. `parseJsonWithLosslessIds`、`compareMessageIds`、`ILinkError` 等协议函数即使调用点少也保留。

## 3. 实施顺序（每步一个提交）

以上 8 步均已实施，未提交（等评审后按步骤提交）。第 1 步文件名采用 `kill-tree.ts`；第 7 步只出审计清单，没有改 core（见 §6）。

1. `kill-tree.ts` + 单测（Windows 分支 mock，POSIX 用子进程树）。
2. `AcpProcess` + 单测（写失败、旧进程残留帧、dispose 幂等）。
3. brain 接入 `AcpProcess`，跑 brain/switch/check 测试。
4. worker 接入 `AcpProcess`，跑 worker-pool/task 测试。
5. probe 接入，跑 agent probe 测试。
6. process-lifecycle 接入 `killProcessTrees`，跑 manage/stop 测试。
7. core 导出审计，只改确认零引用的项。
8. 删旧 helper，跑全量 `npm run verify`。

## 4. 不做的事

- 不把 brain 和 worker 合成一个类：它们的生命周期、会话持久化、进程池语义不同，硬合并会把差异塞进 `if (isBrain)`。
- 不把 `acp-connection.ts` 的请求/回合状态机搬进 `AcpProcess`：协议状态机已经稳定，本次只换进程层。
- 不动 `acpMcpServers` / `mcpDelivery` / 权限应答；那些是 agent 定义与反向请求的边界。
- 不删除 core 的协议函数来「减少导出」；只处理零引用且明确不是契约的项。

## 5. 验证

- 单测：`kill-tree.test.ts`（Windows taskkill 分支、回退、POSIX 真子进程树）、`acp-process.test.ts`（写失败、残留帧、dispose 幂等）、`acp-connection.test.ts`（`writeRequestFrame`）；
- 回归：`brain-switch`、`brain-check`、`worker-pool`、`task-manager`、`agent-probe`、`manage` 全过；
- Windows 真机：`taskkill /T /F` 分支在单测里用注入替身覆盖，本机未用真实残留进程树验证；
- POSIX：孙进程是否被整棵树 `SIGKILL` 收掉由 `kill-tree.test.ts` 的真子进程用例覆盖（Windows 上跳过）；`wemind stop` 的 `SIGTERM→SIGKILL` 路径由注入信号用例覆盖；
- `npm run typecheck`、`npm run lint`、`npm run format:check`、`npm test`、`npm run verify` 全绿。

## 6. 实施结果

新增：

- `packages/wechat-daemon/src/shared/process/kill-tree.ts` + `kill-tree.test.ts`；
- `packages/wechat-daemon/src/acp/protocol/acp-process.ts` + `acp-process.test.ts`。

修改：

- `acp/brain-acp.ts`、`tasks/worker-acp.ts`、`acp/agent-probe.ts`：接入 `AcpProcess`，删各自的 spawn / LineDecoder / stdin / stdout / exit / kill；
- `acp/brain-check.ts`（2026-12-19）：接入 `AcpProcess` + `createAcpHost` / `handleAcpFrame` / `requestAcp`，删掉手写 spawn / stdout 解析 / pending 表 / 反向请求应答；
- `acp/protocol/acp-connection.ts`（2026-12-19）：新增 `createAcpHost`（组装 pending、回合状态、收帧计数与统一写帧）与 `failPending`（连接断开时统一 reject 在途请求），`requestAcp` 支持自定义超时文案；brain / worker / brain-check 共用 pending 清理；
- `acp/protocol/acp-process.ts`（2026-12-19）：`alive` 兼容测试替身没有 `exitCode` 字段的情况；
- `acp/protocol/acp-connection.ts`：新增 `writeRequestFrame`；
- `shared/process/dispose-agent.ts`、`cli/process-lifecycle.ts`：杀进程改走 `kill-tree.ts`；
- `acp/protocol/acp-connection.test.ts`：补 `writeRequestFrame` 用例。

行为保持：pending reject 文案、brain / worker 的会话清理与进程池归还、probe 的 `[stdout 非 JSON]` 与 `[stderr]` 记录、探针两轮之间的等待、`process-lifecycle` 的身份校验顺序都没有改。

brain / worker 的边界（2026-12-19 明确）：

- **共用**：`AcpProcess` 负责进程 spawn / stdio / 退出 / 树杀；`acp-connection.ts` 负责帧分类、`AcpHost` pending 请求/响应、反向请求应答、回合状态与写帧失败处理；
- **brain 自己管**：常驻单例、热切换与切换等待、按用户的会话映射、会话用量/耗时、PID 记录；
- **worker 自己管**：每条连接一个实例、进程池复用/回收、任务会话键、任务 cwd、按会话停止与插话；
- **probe 自己管**：临时进程、探针超时与 stdout/stderr 收集；
- **brain-check 自己管**：临时配置副本、超时与清理，不进入 daemon 生命周期。

core 导出审计：`packages/wechat-ilink-core/src/index.ts` 仍是 17 个 `export *`。逐个 `rg` 后，零外部引用的导出分两类：

- 协议/公共契约：`parseJsonWithLosslessIds`、`normalizeMessageId`、`ILinkError`、`classifyILinkCode`、`describeILinkCode`、`ILINK_RET`、`ILINK_ERRCODE`、`buildClientVersion`、`buildBaseInfo`、`getUploadUrl`、`TransportErrorInfo` 等；
- 公共类型/模块内 helper：`BaseInfo`、`TextItem`、`CDNMedia`、`SourceOrigin`、`StackSourceMap`、`QrLoginState`、`UploadMediaType` 等。

两类都保留：前者是协议契约，后者要么被同模块函数签名引用、要么属于 `export *` 的公开类型面。没有发现「零引用且明确不是契约」的项，因此没有加 `@internal`，也没有移动文件。

## 7. 风险与未覆盖

- 单测里的 `AcpProcess` 用 mock 的 `spawnAgent`，没有起真实 agent 进程；真实进程路径由现有 brain/worker/probe 回归覆盖。
- Windows 上的 `taskkill` 真实退出码只做了注入替身测试；本机没有构造残留进程树做端到端验证。
- POSIX 真子进程树测试在 Windows 跳过，需要在 Linux/macOS CI 或真机再跑一次。

## 8. 待评审的问题（已定）

1. `write()` 保留布尔返回值，并额外接 `onError` 回调：上层既能同步知道没写进去，也能按 id reject pending。
2. 放 `shared/process/kill-tree.ts`：brain / worker / probe / process-lifecycle 都用，不局限 ACP。
3. probe 已接入 `AcpProcess`：它同样有 Windows 杀进程和旧 stdout 帧问题，独立实现没有收益。
