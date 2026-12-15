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
import { isUserStop } from "../../acp/protocol/acp-connection.js";
import { getAgent } from "../../agents/agent-slot.js";
import {
  clearHandoff,
  handoffPrefix,
  loadHandoff,
  takeHandoffFor,
} from "../../sessions/handoff.js";
import { handleMessage, type TurnState } from "../turn/turn.js";
import { clearTurnMarker, writeTurnMarker } from "../turn/turn-marker.js";
import { contentlessNotice, formatQuote, parseBrainEscape } from "../daemon-routing.js";
import { lookupQuotedMessage } from "../../history/quote-lookup.js";
import type { QueuedMsg } from "../daemon-context.js";
import type { MediaRoute, PendingBatch } from "../media-route.js";
import type { WorkQueue } from "../queues.js";
import type { SendPipeline } from "../messaging/send-pipeline.js";
import type { TaskDelegation } from "../task-delegation.js";

const log = createLogger("wechat-daemon");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type MainLoopLimits = {
  consecLimit: number;
  toolProgressItems: boolean;
  heartbeatDefaultMs: number;
  /** 某个用户此刻正在跑的任务数：每个都要留一条额度给它迟早会来的结果（默认 0）。 */
  reservingTasks?: (to: string) => number;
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

export type MainLoopDeps = {
  queue: WorkQueue<QueuedMsg>;
  account: AccountData;
  sends: SendPipeline;
  state: ServerState;
  turnState: TurnState;
  limits: MainLoopLimits;
  delegation: TaskDelegation;
};

/**
 * `mainQueue` 的唯一消费者：串行取消息，交付媒体待投递批次、必要时插进正在跑的回合、驱动大脑回合。
 *
 * 命名说明：它叫 mainLoop 而不是 workerLoop —— 这里的「队列消费者」与 `tasks/worker-*.ts` 的
 * 「任务 Worker」（独立的受控 ACP 工作机进程池，一条任务一条 ACP 连接）是两回事，同名会让人以为是同一个东西。
 */
export async function mainLoop(deps: MainLoopDeps): Promise<void> {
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
    // 2) 无前缀消息**一律给大脑**（2026-12-09 起）：裸「继续」不再自动续跑任务，
    //    任务侧一律显式寻址——`#<编号> 正文` / `> 正文` / `任务 …`，续跑用 `#<编号> 继续` 或「全部继续」。

    const brainText = [formatQuote(item.quote, lookupQuotedMessage, from), brainEscape ?? item.text]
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
        item.quote,
      );
      // 答成才清除：失败/被图片挡下就留着，下次还能用。
      // 切回来答话（回滚到来源大脑，或切换目标就是它）也不清除——那是它自己写的摘要，留着下次切走时用。
      const answeredBy = getAgent("brain").name;
      if (htext && answered && answeredBy !== pending?.fromAgent && clearHandoff(DATA_DIR))
        log.info(`handoff consumed by ${answeredBy}`);
    } catch (e) {
      if (isUserStop(e)) {
        // 用户主动停止不是错误：不报「出错了」，也不重建（重建在 acp-brain 里只对 hard 做）。
        // 已流出来的半截正文照发（标清「中断前」）：比全丢掉有用，也避免用户以为白跑了。
        log.info("handleMessage 已被用户停止:", String(e));
        const partial = e.partial.trim();
        const msg = partial
          ? `⏹️ 已停止这一轮（以下是中断前已生成的内容）\n\n${partial}`
          : "⏹️ 已停止这一轮（会话还在，直接说下一件事就行）。";
        await sends.sendNotice(from, token, msg, latestToken());
        return;
      }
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
