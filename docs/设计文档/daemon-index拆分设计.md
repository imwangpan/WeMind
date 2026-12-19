# daemon/index.ts 拆分设计

> 状态：文件拆分已实施（2026-12-01）；§2.1 的状态对象化已实施（2026-12-19）。
>
> 本文保留设计与实施记录；现行代码以 `packages/wechat-daemon/src/daemon/` 为准。

## 1. 为什么要拆

`packages/wechat-daemon/src/index.ts` 现在 2016 行，同时承担：

| 行段      | 职责                                                                             |
| --------- | -------------------------------------------------------------------------------- |
| 1–175     | 入口 import、core/daemon/acp/agents/tasks 的依赖汇总                             |
| 175–390   | typing/reply、发送错误、连发额度、进度计划、`SendPipeline` 组装、回合状态        |
| 390–792   | `handleMessage()`：一条消息从路由、鉴权、媒体、快车道到大脑回合的完整流程        |
| 793–944   | 两条内存队列（msg/fast）与唤醒、收件人媒体路由、任务投递、附件等待               |
| 944–1178  | `pollerLoop()`：长轮询、批处理、token/游标、入队                                 |
| 1179–1515 | `fastLoop()` / `handleFastItem()`：控制指令、任务指令、取消/列表/继续            |
| 1516–1620 | `mainLoop()`：串行消费大脑队列、切脑门、交接、回合收尾                           |
| 1620–1765 | pid 读取、出站媒体回复、敏感附件补发、收件人 TTL 清扫                            |
| 1766–2016 | `runDaemon()`：单实例、预加载、seed、账号、MCP、轮询/快车道/任务循环、信号与退出 |

拆分目标：

1. 入口只保留启动编排；一条消息、一个循环、一种通道各自有明确归属。
2. 模块级可变状态和启动时读的环境变量都收进显式对象，不再靠 import 顺序。
3. 行为不变：现有测试、日志、退出码、用户可见文案都不变。
4. 先拆 `index.ts`，再在干净边界上做 6.2（连接层统一）和 6.3（文件通道统一）。

不做的事：

- 不顺手改协议、重试、文案、环境变量。
- 不把 `daemon-routing.ts` / `send-pipeline.ts` 已有的纯函数再搬一遍。
- 不为了“看起来分层”引入新框架或依赖注入容器。

## 2. 目标结构

```text
src/
  index.ts                    入口 + 兼容 re-export（目标 ≤ 80 行）
  cli.ts                      不变：`daemon` 钩子调 runDaemon()
  daemon/
    daemon-context.ts          DaemonContext / TurnState / RuntimeConfig 类型与构造
    queues.ts                  WorkQueue<T>，含丢唤醒保护
    turn-policy.ts             纯函数：进度计划、工具结束判断、并行任务提示
    turn-reply.ts              typing/reply/发送错误/SendPipeline 组装
    turn.ts                    handleMessage()
    poller.ts                  pollerLoop()、批处理与入队
    fast-lane.ts               fastLoop()、handleFastItem()
    worker-loop.ts             mainLoop()、任务投递、收件人批次
    reply-media.ts             sendReplyMedia()、敏感附件补发、TTL 清扫
    boot.ts                    runDaemon() 的启动编排
```

`daemon/` 下已有 `daemon-routing.ts`、`daemon-control.ts`、`media-route.ts`、`messaging/*`，新文件只放“从 index 搬出来的东西”，不重复它们。

### 2.1 状态与配置归属

> 2026-12-19 已实施：`DaemonContext` / `RuntimeConfig` / `TurnState` 在 `daemon-context.ts`，由 `boot/index.ts` 组装一次后显式传给 poller、快车道、主循环与回合；`boot/context.ts` 只剩 logger，`fast-lane.ts` 不再另读媒体环境变量。同日补齐了安全放行、打字态票据、入站媒体清理三类关联状态，全部改为每 daemon 实例一份并经 `DaemonContext` 注入。

运行期共享状态与归属：

| 状态                                                      | 归属                                                            |
| --------------------------------------------------------- | --------------------------------------------------------------- |
| `turn.active` / `turn.warnedSettingsProblem`              | `DaemonContext.turn`（`TurnState`）                             |
| `homeModeAtBoot`                                          | `DaemonContext.homeModeAtBoot`（启动时定一次，之后只读）        |
| `msgQueue` / `wakeWorker`                                 | `boot` 创建的 `WorkQueue<QueuedMsg>`，传给 `worker-loop`        |
| `fastQueue` / `wakeFast`                                  | `boot` 创建的 `WorkQueue<QueuedMsg>`，传给 `fast-lane`          |
| `mediaRoute`                                              | `DaemonContext.mediaRoute`（`boot` 构造）                       |
| 打字态票据表（原 `typingTickets` 模块 Map）               | `DaemonContext.typingTickets`（`TypingTicketStore` 实例）       |
| 敏感放行窗口与待补发队列（原 `sensitive-allow` 模块状态） | `DaemonContext.sensitiveAllow`（`SensitiveAllowStore` 实例）    |
| 入站媒体清理节流表（原 `lastPruneByDir` 模块 Map）        | `DaemonContext.inboundMediaPruner`（`InboundMediaPruner` 实例） |

`agent-slot.ts` 的 `slots` 是**进程级 agent 槽位注册表**：热切脑要跨 daemon 调用链改当前 agent，且懒解析/记忆化需要进程内共享，故保留模块级并有唯一写入入口 `setAgent` / 测试清理 `resetSlotsForTest`，不塞进某个 daemon 实例；设计新状态时不要把这类进程级缓存与业务运行态混为一谈。

模块加载时读的环境变量也要一起处理，否则“所有配置都在 boot 读”这句话不成立：

| 变量                                            | 现在                            | 拆分后                                                                                                        |
| ----------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `WECHAT_CONSEC_SEND_LIMIT`                      | `index.ts:265` 模块常量         | `RuntimeConfig.consecLimit`                                                                                   |
| `WECHAT_TOOL_PROGRESS_ITEMS`                    | `index.ts:269` 模块常量         | `RuntimeConfig.toolProgressItems`                                                                             |
| `WECHAT_MIN_SEND_GAP_MS`                        | `index.ts:372` 建 pipeline 时读 | `RuntimeConfig.sendGapMs`                                                                                     |
| `WEMIND_MEDIA_RECIPIENT_TTL_MS`                 | `index.ts:830` 建 `MediaRoute`  | `RuntimeConfig.mediaRecipientTtlMs`                                                                           |
| `WEMIND_MEDIA_FLUSH_DEBOUNCE_MS`                | `index.ts:835` 模块常量         | `RuntimeConfig.mediaFlushDebounceMs`                                                                          |
| `WEMIND_TASK_SCAN_MS`                           | `index.ts:1617` 模块常量        | `RuntimeConfig.taskScanMs`                                                                                    |
| `WECHAT_BRAIN_HEARTBEAT_MS`                     | `index.ts:439` 每回合读         | `RuntimeConfig.heartbeatOverrideMs`（启动时快照一次，运行期改 env 需重启；每回合仅按当前 Agent 预设解析心跳） |
| 空闲 poller 心跳（`WEMIND_POLL_HEARTBEAT_MIN`） | `idle-beat.ts` 每回合读         | `RuntimeConfig.pollIdleBeatMs`（启动快照）                                                                    |

`WECHAT_OWNER_ID` 仍在 `runDaemon` 里读；它已经是启动期局部值。`WECHAT_MEDIA_TTL_DAYS` / `WECHAT_MEDIA_MAX_MB`、附件大小上限、长回复阈值等仍在模块首次加载时读取常量（进程内固定、改后需重启），不在 `RuntimeConfig` 中逐实例可变。

`DaemonContext` 不装“所有东西”，只装运行期共享的引用与状态：

```ts
export type TurnState = {
  active: { from: string; token?: string; runId: string } | null;
  warnedSettingsProblem: string;
};

export type RuntimeConfig = {
  consecLimit: number;
  toolProgressItems: boolean;
  sendGapMs: number;
  mediaRecipientTtlMs: number;
  mediaFlushDebounceMs: number;
  mediaFlushDebounceMaxMs: number;
  taskScanMs: number;
  pollIdleBeatMs: number;
  heartbeatOverrideMs: number | undefined;
  heartbeatDefaultMs: number;
};

export type DaemonContext = {
  account: AccountData;
  owner: string;
  sends: SendPipeline;
  state: ServerState;
  config: RuntimeConfig;
  homeModeAtBoot: HomeMode;
  mediaRoute: MediaRoute;
  turn: TurnState;
  typingTickets: TypingTicketStore;
  sensitiveAllow: SensitiveAllowStore;
  inboundMediaPruner: InboundMediaPruner;
};
```

### 2.2 依赖方向

固定为：

```text
boot
 ├─> poller
 ├─> fast-lane ──> worker-loop ──> turn ──> turn-reply / reply-media
 ├─> worker-loop
 └─> turn
```

规则：

- `turn.ts` / `turn-reply.ts` 不 import 任何 loop。
- `reply-media.ts` 不 import `turn.ts`；接收 `sends`、`ctxToken`、`consecLimit` 与 `SensitiveAllowStore` 实例，不持有模块级状态。
- `worker-loop.ts` 可以 import `turn.ts`；`fast-lane.ts` 可以 import `worker-loop.ts` 的 `deliverPending`；反过来不允许。
- `boot.ts` 是唯一组装 `DaemonContext`、两条 `WorkQueue` 和定时器的地方。
- `queues.ts` / `daemon-context.ts` 不 import 任何业务模块。

### 2.3 模块接口（草案）

```ts
// queues.ts
export class WorkQueue<T> {
  push(item: T): void;       // 入队；有空等的 take 就唤醒
  take(): Promise<T>;        // 空队列时挂起
  get length(): number;
}

// daemon-context.ts
// 字段见 §2.1 的 RuntimeConfig / DaemonContext 定义；队列、typingTickets、sensitiveAllow、inboundMediaPruner 均由 boot 创建。

// turn-reply.ts
export function createSendPipeline(account: AccountData, config: RuntimeConfig): SendPipeline;
export async function reply(...): Promise<void>;
export async function setTyping(...): Promise<void>;
export function handleSendError(...): void;

// turn-policy.ts
export function shouldSendToolEnd(...): boolean;
export function planProgressEmission(...): ProgressPlan;
export function parallelTaskHint(...): string;

// turn.ts
export async function handleMessage(ctx: DaemonContext, item: QueuedMsg): Promise<boolean>;

// poller.ts
export type PollerDeps = { ctx: DaemonContext; mainQueue: WorkQueue<QueuedMsg>; fastQueue: WorkQueue<QueuedMsg>; isAllowed: (from: string) => boolean; trySteer?: (from: string, text: string) => Promise<boolean> };
export async function pollerLoop(deps: PollerDeps): Promise<void>;

// fast-lane.ts
export type FastLaneDeps = { ctx: DaemonContext; queue: WorkQueue<QueuedMsg>; mainQueue: WorkQueue<QueuedMsg>; delegation: TaskDelegation };
export async function fastLoop(deps: FastLaneDeps): Promise<void>;

// worker-loop.ts
export type MainLoopDeps = { ctx: DaemonContext; queue: WorkQueue<QueuedMsg>; delegation: TaskDelegation };
export async function mainLoop(deps: MainLoopDeps): Promise<void>;
export function deliverPending(...): Promise<void>;
export function purgeMediaRouteForStopped(...): number;

// reply-media.ts
export async function sendReplyMedia(to: string, answer: string, sends: SendPipeline, ctxToken: () => string | undefined, consecLimit: number, sensitiveAllow: SensitiveAllowStore): Promise<{ text: string; mediaCount: number }>;
export async function releasePendingSensitive(sends: SendPipeline, to: string, ctx: string | undefined, consecLimit: number, sensitiveAllow: SensitiveAllowStore): Promise<{ sent: number; failed: number }>;
export function sweepMediaRecipients(...): void;

// boot.ts
export async function runDaemon(): Promise<void>;
```

`QueuedMsg` 放在 `daemon-context.ts`（或单独 `queues.ts`），不要留在 `index.ts`。

`index.ts` 只做：

```ts
export { runDaemon } from "./daemon/boot.js";
export {
  brainErrorMessage,
  brainFailurePlan,
  isFastLane,
  parseBrainEscape,
  parseControl,
  parseTaskControl,
  parallelTaskHint,
  planProgressEmission,
  shouldResumeInBrainQueue,
  shouldSendToolEnd,
} from "./daemon/turn-policy.js"; // 先保留给 index.test.ts，迁完测试后删
```

## 3. 迁移顺序（每步一个提交，行为不变）

1. **纯函数**：`shouldSendToolEnd` / `planProgressEmission` / `parallelTaskHint` 等移到 `daemon/turn/turn-policy.ts`；`turn.ts` 和 `index.ts` 只 re-export。跑 `index.test.ts`。
2. **context + 队列**：新增 `daemon-context.ts`、`queues.ts`；把环境变量按 §2.1 收进 `RuntimeConfig`；`msgQueue`/`fastQueue` 换成 `WorkQueue`。这一步只建立对象，不搬循环。
3. **回复与媒体**：`setTyping`/`reply`/`handleSendError`/`createSendPipeline` → `turn-reply.ts`；`sendReplyMedia`/敏感补发/TTL 清扫 → `reply-media.ts`。
4. **回合**：`handleMessage()` → `turn.ts`。这是最大的一步（约 400 行），只移动代码；前后用 `git diff -w` 核对。进度计划已经在第 1 步移到 `turn-policy.ts`。
5. **worker 循环**：`mainLoop`/`deliverPending`/`armAndFlush`/`purgeMediaRouteForStopped` → `worker-loop.ts`。
6. **fast 循环**：`fastLoop`/`handleFastItem` → `fast-lane.ts`。
7. **poller**：`pollerLoop` + 批处理 → `poller.ts`。
8. **启动与清理**：`runDaemon` → `boot.ts`；`index.ts` 只剩 re-export；把 `index.test.ts` 的 import 改到新模块，删掉兼容 re-export。

每一步都保持 `npm run verify` 通过；不合并步骤，出问题可单独回滚。第 4 步如果单次 diff 仍然太大，拆成「先搬 reply/typing，再搬 handleMessage」两个提交。

## 4. 风险与对策

| 风险                                                | 对策                                                                                                                                  |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 循环依赖（fast-lane ↔ worker-loop ↔ turn）          | 按 §2.2 固定单向；`worker-loop` 不 import `fast-lane`，`turn` 不 import loop。                                                        |
| `WorkQueue` 丢唤醒（push 发生在“判空”和“挂起”之间） | `take()` 设置 resolver 后**再判一次** `items.length`，有元素就清 resolver 并立即返回；`push` 也检查 resolver。                        |
| 模块顶层读环境变量/建对象，测试顺序敏感             | daemon 运行期共享配置进 `RuntimeConfig` 启动快照（含心跳覆盖、poll 空闲心跳）；模块加载常量保持进程级只读，改后需重启。               |
| `index.test.ts` 及外部 import 断裂                  | 迁移期保留 `index.ts` re-export；最后一步再删。                                                                                       |
| 行为悄悄变化                                        | 每一步只移动代码，不改逻辑；对比 `git diff -w`；跑 `index.test.ts`、`daemon-routing.test.ts`、`send-pipeline.test.ts` 和全量 verify。 |
| 2016 行一次搬完不可 review                          | 按 8 步拆提交；单步约 300 行，第 4 步可再拆两个提交。                                                                                 |

## 5. 验收标准

- `index.ts` ≤ 80 行，只含入口和（迁移期）re-export。
- 不新增模块级可变业务状态；daemon 实例运行态进 `DaemonContext` 或实例对象（`TypingTicketStore`、`SensitiveAllowStore`、`InboundMediaPruner`、`WorkQueue`）；确需进程级共享的注册表（`agents/agent-slot.ts`）单独列出并保留明确重置/写入入口。`RuntimeConfig` 在 `boot` 一次读环境变量，回合与循环不逐条读 env。
- `npm run verify` 全绿；`index.test.ts` 不改断言即可通过（迁移期）。
- 日志前缀、退出码、用户文案、环境变量名全部不变。
- 性能不退化：poller/worker 仍是两条串行队列；不增加每消息的额外 await 链。

## 6. 评审问题

1. 目标结构按“一个循环一个文件”拆（10 个新文件），还是先粗一点只拆 `queues.ts` + `daemon-context.ts` + `turn.ts` + `boot.ts`（4 个新文件）？前者彻底，后者风险小。
2. `DaemonContext` 是否把 `account`/`owner`/`state` 都放进去，还是继续作为函数参数传？我倾向放进去，减少 10 多个参数的搬运。
3. `index.test.ts` 的兼容 re-export 是保留到 6.2 之后，还是 6.1 最后一步就删？

## 实施结果

2026-12-01 已按 8 步完成**文件拆分**：`index.ts` 只剩入口与 re-export（14 行），`daemon/turn/turn-policy.ts`、`queues.ts`、`daemon-context.ts`、`turn-reply.ts`、`reply-media.ts`、`turn.ts`、`worker-loop.ts`、`fast-lane.ts`、`poller.ts`、`boot.ts` 各自落位。实际拆成 `daemon/boot/context.ts`（模块级共享状态 + 媒体投递）、`daemon/boot/instance.ts`（单实例/adapter 预加载/大脑与账号校验）、`daemon/boot/index.ts`（`runDaemon` 装配），`index.ts` 14 行。

**状态对象化已实施（2026-12-19）**：§2.1 的 `DaemonContext` / `RuntimeConfig` / 共享 `TurnState` 已由 `boot/index.ts` 组装并传入各循环与回合；`boot/context.ts` 只剩 logger，`turn.ts` 的告警去重收进 `TurnState`，`fast-lane.ts` 的媒体环境变量收进 `RuntimeConfig`。同日把 `typingTickets`、`sensitive-allow` 两份关联状态、`lastPruneByDir` 全部改为每 daemon 实例一份（`TypingTicketStore`、`SensitiveAllowStore`、`InboundMediaPruner`），经 `DaemonContext` 注入；`WECHAT_BRAIN_HEARTBEAT_MS` 改为启动快照，每回合只按当前 Agent 预设解析心跳；`agent-slot` 明确为进程级共享注册表并保留单一写入入口。

拆分过程中还发生过一次行为回归：`daemon.pid` 的退出清理在搬 `runDaemon()` 时丢失，已在 2026-12-01 恢复并加单测（见 `daemon/boot/instance.ts` 与 `instance.test.ts`）。因此「只搬代码、行为不变」只对最终修复后的代码成立，不能作为拆分当时的事实描述。
