import {
  createLogger,
  describeError,
  isSessionPaused,
  getRemainingPauseMs,
  DATA_DIR,
  type AccountData,
  type ServerState,
} from "@wemind/wechat-ilink-core";
import { switchInFlightTarget } from "../../acp/brain-switch.js";
import { getAgent } from "../../agents/agent-slot.js";
import {
  clearHandoff,
  handoffPrefix,
  loadHandoff,
  takeHandoffFor,
} from "../../sessions/handoff.js";
import {
  awaitingTasks,
  hasRunningTask,
  interruptedTasks,
  injectTask,
} from "../../tasks/task-manager.js";
import { handleMessage, type TurnState } from "../turn/turn.js";
import { clearTurnMarker, writeTurnMarker } from "../turn/turn-marker.js";
import {
  contentlessNotice,
  formatQuote,
  parseBrainEscape,
  shouldResumeInBrainQueue,
} from "../daemon-routing.js";
import type { QueuedMsg } from "../daemon-context.js";
import type { MediaRoute, PendingBatch } from "../media-route.js";
import type { WorkQueue } from "../queues.js";
import type { SendPipeline } from "../messaging/send-pipeline.js";
import type { TaskDelegation } from "../task-delegation.js";

const log = createLogger("wechat-daemon");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type WorkerLoopLimits = {
  consecLimit: number;
  toolProgressItems: boolean;
  heartbeatDefaultMs: number;
};

export type PendingDeliverParams = {
  from: string;
  taskId: number;
  batch: PendingBatch;
  head: string;
  messageId: string;
  onHint?: (text: string) => void;
  onOutcome?: (ok: boolean) => void;
};

export type SweepDeps = {
  account: AccountData;
  sends: SendPipeline;
  state: ServerState;
  mediaRoute: MediaRoute;
  deliverPending: (params: PendingDeliverParams) => Promise<string>;
};

export type WorkerLoopDeps = {
  queue: WorkQueue<QueuedMsg>;
  account: AccountData;
  sends: SendPipeline;
  state: ServerState;
  turnState: TurnState;
  limits: WorkerLoopLimits;
  delegation: TaskDelegation;
};

export async function workerLoop(deps: WorkerLoopDeps): Promise<void> {
  const { queue, account, sends, state, turnState, limits, delegation } = deps;
  while (true) {
    if (isSessionPaused(account.botId)) {
      await sleep(Math.min(getRemainingPauseMs(account.botId), 30_000) || 30_000);
      continue;
    }
    const item = await queue.take();
    const from = item.from;
    const token = item.contextToken; // 用这条消息自己带的 context_token 回复（每条消息各有各的 token）
    const latestToken = () => state.contextTokens[`${account.botId}:${from}`]; // 该用户最新缓存 token（仅作 -2 参数错误时的兜底）

    // 快车道消息（控制/任务指令）不会进这个队列；这里只剩大脑消息。
    // 1) 明确「问大脑」逃逸前缀 → 去前缀后强制走 brain（即使 worker 在等你）
    const brainEscape = item.text ? parseBrainEscape(item.text) : null;
    // 2) 无前缀消息**默认给大脑**；只有「继续」类短句 + 有可续跑任务（waiting 任意；interrupted 需没有活跃任务）才交给任务（多条时 injectTask 回编号清单）。
    //    2026-11-02 前是「只要有一条 waiting 就接管任意无编号消息」——任务出完结果还躺在 waiting，会把用户找大脑的日常消息吞掉（真机踩到两次：#26、#28）。
    //    任务侧的追问走显式寻址：`#<编号> 正文` / `> 正文` / `任务 …`（解析层已分流，不会到这里）。
    if (
      !brainEscape &&
      shouldResumeInBrainQueue(item.text, item.attachments.length, {
        awaiting: awaitingTasks(from).length,
        active: hasRunningTask(from),
        interrupted: interruptedTasks(from).length,
      })
    ) {
      const r = injectTask(from, item.text);
      log.info("task: resume(unnumbered):", item.text.slice(0, 40), "->", r.replace(/\n/g, " | "));
      if (r) await sends.sendNotice(from, token, r, latestToken());
      continue;
    }

    const brainText = [formatQuote(item.quote), brainEscape ?? item.text]
      .filter(Boolean)
      .join("\n");
    // 没有正文、没有媒体时（只引用，或只有不认识的 item 类型）：直接回一条明确提示，别静默丢，也别拿空 prompt /「用户发来一张图片」的兜底去问大脑。
    const emptyNotice = contentlessNotice({
      text: brainEscape ?? item.text,
      mediaCount: item.attachments.length,
      unsupportedTypes: item.unsupportedTypes,
      quote: item.quote,
    });
    if (emptyNotice) {
      log.info(
        `message without usable content (quote=${!!item.quote}, types=${item.unsupportedTypes.join(",")}); rejected gracefully`,
      );
      await sends.sendNotice(from, token, emptyNotice, latestToken());
      continue;
    }
    // 交接注入：切换大脑后，发给**新**大脑的第一条消息带上前一个大脑留下的摘要（切回来源大脑、别人、
    // 过期都不带上，规则见 handoff.ts）。作为前缀带上 = 不额外占一个回合、不多一次模型调用。
    // 切换进行中时按**目标**大脑判断（这条消息会在门口等新大脑就绪，实际答话的是它）。
    const pending = loadHandoff(DATA_DIR);
    const goal = switchInFlightTarget() ?? getAgent("brain").name;
    const htext = takeHandoffFor(pending, goal, from);
    const withHandoff =
      pending && htext ? handoffPrefix(pending.fromAgent, htext) + brainText : brainText;
    if (htext)
      log.info(`handoff injected from=${pending?.fromAgent} to=${goal} chars=${htext.length}`);
    try {
      // 回合进行中落盘标记：被重启/崩溃打断时 finally 不会跑，启动时据此给用户一句交代。
      writeTurnMarker(DATA_DIR, { from, startedAt: new Date().toISOString() });
      const answered = await handleMessage(
        turnState,
        account,
        sends,
        token,
        from,
        withHandoff,
        item.attachments,
        item.messageId,
        item.createTimeMs,
        latestToken,
        {
          consecLimit: limits.consecLimit,
          toolProgressItems: limits.toolProgressItems,
          heartbeatDefaultMs: limits.heartbeatDefaultMs,
        },
        delegation,
      );
      // 答成才清除：失败/被图片挡下就留着，下次还能用。
      // 切回来答话（回滚到来源大脑，或切换目标就是它）也不清除——那是它自己写的摘要，留着下次切走时用。
      const answeredBy = getAgent("brain").name;
      if (htext && answered && answeredBy !== pending?.fromAgent && clearHandoff(DATA_DIR))
        log.info(`handoff consumed by ${answeredBy}`);
    } catch (e) {
      log.error("handleMessage error:", describeError(e, import.meta.url));
      await sends.sendNotice(from, token, "处理这条消息时出错了，请再发一次试试。", latestToken());
    } finally {
      // 正常结束（含括号内报错）就撤标记；只有进程被杀才会留下来。
      clearTurnMarker(DATA_DIR);
    }
  }
}
export async function sweepMediaRecipients(deps: SweepDeps): Promise<void> {
  const { account, sends, state, mediaRoute, deliverPending } = deps;
  for (const { userId, recipient } of mediaRoute.dueExpired()) {
    const batch = mediaRoute.takePending(userId);
    const token = state.contextTokens[`${account.botId}:${userId}`];
    let extra = "";
    if (batch.items.length) {
      const targetId = batch.taskId ?? recipient.taskId;
      const count = batch.items.length;
      let delivered = true;
      const note = await deliverPending({
        from: userId,
        taskId: targetId,
        batch,
        head: "",
        messageId: batch.messageIds[batch.messageIds.length - 1] ?? "0",
        onOutcome: (ok) => {
          delivered = ok;
        },
      });
      // 先说清「这几个附件去哪了」，再原样附上任务的回话（续跑提示之类）；不再用「把…交回去时」这种从句。
      const headline = delivered
        ? `\n📎 超时前收到的 ${count} 个附件已交给 #${targetId}。`
        : `\n📎 超时前收到的 ${count} 个附件没能交给 #${targetId}。`;
      extra = note ? `${headline}\n${note}` : headline;
    }
    // 临时档到期只撤这一档：设了常驻就回落到它，别一路退回大脑（用户设「默认收件人」就是要它接着收）。
    const sticky = mediaRoute.stickyRecipient(userId);
    const tail = sticky
      ? `之后的文字和附件仍交给 #${sticky.taskId}（常驻）。`
      : "之后的文字和附件交给大脑。";
    log.info(`media-route: recipient #${recipient.taskId} expired for ${userId}`);
    await sends
      .sendNotice(
        userId,
        token,
        `⌛ 提醒：临时收件人 #${recipient.taskId} 已超时自动取消，${tail}${extra}\n（这是定时器单独发的提醒，不是对你上一条消息的回复。）`,
        token,
      )
      .catch(() => {});
  }
}
