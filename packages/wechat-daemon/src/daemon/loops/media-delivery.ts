import { createLogger, describeError } from "@wemind/wechat-ilink-core";
import { findRecipientTask, injectTask, taskKeyOf } from "../../tasks/task-manager.js";
import {
  composeAgentText,
  mediaInstructionFallback,
  prepareInboundMedia,
} from "../messaging/inbound-media.js";
import type { PendingBatch } from "../media-route.js";
import type { DaemonContext } from "../daemon-context.js";
import type { TaskMessageMeta } from "../../tasks/task-runtime.js";
import { normalizeInbound } from "../turn/inbound.js";
import type { InboundMessage } from "../turn/contracts.js";

const log = createLogger("wechat-daemon");

/**
 * 任务被结束时清掉与它相关的收件人状态（微信 `结束任务` 与本地 `wemind task-end` 共用）。
 * 指针可能已过期（15s 清扫还没轮到），所以「是不是它」同时看指针与批次归属；只清自己，不误伤后来设置的收件人。
 * 返回被丢弃的暂存附件数（调用方据此在回执里交代清楚）。
 */
export function purgeMediaRouteForStopped(
  ctx: DaemonContext,
  from: string,
  id?: number | "all",
): number {
  const dropped = ctx.mediaRoute.purgeForStopped(
    from,
    id,
    (taskId) => !!findRecipientTask(from, taskId),
  );
  if (dropped > 0)
    log.info(
      `media-route: stop #${id ?? "?"} dropped ${dropped} buffered attachment(s)（${from}）`,
    );
  return dropped;
}

/**
 * 把一批暂存附件（可带正文）作为一个**多模态回合**投递给任务。
 * 返回需要回给用户的说明（成功且无异常时为空串）。
 */
export async function deliverPending(
  ctx: DaemonContext,
  params: {
    from: string;
    taskId: number;
    batch: PendingBatch;
    head: string;
    messageId: string;
    /** 引用/附件等结构化入站信息（由 task-runtime 统一拼 prompt / 写历史） */
    meta?: TaskMessageMeta;
    onHint?: (text: string) => void;
    /** 是否真的交到任务手里（调用方据此决定回执措辞：交出去了 vs 没交出去）。 */
    onOutcome?: (ok: boolean) => void;
  },
): Promise<string> {
  const { from, taskId, batch, head, messageId, meta, onHint, onOutcome } = params;
  const prepared = await prepareInboundMedia(batch.items, {
    messageId,
    onHint,
    role: "worker",
    homeMode: ctx.homeModeAtBoot,
    inboundMediaPruner: ctx.inboundMediaPruner,
  });
  const body = composeAgentText(head, prepared.notes);
  const failNote = prepared.failures.length
    ? `（有 ${prepared.failures.length} 个附件没能下载：${prepared.failures.join("、")}。请重新发一次。）`
    : "";
  // 全部附件都下载失败、又没有正文时，不要再说「用户发来图片」——那会让 agent 以为图在。
  const fallback = !prepared.failures.length && !body ? mediaInstructionFallback(prepared) : "";
  const text = [body || fallback, failNote].filter(Boolean).join("\n\n");
  // 按消息分组保留每条入站消息的 messageId/附件，历史引用与附件元数据不丢也不串。
  const groups = batch.parts?.length
    ? batch.parts
    : [{ messageId: messageId || undefined, items: batch.items }];
  let triggerIdx = groups.findIndex((g) => !!messageId && g.messageId === messageId);
  if (triggerIdx < 0) triggerIdx = groups.length - 1;
  const inbounds: InboundMessage[] = groups.map((g, idx) => {
    const isTrigger = idx === triggerIdx;
    const initializedAt = meta?.createdAt ?? Date.now();
    return normalizeInbound(
      {
        text: isTrigger ? head : "",
        quote: isTrigger ? meta?.quote : undefined,
        attachments: g.items,
        notes: isTrigger
          ? [
              ...(fallback ? [fallback] : []),
              ...(failNote ? [failNote] : []),
              ...(prepared.notes ?? []),
            ]
          : undefined,
        messageId: g.messageId || (isTrigger ? messageId : undefined),
        source: meta?.fromTaskId !== undefined ? "collab" : "wechat",
        fromTaskId: meta?.fromTaskId,
        receivedAt: initializedAt,
      },
      from,
    );
  });
  // 这条路径覆盖「换收件人 / 回到大脑 / 超时清扫 / 收件人提交」四个入口，日志必须留下痕迹，否则真机只能靠猜。
  log.info(
    `media-route: deliver to #${taskId} attachments=${batch.items.length} images=${prepared.images.length} failures=${prepared.failures.length}`,
  );
  let delivered = true;
  let note = await injectTask(from, text, taskId, undefined, {
    images: prepared.images.length ? prepared.images : undefined,
    meta: {
      ...(meta ?? {
        fromRole: "external" as const,
        expectsReply: false,
        createdAt: Date.now(),
      }),
      messageId: meta?.messageId || messageId,
      inbounds,
    },
    // 返回值里既有错误也有「正在续跑」这类人话回执，不能拿「非空」当失败判据。
    onOutcome: (ok) => {
      delivered = ok;
      onOutcome?.(ok);
    },
  });
  if (!delivered) {
    log.warn(`media-route: deliver to #${taskId} failed:`, note.replace(/\n/g, " | "));
    // 任务不在了：只清**属于这条任务**的档位/队列，如实交代（绝不静默丢附件）。
    // 不能无条件 clear：调用方可能在旧批次投递期间已经设了 #2，清掉就把新收件人和新附件一起毁了。
    if (!findRecipientTask(from, taskId)) {
      const cleared = ctx.mediaRoute.clearPointingTo(from, taskId);
      if (ctx.mediaRoute.pendingOwner(from) === taskId) ctx.mediaRoute.clearPending(from);
      if (cleared.temp || cleared.sticky) {
        const left = ctx.mediaRoute.stickyRecipient(from);
        note = [
          note,
          left
            ? `📭 #${taskId} 已经不在了，收件人回退到常驻 #${left.taskId}。`
            : `📭 #${taskId} 已经不在了，收件人回到大脑。`,
        ]
          .filter(Boolean)
          .join("\n");
      }
    }
    return note;
  }
  ctx.mediaRoute.touch(from);
  // 续跑这类回执要告诉用户，但它不是失败。
  if (note) log.info(`media-route: deliver to #${taskId} note:`, note.replace(/\n/g, " | "));
  return [failNote ? `⚠️ ${failNote}` : "", note].filter(Boolean).join("\n");
}

/**
 * 设置收件人；若还有指向旧任务的暂存附件，先提交给旧任务再切换（绝不静默错投/丢弃）。
 * `sticky = true` 是常驻档（`默认收件人 #N`），否则是 `#N` 的临时档。
 */
export function armAndFlush(
  ctx: DaemonContext,
  from: string,
  taskId: number,
  notify: (text: string) => void | Promise<void>,
  sticky: boolean,
): void {
  const displaced = ctx.mediaRoute.swapRecipient(from, taskId, taskKeyOf(taskId, from), sticky);
  if (!displaced) return;
  const { oldTaskId, batch } = displaced;
  log.info(
    `media-route: swap recipient -> #${taskId}，先把 ${batch.items.length} 个暂存附件交给 #${oldTaskId}（${from}）`,
  );
  void deliverPending(ctx, {
    from,
    taskId: oldTaskId,
    batch,
    head: "",
    messageId: batch.messageIds.at(-1) ?? "",
  })
    .then((note) => {
      const msg = note
        ? `📎 切换收件人前先把暂存的附件交给 #${oldTaskId}：${note}`
        : `📎 已先把 ${batch.items.length} 个暂存附件提交给 #${oldTaskId}，现在 #${taskId} 是收件人。`;
      try {
        void notify(msg);
      } catch (e) {
        log.warn("media-route: switch notice failed:", describeError(e, import.meta.url));
      }
    })
    .catch((e) =>
      log.warn("media-route: flush on switch failed:", describeError(e, import.meta.url)),
    );
}
