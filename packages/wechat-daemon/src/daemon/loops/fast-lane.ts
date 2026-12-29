import {
  createLogger,
  describeError,
  isSessionPaused,
  getRemainingPauseMs,
} from "@wemind/wechat-ilink-core";
import {
  dispatchTask,
  findRecipientTask,
  handoffToComputer,
  injectTask,
  liveTasks,
  listTasks,
  renderTaskList,
  renderTaskResult,
  resumeAllInterrupted,
  restoreTask,
  stopTask,
} from "../../tasks/task-manager.js";
import { renderTaskOverview, STATUS_LABEL } from "../../tasks/task-table.js";
import { LONG_REPLY_THRESHOLD, replyBytes } from "../messaging/md-reply.js";
import { isOwnerOnly } from "../../ipc/chat-command-specs.js";
import { handleControl } from "../daemon-control.js";
import {
  appendBatchAttachments,
  deliveryTarget,
  splitPendingForTask,
  waitForSettledAttachments,
  type MediaRoute,
} from "../media-route.js";
import { isFlushWord } from "../messaging/inbound-media.js";
import { parallelTaskHint } from "../turn/turn-policy.js";
import { releasePendingSensitive } from "../turn/reply-media.js";
import {
  isDelegationReject,
  passMcpToggleToBrain,
  parseControl,
  parseTaskControl,
} from "../daemon-routing.js";
import type { QuoteRef } from "../turn/contracts.js";
import type { TaskMessageMeta } from "../../tasks/task-runtime.js";
import type { DaemonContext, QueuedMsg } from "../daemon-context.js";
import { defaultActiveTurns } from "../turn/active-registry.js";
import type { WorkQueue } from "../queues.js";
import type { TaskDelegation } from "../task-delegation.js";
import { armAndFlush, deliverPending, purgeMediaRouteForStopped } from "./media-delivery.js";

const log = createLogger("wechat-daemon");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type FastLaneDeps = {
  ctx: DaemonContext;
  queue: WorkQueue<QueuedMsg>;
  mainQueue: WorkQueue<QueuedMsg>;
  delegation: TaskDelegation;
};

/** 任务推送末尾那句「不带前缀的消息归谁」：只一句、说真话（收件人会变，不能用固定文案）。 */
const BRAIN_HINT = "想临时给大脑发一句就发「问大脑：…」，想一直给大脑发就发「回到大脑」。";

/** 把队列里的原始入站包转成任务入站元数据：引用/附件交给回合适配器统一拼 prompt 与写历史。 */
function taskMetaFor(item: QueuedMsg): TaskMessageMeta {
  const quote: QuoteRef | undefined = item.quote
    ? { messageId: item.quote.svrId, body: item.quote.body }
    : undefined;
  return {
    messageId: item.messageId,
    fromRole: "external",
    expectsReply: false,
    createdAt: item.createTimeMs ?? Date.now(),
    quote,
    attachments: item.attachments?.length ? item.attachments : undefined,
  };
}

function tempIdleText(route: MediaRoute): string {
  return `闲置 ${Math.max(1, Math.round(route.temporaryTtlMs / 1000))} 秒会超时`;
}

/**
 * `taskId` 是这条推送所属的任务：它本身就是生效收件人时，前面已经说了「直接发正文」，
 * 这里只补「怎么去大脑」，不再重复交代无前缀消息归它。
 */
export function recipientNote(route: MediaRoute, from: string, taskId?: number): string {
  const temp = route.tempRecipient(from);
  const sticky = route.stickyRecipient(from);
  const effective = temp ?? sticky;
  if (!effective) return "不带前缀的消息发给大脑。";
  if (taskId !== undefined && effective.taskId === taskId) return BRAIN_HINT;
  const idle = tempIdleText(route);
  if (temp && sticky)
    return (
      `不带前缀的消息现在发给 #${temp.taskId}（临时，${idle}）→ 到期` +
      `${sticky.taskId === temp.taskId ? "仍是" : "回落到"} #${sticky.taskId}（默认收件人）；${BRAIN_HINT}`
    );
  if (temp) return `不带前缀的消息现在发给 #${temp.taskId}（临时，${idle}）；${BRAIN_HINT}`;
  return `不带前缀的消息现在发给 #${sticky!.taskId}（默认收件人）；${BRAIN_HINT}`;
}

/** `默认收件人`（不带参数）：说清现在交给谁、临时档还剩多久、到期回落到哪。 */
function describeRecipient(route: MediaRoute, from: string): string {
  const temp = route.tempRecipient(from);
  const sticky = route.stickyRecipient(from);
  const hush = "想收回发「默认收件人 大脑」；只想问大脑一句发「问大脑：…」。";
  if (!temp && !sticky)
    return "📭 现在没有收件人：文字、图片、文件都交给大脑。\n设一个用「默认收件人 #<编号>」；只想临时设 180 秒用「#<编号>」。";
  const secs = (r: { expiresAt: number }) =>
    Math.max(1, Math.round((r.expiresAt - Date.now()) / 1000));
  if (temp && sticky)
    return (
      `📮 现在交给 #${temp.taskId}（临时，还剩 ${secs(temp)} 秒）→ 到期` +
      `${sticky.taskId === temp.taskId ? "仍是" : "回退"} #${sticky.taskId}（常驻）。\n${hush}`
    );
  if (temp)
    return (
      `📮 现在交给 #${temp.taskId}（临时，还剩 ${secs(temp)} 秒）→ 到期回大脑。\n` +
      `想长期用它发「默认收件人 #${temp.taskId}」；${hush}`
    );
  return `📮 默认收件人：#${sticky!.taskId}（常驻）。文字、图片、文件都交给它。\n${hush}`;
}

/**
 * 退出收件人模式：临时档与常驻档一起清；待投递队列里已攒的附件尽力交给原收件人后，再说之后的去向。
 * 附件归属以批次自己的 taskId 为准（指针可能已过期、15 秒清扫还没轮到），绝不静默丢。
 */
async function leaveRecipientMode(params: {
  ctx: DaemonContext;
  from: string;
  messageId: string;
  headline: string;
}): Promise<string> {
  const { ctx, from, messageId, headline } = params;
  const route = ctx.mediaRoute;
  const had = route.recipient(from);
  route.clear(from);
  const batch = route.takePending(from);
  if (!batch.items.length) return headline;
  const targetId = had?.taskId ?? batch.taskId;
  if (targetId === undefined)
    return `${headline}\n（另有 ${batch.items.length} 个暂存的附件已超时，没能交出去，需要的话重新发一次。）`;
  const extra = await deliverPending(ctx, {
    from,
    taskId: targetId,
    batch,
    head: "",
    messageId,
  });
  return extra ? `${headline}\n${extra}` : headline;
}

export async function handleFastItem(deps: FastLaneDeps, item: QueuedMsg): Promise<void> {
  const { ctx, mainQueue, delegation } = deps;
  const { account, sends, state, owner, turn, config, homeModeAtBoot, mediaRoute, delivery } = ctx;
  const consecLimit = config.consecLimit;
  const from = item.from;
  const token = item.contextToken;
  const latestToken = () => state.contextTokens[`${account.botId}:${from}`];
  /**
   * 快车道答复：正常立刻发；但若本用户的大脑回合正在跑、连发额度已到「接近上限」线，
   * 就先让位——否则会把留给最终答案的最后一条挤掉（答案的 -2 在本进程已收到过消息时按限流处理、不挂起，等于静默丢）。
   * 让位的答复在回合结束（flushDeferredTaskPushes）后发；仍没额度就转挂起队列。
   */
  const activeTurnId = (): number | undefined => defaultActiveTurns.get(`brain:${from}`)?.turnId;
  const notice = (
    text: string,
    ctx: string | undefined = token,
    fallback: string | undefined = latestToken(),
  ): Promise<void> => {
    if (turn.active?.from === from && sends.budgetOf(from).count >= consecLimit - 2) {
      const n = sends.deferTaskPush(from, text, activeTurnId());
      log.info(`快车道答复让位给本回合最终答案 → 回合结束后发（累计 ${n} 条，${from}）`);
      return Promise.resolve();
    }
    if (delivery) {
      return delivery
        .sendNotice({ to: from, ctx, userId: from, turnId: undefined }, text, {
          fallbackToken: fallback,
        })
        .then(() => undefined);
    }
    return sends.sendNotice(from, ctx, text, fallback).then(() => undefined);
  };
  // 「拒绝」必须排在收件人模式之前：它是 brain 派活窗口的取消词，不是回给某个 worker 的正文。
  if (item.text && isDelegationReject(item.text)) {
    const r = await delegation.rejectLatest(from);
    if (r.handled) {
      // 拒绝词后面如果带了附件，不能静默丢掉：取消 pending 后把附件转给大脑处理。
      if (item.attachments.length) {
        mainQueue.push({ ...item, text: "", toRecipientTaskId: undefined });
      }
      return; // 回执已由 TaskDelegation 发出，这里不能再发一次
    }
    // 没有 pending/刚启动的任务：按普通消息交给大脑（“拒绝”也可能只是聊天里的一个词）。
    mainQueue.push(item);
    return;
  }

  // ── 收件人模式：无前缀文字与已攒附件一起提交给收件人 ──
  if (item.toRecipientTaskId !== undefined) {
    const taskId = item.toRecipientTaskId;
    // 「连发几张图 + 立刻发文字」时最后几张还在路上：先等队列安静一小会儿再取，
    // 免得晚到的那张被挤到下一个回合（下一个回合往往就是「用户早就问完的问题」）。
    if (config.mediaFlushDebounceMs > 0 && mediaRoute.pendingCount(from) > 0) {
      const waited = await waitForSettledAttachments({
        now: Date.now,
        sleep: async (ms) => {
          await sleep(ms);
        },
        lastBufferedAt: () => mediaRoute.lastBufferedAt(from),
        quietMs: config.mediaFlushDebounceMs,
        maxMs: config.mediaFlushDebounceMaxMs,
      });
      if (waited > 0) log.info(`media-route: 等后到的附件 ${waited}ms（#${taskId}）`);
    }
    const taken = mediaRoute.takePending(from);
    // 队列可能是**另一条任务**当收件人时攒的（临时档过期未清扫、回落常驻档，或指针换过人）：
    // 先按批次归属把旧附件交回原任务，当前消息（含附件）另起一批交给当前收件人，绝不混在一起错投。
    const split = splitPendingForTask(taken, taskId);
    if (split.old) {
      const oldNote = await deliverPending(ctx, {
        from,
        taskId: split.old.taskId,
        batch: split.old.batch,
        head: "",
        messageId: item.messageId,
        onHint: (t) => void notice(t),
      });
      log.info(
        `media-route: 旧批次归属 #${split.old.taskId}（当前收件人 #${taskId}），先交回旧任务`,
        oldNote.replace(/\n/g, " | ") || "ok",
      );
      if (oldNote) await notice(oldNote);
    }
    const batch = split.current;
    // 默认收件人：收到的附件直接随本条消息交给任务（与大脑一致），不再等文字或「好了」。
    if (item.attachments?.length) appendBatchAttachments(batch, item.messageId, item.attachments);
    const targetId = deliveryTarget(batch, taskId);
    const flushOnly = batch.items.length > 0 && isFlushWord(item.text);
    // 「好了」但队列已被清扫搬走：别把「好了」当成普通正文再发一个空回合。
    if (!batch.items.length && isFlushWord(item.text)) {
      log.info(`task: flush-word without pending(#${taskId})`);
      await notice("现在没有待提交的附件。");
      return;
    }
    const head = flushOnly ? "" : item.text.trim();
    const meta = taskMetaFor(item);
    let r: string;
    if (batch.items.length) {
      r = await deliverPending(ctx, {
        from,
        taskId: targetId,
        batch,
        head,
        messageId: item.messageId,
        meta,
        // 大文件/视频下载耗时：给用户进度，别让「好了」之后一片安静。
        onHint: (t) => void notice(t),
      });
    } else {
      r = await injectTask(from, head || item.text.trim(), targetId, undefined, {
        meta,
      });
      if (r && !findRecipientTask(from, targetId)) {
        // 任务不在了：只清指着它的档位（回落常驻或回大脑），别把后来设的收件人一起清掉。
        mediaRoute.clearPointingTo(from, targetId);
        if (mediaRoute.pendingOwner(from) === targetId) mediaRoute.clearPending(from);
      } else {
        mediaRoute.touch(from);
      }
    }
    log.info(
      `task: submit-to-recipient(#${targetId}):`,
      (head || (batch.items.length ? "(附件)" : "")).slice(0, 40),
      "->",
      r.replace(/\n/g, " | "),
    );
    if (r) await notice(r);
    return;
  }

  /**
   * 把长答复落成 .md 文件发（与大脑回话同一阈值/串行链）。额度将满且本用户回合在跑时不敢再占额度，
   * 退化成文本并参与「让位」判定——否则会把留给最终答案的最后一条挤掉。控制指令与任务指令共用。
   */
  const notifyFile = (text: string) => {
    if (turn.active?.from === from && sends.budgetOf(from).count >= consecLimit - 2)
      return notice(text, latestToken() ?? token, latestToken());
    const tok = latestToken() ?? token;
    if (delivery) {
      // DeliveryService.sendMarkdown 自己会记预算并登记 out ref。
      return delivery
        .sendMarkdown({ to: from, ctx: tok, userId: from, turnId: undefined }, text, {
          fallbackToken: tok,
          mustDeliver: true,
        })
        .then(() => undefined);
    }
    sends.budgetOf(from).count += 1; // .md 也是一条消息，占同一份额度
    return sends
      .sendMdOrdered(from, tok, text, tok, (e) => sends.holdUndelivered(from, text, e, true))
      .then(() => undefined);
  };
  // 控制指令：单独处理
  const ctrl = item.text ? parseControl(item.text) : null;
  // direct 下「加载/卸载 MCP」不在 daemon 侧处理：原样交给 Agent，由它决定怎么改自己的配置。
  if (passMcpToggleToBrain(ctrl, homeModeAtBoot === "direct")) {
    log.info("control: mcp toggle passed through to agent (direct)", JSON.stringify(ctrl));
  } else if (ctrl) {
    // owner-only（切脑/交接）：非本人 → 短提示拒绝，**不**转发给大脑（否则大脑可能替用户执行越权动作）
    if (isOwnerOnly(ctrl) && from !== owner) {
      const r = "这条指令仅登录者可用。发送「帮助」看你自己的指令。";
      log.info("control: denied(not owner)", JSON.stringify(ctrl));
      await notice(r);
      return;
    }
    // 退出收件人模式：临时档与常驻档一起清，把待投递队列里已攒的附件尽力交给原收件人后再回大脑。
    if (ctrl.kind === "toBrain") {
      const r = await leaveRecipientMode({
        ctx,
        from,
        messageId: item.messageId,
        headline: "🏠 好，之后的文字和附件交给大脑。",
      });
      log.info("control: toBrain ->", r.replace(/\n/g, " | "));
      await notice(r);
      return;
    }
    // 补发用**最新**token（切换可能几十秒，期间用户又发过消息；旧 token 可能已失效）
    const notify = (text: string) => notice(text, latestToken() ?? token, latestToken());
    let r: string;
    try {
      r = await handleControl(ctrl, from, {
        owner,
        notify,
        notifyFile,
        sensitiveAllow: ctx.sensitiveAllow,
        // 先拦截、后放行：开窗后把队列里的附件立即补发（补发失败只计数，不阻断答复）。
        releaseSensitive: () =>
          releasePendingSensitive(
            sends,
            from,
            latestToken() ?? token,
            consecLimit,
            ctx.sensitiveAllow,
          ),
      });
    } catch (e) {
      r = "处理指令出错：" + String(e);
    }
    log.info("control:", JSON.stringify(ctrl), "->", r.replace(/\n/g, " | "));
    // 空串 = 回执由回合内核自己发（如大脑停止），这里不另发一条，避免连发两条停止提示。
    if (r) await notice(r);
    return;
  }

  // ── 任务路由 ──
  const tcmd = item.text ? parseTaskControl(item.text) : null;
  if (tcmd) {
    // 用 switch + `never` 兜底：新增任务指令 kind 却忘了在这里处理，typecheck 会当场失败。
    switch (tcmd.kind) {
      case "stop": {
        if (tcmd.id !== undefined || tcmd.ids) {
          // 带了编号：只停这一轮 —— 发 session/cancel，不杀进程、不删记录、会话保留；收件人/暂存附件都不动。
          const r = stopTask(from, tcmd.ids ?? tcmd.id, undefined, {}, "stop");
          log.info("task: stop ->", r.replace(/\n/g, " | "));
          await notice(r);
          return;
        }
        // 没带编号（`/stop`、`停止任务`）：停当前收件人 —— 收件人是第 1 条任务就停它，
        // 没收件人（或收件人已不在）就是大脑那一轮，和裸「停止」同一条路。
        const to = mediaRoute.recipient(from)?.taskId;
        const live = to === undefined ? [] : liveTasks(from);
        const target = live.find((t) => t.id === to);
        if (!target) {
          // `handleControl` 的 `notify` 是控制层的两段式补发，这里是快车道：直接走 `notice` 即可。
          const notify = (text: string) => notice(text);
          const r = await handleControl({ kind: "stopTurn" }, from, {
            owner,
            notify,
            notifyFile,
            sensitiveAllow: ctx.sensitiveAllow,
          });
          log.info("task: stop(bare) -> brain:", r.replace(/\n/g, " | "));
          if (r) await notice(r);
          return;
        }
        if (target.status !== "running") {
          const role = mediaRoute.tempRecipient(from)?.taskId === to ? "收件人" : "常驻收件人";
          const r = `#${target.id} 没有在跑的回合（${STATUS_LABEL[target.status]}），不用停止——直接发消息就能接着干。\n（当前${role}是 #${target.id}；想让后面的文字交给大脑就发「回到大脑」。）`;
          log.info("task: stop(bare) -> idle:", r.replace(/\n/g, " | "));
          await notice(r);
          return;
        }
        const r = stopTask(from, target.id, undefined, {}, "stop");
        log.info("task: stop(bare) ->", r.replace(/\n/g, " | "));
        await notice(r);
        return;
      }
      case "end": {
        // 多条：逐个清暂存的附件（stopTask 内部逐条结束并汇总回执）
        const hadRecipient = mediaRoute.recipient(from)?.taskId;
        const dropped = Array.isArray(tcmd.ids)
          ? tcmd.ids.reduce((n, id) => n + purgeMediaRouteForStopped(ctx, from, id), 0)
          : purgeMediaRouteForStopped(ctx, from, tcmd.id);
        let r = stopTask(from, tcmd.ids ?? tcmd.id, undefined, {}, "end");
        if (dropped > 0) r += "\n（还有 " + dropped + " 个暂存的附件没有提交，已一并丢弃。）";
        // 收件人指针已经被 purge 清掉了：说清之后的文字/附件去哪，别让人下一条消息才发现回到大脑。
        if (hadRecipient !== undefined && mediaRoute.recipient(from)?.taskId !== hadRecipient) {
          const left = mediaRoute.stickyRecipient(from);
          r += left ? `\n📭 收件人回退到常驻 #${left.taskId}。` : "\n📭 收件人已回到大脑。";
        }
        log.info("task: end ->", r.replace(/\n/g, " | "));
        await notice(r);
        return;
      }
      case "defaultRecipient": {
        if (tcmd.id === undefined && !tcmd.off) {
          const r = describeRecipient(mediaRoute, from);
          log.info("task: default-recipient(query):", r.split("\n")[0]);
          await notice(r);
          return;
        }
        if (tcmd.off) {
          const r = await leaveRecipientMode({
            ctx,
            from,
            messageId: item.messageId,
            headline: "🏠 已清掉默认收件人，之后的文字和附件交给大脑。",
          });
          log.info("task: default-recipient(off) ->", r.replace(/\n/g, " | "));
          await notice(r);
          return;
        }
        const id = tcmd.id!;
        const t = findRecipientTask(from, id);
        if (!t) {
          await notice(`没有 #${id} 号任务。发「任务列表」看现有编号。`);
          return;
        }
        // 常驻档会盖掉临时档：说了「默认」就该立刻生效，不能让临时档还挡在前面到期。
        const temp = mediaRoute.tempRecipient(from);
        const replaced = temp && temp.taskId !== id ? temp.taskId : undefined;
        armAndFlush(ctx, from, id, notice, true);
        log.info(`task: default-recipient(#${id}) armed`);
        await notice(
          `✅ 已把 #${id} 设为默认收件人：之后你发的文字、图片、文件都交给它，直到你发「默认收件人 大脑」。` +
            (replaced ? `\n（原来的临时收件人 #${replaced} 已撤掉。）` : "") +
            "\n只想问大脑一句发「问大脑：…」。",
        );
        return;
      }
      case "overview": {
        const r = renderTaskOverview(listTasks(from));
        log.info(`task: overview(${from}):`, r.split("\n")[0]);
        await notice(r);
        return;
      }
      case "tasks": {
        const list = renderTaskList(from);
        log.info(`task: list(${from}):`, list.split("\n")[0]);
        await notice(list);
        return;
      }
      case "taskResult": {
        // 全文回显：长结果转 .md 文件（与大脑回话同一阈值），不在微信里截断——列表那格只是 80 字摘要。
        const r = renderTaskResult(from, tcmd.id);
        log.info(`task: result(#${tcmd.id}) ${r.length} chars`);
        if (replyBytes(r) <= LONG_REPLY_THRESHOLD) await notice(r);
        // 与 notifyFile 同一套规则：额度将满就退化文本（并参与让位判定），否则落 .md
        else await notifyFile(r);
        return;
      }
      case "resumeAll": {
        const r = await resumeAllInterrupted(from);
        log.info("task: resume-all ->", r.replace(/\n/g, " | "));
        await notice(r);
        return;
      }
      case "restore": {
        const r = await restoreTask(from, tcmd.id, tcmd.query);
        log.info(`task: restore(${tcmd.id ?? tcmd.query ?? "recent"}) ->`, r.replace(/\n/g, " | "));
        await notice(r);
        return;
      }
      case "computerContinue": {
        const hadRecipient = mediaRoute.recipient(from)?.taskId;
        let r = await handoffToComputer(from, tcmd.id);
        if (listTasks(from).find((t) => t.id === tcmd.id)?.status === "on_computer") {
          const dropped = purgeMediaRouteForStopped(ctx, from, tcmd.id);
          if (dropped > 0) r += "\n（还有 " + dropped + " 个暂存的附件没有提交，已一并丢弃。）";
          if (hadRecipient !== undefined && mediaRoute.recipient(from)?.taskId !== hadRecipient) {
            const left = mediaRoute.stickyRecipient(from);
            r += left ? `\n📭 收件人回退到常驻 #${left.taskId}。` : "\n📭 收件人已回到大脑。";
          }
        }
        log.info(`task: computer-continue(#${tcmd.id}) ->`, r.replace(/\n/g, " | "));
        await notice(r);
        return;
      }
      case "recipient": {
        // 裸 `#N` 或 `发给任务 N`：只设指针，不产生文本
        const t = findRecipientTask(from, tcmd.id);
        if (!t) {
          await notice(`没有 #${tcmd.id} 号任务。发「任务列表」看现有编号。`);
          return;
        }
        armAndFlush(ctx, from, t.id, notice, false);
        const secs = Math.round(config.mediaRecipientTtlMs / 1000);
        log.info(`task: recipient(#${t.id}) armed`);
        await notice(
          `✅ 已把 #${t.id} 设为收件人：接下来 ${secs} 秒内你发的文字、图片、文件都交给它。\n` +
            `想长期用它发「默认收件人 #${t.id}」；想回大脑发「回到大脑」，只想问大脑一句发「问大脑：…」。`,
        );
        return;
      }
      case "reply": {
        const r = await injectTask(from, tcmd.text, tcmd.id, undefined, {
          meta: taskMetaFor(item),
        });
        log.info(`task: inject(#${tcmd.id}):`, tcmd.text.slice(0, 40));
        if (r) await notice(r);
        return;
      }
      case "toWorker": {
        // 带 agent 名 = 指定 agent 起一条**新任务**（多任务并行）；不带 = 沿用「有任务就发给它，没有就派发」。
        if (tcmd.agentToken) {
          // 指定的 agent **只对这条任务生效**，不改默认任务大脑：那是账号级状态（`切换任务大脑` 是 owner-only），顺手改会让「派一条任务」变成一次隐形的全局设置变更，也破坏微信与 CLI（`--agent` 只影响那一条任务）两边的对称。
          const r = dispatchTask(from, tcmd.text, {
            agentKey: tcmd.agentToken,
            meta: taskMetaFor(item),
          });
          log.info(`task: dispatch(agent=${tcmd.agentToken}):`, r.replace(/\n/g, " | "));
          await notice(r);
          return;
        }
        // 明确发给 worker：**一律派发新任务**（2026-11-17 改）。
        // 此前是「有活跃任务就发给它/追加」，但活跃与否是用户看不见的状态（`waiting` 也算活跃）：同一句「任务：…」时而新建、时而被旧任务吞掉，是隐藏状态的心智负担。
        // 接着某条任务说话有两条显式通道：`#N 正文`、收件人模式下的无前缀文字（先发 `#N` 设为收件人），所以这里不需要兼任追加。
        // 不「续跑」已中断的：那是「继续」/`#n 继续` 的事，明确派发就该是新的活。
        const running = liveTasks(from);
        const r = dispatchTask(from, tcmd.text, {
          ...(tcmd.agentToken ? { agentKey: tcmd.agentToken } : {}),
          meta: taskMetaFor(item),
        });
        log.info(
          tcmd.agentToken ? `task: dispatch(agent=${tcmd.agentToken}):` : "task: dispatch:",
          r.replace(/\n/g, " | "),
        );
        await notice(r + parallelTaskHint(running));
        return;
      }
      default: {
        // 新增 kind 时这里会报「类型不可赋值给 never」，提醒补 case。
        const unhandled: never = tcmd;
        void unhandled;
      }
    }
  }

  // 裸「继续」不再在这里续跑任务（2026-12-09 收缩）：它只用于「连发上限暂停进度」的恢复，
  // 由 poller 在入队前拦下；任务续跑一律显式寻址——`#<编号> 继续` 或「全部继续」。
  mainQueue.push(item);
}
/**
 * `fastQueue` 的唯一消费者：控制指令与任务指令走这里，和大脑回合并行，绝不 await 长执行。
 * 命名同 `mainLoop`——「队列消费者」不叫 worker，免得和任务 Worker（`tasks/worker-pool.ts`）混淆。
 */
export async function fastLoop(deps: FastLaneDeps): Promise<void> {
  const { ctx } = deps;
  const { account, sends, state } = ctx;
  while (true) {
    if (isSessionPaused(account.botId)) {
      await sleep(Math.min(getRemainingPauseMs(account.botId), 30_000) || 30_000);
      continue;
    }
    const item = await deps.queue.take();
    try {
      await handleFastItem(deps, item);
    } catch (e) {
      log.error("fast command error:", describeError(e, import.meta.url));
      await sends
        .sendNotice(
          item.from,
          item.contextToken,
          "处理这条指令时出错了，请再发一次试试。",
          state.contextTokens[`${account.botId}:${item.from}`],
        )
        .catch(() => {});
    }
  }
}
