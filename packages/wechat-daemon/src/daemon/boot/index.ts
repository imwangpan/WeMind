#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  describeError,
  notifyStart,
  loadState,
  DATA_DIR,
  MessageState,
  isAllowed,
  readAllowFrom,
} from "@wemind/wechat-ilink-core";
import type { ServerState } from "@wemind/wechat-ilink-core";
import {
  clearReloadPending,
  readHomeMode,
  readReloadMarker,
} from "../../agents/config/home-mode.js";
import { syncFromPointerMap } from "../../sessions/session-registry.js";
import { steerBrain } from "../../acp/brain-acp.js";
import { clearControlDirs, markBridgeReady } from "../../ipc/control-bridge.js";
import { pruneBridgeResponses } from "../../ipc/file-bridge.js";
import { ControlInboxRunner } from "../control-inbox-runner.js";
import { InboundMediaPruner, mediaInboxDir } from "../messaging/media-store.js";
import { SensitiveAllowStore } from "../messaging/sensitive-allow.js";
import { TypingTicketStore } from "../messaging/typing-ticket.js";
import { getHistoryWriter, pruneHistory } from "../../history/recorder.js";
import { createTaskRuntime } from "../../tasks/task-runtime.js";
import { createHistoryPort } from "../turn/history-port.js";
import { DeliveryService } from "../turn/delivery.js";
import type { DeliveryPort } from "../turn/contracts.js";
import { LONG_REPLY_THRESHOLD, replyBytes } from "../messaging/md-reply.js";
import { handleControlRequest } from "../daemon-control.js";
import { clearTurnMarker, readTurnMarker } from "../turn/turn-marker.js";
import {
  dispatchTask,
  injectTask,
  stopTask,
  resumeAllInterrupted,
  initTasks,
  installTaskRuntime,
  type TaskStateSnapshot,
} from "../../tasks/task-manager.js";
import { clearTaskDirs, taskOutDir, writeTaskAck } from "../../tasks/task-inbox.js";
import { scanTaskInbox } from "../task-inbox-runner.js";
import { sweep as sweepWorkerPool } from "../../tasks/worker-pool.js";
import { ensureWorkerHome } from "../../agents/managed/mcp-worker.js";
import { bindLogger } from "../../shared/io/leveled-log.js";
import { CLI_VERSION } from "../../shared/version.js";
import { claimApplyNotice, writeApplyNotice } from "../../shared/apply-notice.js";
import { prepareBoot, registerDaemonCleanup } from "./instance.js";
import { ensureBrainHome } from "../../agents/managed/mcp-brain.js";
import { TaskDelegation } from "../task-delegation.js";
import type { ControlMcpHandle } from "../../control-mcp/server/server.js";
import type { UiApiHandle } from "../../ui-api/server.js";
import { readWechatSettings } from "../../agents/config/wechat-settings.js";
import { ensureParityAccountDirs } from "../../agents/config/account-bootstrap.js";
import { migrateLegacyHomes } from "../../agents/config/migrate-legacy.js";
import {
  createTurnState,
  type DaemonContext,
  type QueuedMsg,
  type RuntimeConfig,
} from "../daemon-context.js";
import { MediaRoute } from "../media-route.js";
import { WorkQueue } from "../queues.js";
import { purgeMediaRouteForStopped } from "../loops/media-delivery.js";
import { idleBeatMsFromEnv } from "../messaging/idle-beat.js";

import { mainLoop, sweepMediaRecipients } from "../loops/main-loop.js";
import { fastLoop, recipientNote } from "../loops/fast-lane.js";
import { pollerLoop } from "../loops/poller.js";
import { createSendPipeline, isParamError, setTyping } from "../turn/turn-reply.js";
import { PendingPushStore } from "../messaging/pending-push-store.js";
import { sendReplyMedia } from "../turn/reply-media.js";
import { log } from "./context.js";
const leveledLog = bindLogger(log);

export {
  brainErrorMessage,
  brainFailurePlan,
  isFastLane,
  parseBrainEscape,
  parseControl,
  parseTaskControl,
} from "../daemon-routing.js";

// ===== 本地命令入口（文件桥）：CLI 写 task-inbox/*.json，daemon 扫描分发到 task-manager，结果写回 task-out/*.json =====
const TASK_STATE_FILE = path.join(DATA_DIR, "task-state.json");
/** `task-out/` 的回执只在 CLI 写完后一小会儿有人等；保留 7 天足够排查，也不会无限堆积。 */
const TASK_OUT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TASK_OUT_PRUNE_MS = 24 * 60 * 60 * 1000;

/** 读裸 pid 文件（daemon.pid / wrapper.pid）；不存在/坏内容 → null。 */
/**
 * 收件人到期清扫：到期即取消并回执（绝不静默切换归属），队列里已攒的附件尽力补交给原任务。
 * 由 runDaemon 里的定时器周期调用（滑动空闲 TTL，默认 1 分钟）。
 */

export async function runDaemon(): Promise<void> {
  const { account, owner, pidFile } = await prepareBoot();
  // 拿到 pid 文件后立刻注册清理：后面任何初始化抛错或收到退出信号，都要删 pid 并收掉 worker 池。
  // 通知钩子要等 sends/turn 就绪后才能赋值；提前退出时它是 undefined，直接跳过通知但照常清理。
  let notifyBeforeExit: (() => Promise<void>) | undefined;
  registerDaemonCleanup(pidFile, { beforeExit: () => notifyBeforeExit?.() });

  // 启动时一次性读配置/组装运行期共享状态；之后循环与回合只接收 context，不再读环境变量或模块单例。
  const homeModeAtBoot = readHomeMode(DATA_DIR);
  const config: RuntimeConfig = {
    consecLimit: Number(process.env.WECHAT_CONSEC_SEND_LIMIT) || 10,
    toolProgressItems: process.env.WECHAT_TOOL_PROGRESS_ITEMS === "1",
    sendGapMs: Number(process.env.WECHAT_MIN_SEND_GAP_MS) || 1500,
    mediaRecipientTtlMs: Number(process.env.WEMIND_MEDIA_RECIPIENT_TTL_MS) || 180_000,
    mediaFlushDebounceMs: (() => {
      const v = Number(process.env.WEMIND_MEDIA_FLUSH_DEBOUNCE_MS ?? 700);
      return Number.isFinite(v) && v >= 0 ? v : 700;
    })(),
    mediaFlushDebounceMaxMs: 3_000,
    taskScanMs: Number(process.env.WEMIND_TASK_SCAN_MS) || 1000,
    pollIdleBeatMs: idleBeatMsFromEnv(),
    heartbeatOverrideMs: (() => {
      const v = Number(process.env.WECHAT_BRAIN_HEARTBEAT_MS);
      return Number.isFinite(v) && v > 0 ? v : undefined;
    })(),
    heartbeatDefaultMs: 15_000,
  };
  const turn = createTurnState();
  const mediaRoute = new MediaRoute(config.mediaRecipientTtlMs);
  const msgQueue = new WorkQueue<QueuedMsg>();
  const fastQueue = new WorkQueue<QueuedMsg>();
  let controlMcp: ControlMcpHandle | null = null;
  let uiApi: UiApiHandle | null = null;
  // 控制 MCP / UI API 只影响本机控制面，退出时尽力删掉 runtime，避免下一个进程读到旧端口/旧 token。
  process.once("exit", () => {
    void controlMcp?.close();
    void uiApi?.close();
  });

  try {
    // 排队重载在旧进程里随 daemon 退出消失：新进程本来就是按当前配置 spawn 的，记一行并清掉标记，
    // 免得下次启动又误报「上次还有没生效的重载」。
    const pendingMarker = readReloadMarker();
    if (pendingMarker) {
      log.warn(
        `上次退出前排队的 ${pendingMarker.reason} 未及生效；新进程已按当前配置启动，标记已清。`,
      );
      clearReloadPending();
    }
    ensureParityAccountDirs();
    migrateLegacyHomes();
    ensureBrainHome(); // 准备 brain 配置：direct 直接用真实配置，managed 才建账号副本
    ensureWorkerHome(); // 准备 worker 配置：direct 直接用真实配置，managed 才建账号副本
  } catch (e) {
    // 工作区或 Agent 配置不可用属于“启动前就能发现”的配置错误：明确报错，不带着半份配置跑。
    log.error("agent config/workspace unavailable:", describeError(e, import.meta.url));
    throw e;
  }
  // 启动时清一次过期/超额入站附件（并把节流时钟起好）：managed 下 brain / worker 各有一份目录。
  const inboundMediaPruner = new InboundMediaPruner();
  const typingTickets = new TypingTicketStore();
  const sensitiveAllow = new SensitiveAllowStore();
  const pruned = inboundMediaPruner.maybePrune(Date.now(), mediaInboxDir("brain", homeModeAtBoot));
  for (const role of ["worker"] as const)
    inboundMediaPruner.maybePrune(Date.now(), mediaInboxDir(role, homeModeAtBoot));
  if (pruned?.removed)
    log.info(`pruned inbound media: ${pruned.removed} files, ${pruned.bytes}B left`);
  // 聊天记录也在这里清一次：daemon 停了几天再起来，过期记录不该等到下次对话才删。
  try {
    const chatPruned = pruneHistory({ force: true });
    if (chatPruned) log.info(`[history] ${chatPruned}`);
  } catch (e) {
    log.warn(`chat history prune failed: ${describeError(e, import.meta.url)}`);
  }
  let allowCount = 0;
  try {
    allowCount = readAllowFrom(DATA_DIR).length;
  } catch (e) {
    log.warn(`allowFrom read failed: ${describeError(e, import.meta.url)}`);
  }
  log.info(
    `up. v${CLI_VERSION} bot=${account.botId} owner=${owner} allowFrom=${allowCount} media-route: ttl=${config.mediaRecipientTtlMs}ms debounce=${config.mediaFlushDebounceMs}ms(max ${config.mediaFlushDebounceMaxMs}ms)`,
  );
  await notifyStart({ baseUrl: account.baseUrl, token: account.botToken }).catch(() => {});

  const state: ServerState = loadState();
  // 挂起队列落盘：重启前没发出去的任务结果/回答，开机就重新入队，等下一条消息带来的新 token 补发（2026-12-11）。
  const pendingPushes = new PendingPushStore(DATA_DIR);
  const restoredPending = pendingPushes.load();
  if (restoredPending > 0)
    log.info(`挂起队列已从磁盘恢复 ${restoredPending} 条（等下一条消息补发）`);
  const sends = createSendPipeline(account, {
    minGapMs: config.sendGapMs,
    consecLimit: config.consecLimit,
    getRunId: () => turn.active?.runId,
    pending: pendingPushes,
    // 队列变了就整份重写（队列很小）；内存里已经没了的条目自然就不在盘上，重启后不会重复补发。
    pendingDrop: () => pendingPushes.save(),
  });
  const ctx: DaemonContext = {
    account,
    owner,
    sends,
    state,
    config,
    homeModeAtBoot,
    mediaRoute,
    turn,
    typingTickets,
    sensitiveAllow,
    inboundMediaPruner,
  };
  const tokenFor = (to: string) => state.contextTokens[`${account.botId}:${to}`];
  // 更新结果通知：编排器写在账号目录的 apply-notice.json；由存活下来的 daemon 认领并发送。
  // 无有效 token 时走 holdUndelivered，等下一条微信消息带来新 token 再补发。
  const consumeApplyNotice = (): void => {
    const notice = claimApplyNotice(DATA_DIR);
    if (!notice) return;
    const to = notice.to || owner;
    const tok = tokenFor(to);
    void sends
      .sendOrdered(to, tok, notice.text, MessageState.FINISH, tok, (e) => {
        if (isParamError(e)) {
          // 旧 token/限流：交给持久化挂起队列，等用户下一条消息补发。
          sends.holdUndelivered(to, notice.text, e, true);
          return;
        }
        const attempts = (notice.attempts ?? 0) + 1;
        if (attempts >= 3) {
          log.warn(`更新结果通知发送失败 ${attempts} 次，放弃：`, String(e));
          return;
        }
        try {
          writeApplyNotice(DATA_DIR, notice.text, notice.id, notice.to, attempts);
          log.warn(`更新结果通知发送失败（第 ${attempts} 次），稍后重试：`, String(e));
        } catch (writeError) {
          log.warn("更新结果通知重试入队失败:", String(writeError));
        }
      })
      .catch((e) => log.warn("更新结果通知发送失败:", String(e)));
  };
  const applyNoticeTimer = setInterval(consumeApplyNotice, config.taskScanMs);
  applyNoticeTimer.unref?.();
  setTimeout(consumeApplyNotice, 50).unref?.();
  // 上次是在回合中途断的（重启/崩溃）：标记还在，用户却在等一个永远不会到的结果。开机先补一句。
  const staleTurn = readTurnMarker(DATA_DIR);
  if (staleTurn) {
    clearTurnMarker(DATA_DIR);
    const staleSince = staleTurn.startedAt ? `（开始于 ${staleTurn.startedAt}）` : "";
    log.warn(`上次退出时有回合没跑完：from=${staleTurn.from}${staleSince}；已补发说明`);
    void sends
      .sendOrdered(
        staleTurn.from,
        tokenFor(staleTurn.from),
        "⚠️ 上一条消息的处理被 daemon 重启打断了，结果没跑完，不是还在后台跑。需要的话重发一次，我接着做。",
        MessageState.FINISH,
      )
      .catch(() => {});
  }
  // 停机前先打招呼：正在跑的这一轮会断，别让用户对着「继续在后台处理」干等。
  notifyBeforeExit = async (): Promise<void> => {
    const active = turn.active;
    if (!active) return;
    log.warn(`daemon 退出时回合仍在跑（from=${active.from}），已通知用户`);
    await sends
      .sendOrdered(
        active.from,
        tokenFor(active.from) ?? active.token,
        "⚠️ daemon 要重启（我在改代码 / 手动重启），这一轮会中断、结果可能没跑完；重启后我会再说明一次。",
        MessageState.GENERATING,
      )
      .catch(() => {});
  };
  // worker 任务推送：先按与 brain 相同的口子解析出站图片/文件/视频，再发正文；
  // 按用户串行（媒体要下载/读盘，若并发解析，后到的短回复可能抢先发出）。
  const taskReplyChains = new Map<string, Promise<void>>();
  const sendTaskReply = async (to: string, rawText: string): Promise<void> => {
    // 每次发送时现取 token：大文件下载可能耗时几十秒，期间用户又发过消息，旧 token 可能已失效。
    const tok = (): string | undefined => state.contextTokens[`${account.botId}:${to}`];
    const { text, mediaCount } = await sendReplyMedia(
      to,
      rawText,
      sends,
      tok,
      config.consecLimit,
      sensitiveAllow,
    );
    // 只有媒体、没有正文时不必再发一条空消息；两者都没有才说明「没有内容」
    const finalText = text || (mediaCount === 0 ? "（没有内容）" : "");
    if (!finalText) return;
    const b = sends.budgetOf(to);
    // task 推送也占用连续发送额度（与 brain 回合共用 budgetOf）：task 在后台运行，可能与 brain 回合并发，若不计数，本地 budget 会低估服务端真实连续发送数 → brain 的 sendProgress 误判「还能发」→ 撞 ret=-2 限流、结果丢失。
    // 注：task 推送是「本轮结果」（必须送达）。2026-12-11 起**不再延后**：谁先跑完谁先发（同一条串行链），额度真用完时由 holdUndelivered 挂起、下一条消息带新 token 时补发。
    b.count += 1;
    void sends.sendOrdered(to, tok(), finalText, MessageState.FINISH, tok(), (e) =>
      sends.holdUndelivered(to, finalText, e, true),
    );
  };
  // Phase 2：任务运行时由组合根创建，统一走 DeliveryService/HistoryPort；旧 setter 只留在兼容层给单测。
  let historyStore: import("../../history/store.js").HistoryStore | undefined;
  try {
    historyStore = getHistoryWriter()?.storeOrUndefined();
  } catch {
    historyStore = undefined;
  }
  const baseTaskDelivery = new DeliveryService({
    pipeline: sends,
    refs: historyStore,
    sensitiveAllow,
    consecLimit: config.consecLimit,
  });
  const taskDelivery: DeliveryPort = {
    sendText: (target, text, opts) => baseTaskDelivery.sendText(target, text, opts),
    sendMarkdown: (target, text, opts) => baseTaskDelivery.sendMarkdown(target, text, opts),
    sendImage: (target, image, opts) => baseTaskDelivery.sendImage(target, image, opts),
    sendFile: (target, file, opts) => baseTaskDelivery.sendFile(target, file, opts),
    sendItem: (target, item, fallbackText, opts) =>
      baseTaskDelivery.sendItem(target, item, fallbackText, opts),
    sendNotice: (target, text, opts) => baseTaskDelivery.sendNotice(target, text, opts),
    sendReplyMedia: async (target, rawText, opts) => {
      // 保留旧行为：超长结果优先落成 .md，额度用完再退回文本/媒体解析，避免多一条消息也无济于事。
      if (
        replyBytes(rawText) > LONG_REPLY_THRESHOLD &&
        sends.budgetOf(target.to).count < config.consecLimit
      ) {
        const receipt = await baseTaskDelivery.sendMarkdown(target, rawText, opts);
        return { sentText: rawText, receipts: [receipt] };
      }
      return baseTaskDelivery.sendReplyMedia(target, rawText, opts);
    },
  };
  const enqueueTaskPush = (to: string, text: string): void => {
    const prev = taskReplyChains.get(to) ?? Promise.resolve();
    const next = prev.then(
      () => sendTaskReply(to, text),
      () => sendTaskReply(to, text),
    );
    taskReplyChains.set(to, next);
    const cleanup = (): void => {
      if (taskReplyChains.get(to) === next) taskReplyChains.delete(to);
    };
    next.then(cleanup, cleanup);
  };
  const taskRuntime = createTaskRuntime({
    dir: DATA_DIR,
    push: enqueueTaskPush,
    pushFile: async (to, text) => {
      if (sends.budgetOf(to).count >= config.consecLimit) return false;
      const tok = state.contextTokens[`${account.botId}:${to}`];
      // sendMdOrdered 内部自增额度：这里**不能**再 +1，否则一条消息算两次。
      await sends.sendMdOrdered(to, tok, text, tok, (e) =>
        sends.holdUndelivered(to, text, e, true),
      );
      return true;
    },
    typing: (to) => {
      void setTyping(typingTickets, account, to, state.contextTokens[`${account.botId}:${to}`], 1);
    },
    destination: (to, id) => recipientNote(mediaRoute, to, id),
    recipient: (to) => ({
      temp: mediaRoute.tempRecipient(to)?.taskId,
      sticky: mediaRoute.stickyRecipient(to)?.taskId,
      ttlMs: mediaRoute.temporaryTtlMs,
    }),
    ack: (id, text) => writeTaskAck(DATA_DIR, id, text),
    stateSink: (snap: TaskStateSnapshot) => {
      try {
        const tmp = `${TASK_STATE_FILE}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(snap, null, 2), "utf-8");
        fs.renameSync(tmp, TASK_STATE_FILE);
      } catch {
        /* best-effort */
      }
    },
    delivery: taskDelivery,
    history: createHistoryPort(historyStore),
  });
  installTaskRuntime(taskRuntime);
  // brain 主动派活的 10 秒拒绝窗：通知由 brain 的最终回复发出；拒绝后让 brain 在当前对话继续。
  const taskDelegation = new TaskDelegation({
    notify: async (to, text) => {
      await sendTaskReply(to, text);
    },
    resumeBrain: (to, prompt) => {
      // 不能直接调 handleMessage：会覆盖 activeTurn，并与正在跑的回合抢 token/runId。
      // 放回同一条队列，由 mainLoop 串行处理。
      msgQueue.push({
        from: to,
        text: prompt,
        attachments: [],
        unsupportedTypes: [],
        messageId: "",
      });
    },
  });
  // 本地命令入口：启动清空收件箱与答复目录（作废重启前残留命令、防重放），再起独立定时器扫描分发（不挂 poller，避免被 25s 长轮询阻塞）
  clearTaskDirs(DATA_DIR);
  const taskInboxOps = {
    dispatch: dispatchTask,
    inject: injectTask,
    stop: (
      to: string,
      id?: number | "all" | number[],
      ackId?: string,
      mode: "stop" | "end" = "end",
    ) => {
      // 结束才清收件人指针/暂存附件；停止保留任务，指针当然也不能动。
      if (mode === "end") {
        if (Array.isArray(id)) for (const one of id) purgeMediaRouteForStopped(ctx, to, one);
        else purgeMediaRouteForStopped(ctx, to, id); // 本地 task-end 绕过了微信分支：收件人指针/暂存附件同样要清
      }
      return stopTask(to, id, ackId, {}, mode);
    },
    writeAck: (ackId: string | undefined, text: string) => writeTaskAck(DATA_DIR, ackId, text),
    // 本地 `wemind task-resume-all`：与微信「全部继续」走同一个实现，回执写回 task-out/
    resumeAll: async (to: string, ackId?: string) => {
      const r = await resumeAllInterrupted(to);
      log.info("task: resume-all(local) ->", r.replace(/\n/g, " | "));
      writeTaskAck(DATA_DIR, ackId, r);
      return r;
    },
    log: leveledLog,
  };
  let inboxScanRunning = false;
  setInterval(() => {
    if (inboxScanRunning) return; // 上一条命令还在等回包（如 steering）时别并发扫下一批
    inboxScanRunning = true;
    void scanTaskInbox(DATA_DIR, owner, taskInboxOps)
      .catch((e) => {
        log.error("task inbox scan failed:", describeError(e, import.meta.url));
      })
      .finally(() => {
        inboxScanRunning = false;
      });
  }, config.taskScanMs);
  // task-out/ 的定时清理：启动清空之外，每 24 小时清一次超过 7 天的回执；只清 *.json，正在等的回执刚写完不会命中。
  const taskOutPrune = setInterval(() => {
    try {
      const n = pruneBridgeResponses(taskOutDir(DATA_DIR), TASK_OUT_TTL_MS);
      if (n) log.info(`task-out: pruned ${n} stale ack(s)`);
    } catch (e) {
      log.warn("task-out prune failed:", String(e));
    }
  }, TASK_OUT_PRUNE_MS);
  taskOutPrune.unref?.();
  // 控制桥：同样「启动清空 + 独立定时器扫描」（作废重启前的残留命令，防重放）
  clearControlDirs(DATA_DIR);
  markBridgeReady(DATA_DIR, process.pid); // 凭据：CLI 据此判断「在跑的这个 daemon 认不认识控制桥」
  const controlInbox = new ControlInboxRunner(DATA_DIR, {
    handle: handleControlRequest,
    log: leveledLog,
  });
  setInterval(
    () =>
      void controlInbox
        .scan(owner)
        .catch((e) => log.error("control inbox scan failed:", describeError(e, import.meta.url))),
    config.taskScanMs,
  );
  // 任务表：读回上次的（未完成的标「已中断」，不自动恢复）；编号接着排
  const restored = initTasks(DATA_DIR);
  if (restored.interrupted.length)
    log.info(
      `restored tasks: interrupted=[${restored.interrupted.join(",")}]（回「#<编号> 继续」可续跑）`,
    );
  // 控制 MCP：daemon 内托管本地 HTTP 端点，stdio bridge / HTTP 客户端据此调用任务能力。
  // 启动失败只告警：微信收发不依赖它；用户仍可用微信指令完成任务操作。
  try {
    const { startControlMcpServer } = await import("../../control-mcp/server/server.js");
    controlMcp = await startControlMcpServer({
      owner,
      dataDir: DATA_DIR,
      version: CLI_VERSION,
      log: leveledLog,
      delegation: taskDelegation,
      isBrainTurn: (source) => source === "brain",
      delegationEnabled: () => readWechatSettings(DATA_DIR).settings.delegation === "auto",
      onTaskStopped: (id) => purgeMediaRouteForStopped(ctx, owner, id),
    });
  } catch (e) {
    log.warn("控制 MCP 启动失败（不影响微信）:", describeError(e, import.meta.url));
  }
  // 本机 UI API：TUI/Web 的唯一数据入口；同样只告警，不影响微信收发。
  try {
    const { startUiApiServer } = await import("../../ui-api/server.js");
    uiApi = await startUiApiServer({
      dataDir: DATA_DIR,
      accountKey: process.env.WECHAT_ACCOUNT?.trim() || path.basename(DATA_DIR),
      owner,
      version: CLI_VERSION,
      log: {
        info: (...a: unknown[]) => leveledLog("info", ...a),
        warn: (...a: unknown[]) => leveledLog("warn", ...a),
      },
      onTaskStopped: (id) => purgeMediaRouteForStopped(ctx, owner, id),
    });
    if (uiApi) log.info(`本地 UI API 已启动：${uiApi.url}`);
  } catch (e) {
    log.warn("本地 UI API 启动失败（不影响微信）:", describeError(e, import.meta.url));
  }
  // 会话登记表：把当前会话表里有、登记表里还没有的旧会话补进去（功能上线前的老账号，一次性、幂等）
  const backfilled = syncFromPointerMap(DATA_DIR);
  if (backfilled) log.info(`session registry backfilled: ${backfilled} 条（来自当前会话表）`);
  // 进程池清扫：空闲超时的 worker 回收（默认 5 分钟）
  const poolSweep = setInterval(() => sweepWorkerPool(), 30_000);
  poolSweep.unref?.();
  // 收件人到期清扫：滑动空闲 TTL（默认 1 分钟）到点即取消并回执，绝不静默切换归属。
  const recipientSweep = setInterval(() => {
    void sweepMediaRecipients(ctx).catch((e) => log.warn("media-route sweep failed:", String(e)));
  }, 15_000);
  recipientSweep.unref?.();
  // 解耦运行：拉取器持续抓消息(永不被大脑阻塞)，大脑与快车道各一个处理器并发
  // 两个常驻循环若在自身 try 之外意外退出，进程还活着却不再收消息（list 显示运行中、pid 文件还在）——必须显式叫停，交给 watchdog 5s 重拉。
  const fatalLoop = (name: string) => (e: unknown) => {
    log.error(`${name} loop exited:`, describeError(e, import.meta.url));
    process.exit(1);
  };
  void pollerLoop({
    ctx,
    mainQueue: msgQueue,
    fastQueue,
    isAllowed: (from: string) => isAllowed(from),
    // 回合进行中收到的消息先试着插进正在跑的回合；不支持插话的 agent（如 pi-acp 0.0.34）返回 false，照旧排队。
    trySteer: async (from, text) => (await steerBrain(from, text)) === "injected",
  }).catch(fatalLoop("poller"));
  void fastLoop({
    ctx,
    queue: fastQueue,
    mainQueue: msgQueue,
    delegation: taskDelegation,
  }).catch(fatalLoop("fast lane"));
  await mainLoop({ ctx, queue: msgQueue, delegation: taskDelegation });
}

// daemon 本体由 cli.ts 的 `wemind daemon` 调用 runDaemon() 启动，此处不再顶层自启。
