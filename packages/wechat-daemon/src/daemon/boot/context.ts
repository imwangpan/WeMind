import { createLogger, describeError } from "@wemind/wechat-ilink-core";
import { findRecipientTask, injectTask, taskKeyOf } from "../../tasks/task-manager.js";
import {
  composeAgentText,
  mediaInstructionFallback,
  prepareInboundMedia,
} from "../messaging/inbound-media.js";
import { MediaRoute, type PendingBatch } from "../media-route.js";
import { WorkQueue } from "../queues.js";
import type { QueuedMsg } from "../daemon-context.js";
import type { TurnState } from "../turn/turn.js";

export const log = createLogger("wechat-daemon");

export const CONSEC_SEND_LIMIT = Number(process.env.WECHAT_CONSEC_SEND_LIMIT) || 10;
// 工具进度默认发文本「步骤 N」。结构化 item（11/12）**默认关闭**：官方 2.4.10 虽然定义了它，但真机微信客户端
// 不渲染（服务端 200、空响应、不分配 message_id；2026-08 第三方 SDK 与 2026-10 galley 均复现），发了只会白占带宽/打断 typing。
// 设 WECHAT_TOOL_PROGRESS_ITEMS=1 可提前启用（协议已对齐 FINISH + run_id，等微信端开放即可用）。
export const TOOL_PROGRESS_ITEMS = process.env.WECHAT_TOOL_PROGRESS_ITEMS === "1";

export { parallelTaskHint, planProgressEmission, shouldSendToolEnd } from "../turn/turn-policy.js";
export type { ProgressEmissionPlan } from "../turn/turn-policy.js";

// 静默期心跳默认 90s（2026-12-11 由 15s 放宽：15s 一条会把微信连发额度全花在「还在处理中」上，
// 5 分钟的回合光心跳就 20 条，真正的进度反而被掐断）；2026-12-12 再加一层按回合封顶（MAX_PROGRESS_PER_TURN，默认 3 条），
// 两者同时管：心跳管「静默多久提醒一次」，封顶管「一回合最多发几条」——长回合不再刷屏，也不再发「接近上限」那条。
// 5 分钟的回合光心跳就 20 条，真正的进度反而被掐断）；间隔在每回合开头算，见 turn.ts 的 heartbeatMsValue。
export const HEARTBEAT_DEFAULT_MS = 90_000;

// 当前进行中回合（worker 串行，只有一个）：记录发往用户与所用 token（token 可被「继续」更新）。
export const turnState: TurnState = { activeTurn: null };

// homeMode 在启动时定一次：运行期改 runtime.json 不该让同一批消息一半按 direct、一半按 managed 处理。
// `wemind config home-mode` 的回执明确要求重启 daemon，运行期覆盖不属于受支持的用法。
/**
 * 快车道：控制指令与任务指令不进大脑队列。大脑一条回合可能跑十几分钟，若共用队列，
 * 「结束任务」「任务列表」「#n 继续」会一直排在那条回合后面——任务侧明明独立于大脑。
 * 快车道自己串行（命令之间保序），只与大脑并发。
 */
export const msgQueue = new WorkQueue<QueuedMsg>();
export const fastQueue = new WorkQueue<QueuedMsg>();

// ===== 收件人模式：让 worker 也能收到图片/文件这类没有文字可寻址的消息 =====
// 微信一条消息塞不下「文字 + 图片」，图片/文件单独到达、正文为空，路由只能靠上文状态。
// 收件人指向某条任务；在它到期前，非文本消息进「待投递队列」，纯文本（非命令）标记为一起提交；
// 提交点（文本到达 / 「好了」 / 空闲到期）把附件与文字合成一个多模态回合交给任务。内存态、不落盘。
// 默认 3 分钟：发一组图（每张是一条消息）+ 补一句说明常常超过 1 分钟，太短会在中途切回大脑。
export const MEDIA_RECIPIENT_TTL_MS = Number(process.env.WEMIND_MEDIA_RECIPIENT_TTL_MS) || 180_000;
export const mediaRoute = new MediaRoute(MEDIA_RECIPIENT_TTL_MS);
// 提交前等「后到的图」并批的静默窗口。微信里一张图一条消息，连发几张再立刻发文字时，最后几张往往还在路上；
// 等到队列安静 `MEDIA_FLUSH_DEBOUNCE_MS` 才提交（用户一直发图时最多等到 `MEDIA_FLUSH_DEBOUNCE_MAX_MS`）。0 = 关闭。
export const MEDIA_FLUSH_DEBOUNCE_MS = (() => {
  const v = Number(process.env.WEMIND_MEDIA_FLUSH_DEBOUNCE_MS ?? 700);
  return Number.isFinite(v) && v >= 0 ? v : 700;
})();
export const MEDIA_FLUSH_DEBOUNCE_MAX_MS = 3_000;

/**
 * 任务被结束时清掉与它相关的收件人状态（微信 `结束任务` 与本地 `wemind task-end` 共用）。
 * 指针可能已过期（15s 清扫还没轮到），所以「是不是它」同时看指针与批次归属；只清自己，不误伤后来设置的收件人。
 * 返回被丢弃的暂存附件数（调用方据此在回执里交代清楚）。
 */
export function purgeMediaRouteForStopped(from: string, id?: number | "all"): number {
  const dropped = mediaRoute.purgeForStopped(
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
export async function deliverPending(params: {
  from: string;
  taskId: number;
  batch: PendingBatch;
  head: string;
  messageId: string;
  onHint?: (text: string) => void;
  /** 是否真的交到任务手里（调用方据此决定回执措辞：交出去了 vs 没交出去）。 */
  onOutcome?: (ok: boolean) => void;
}): Promise<string> {
  const { from, taskId, batch, head, messageId, onHint, onOutcome } = params;
  const prepared = await prepareInboundMedia(batch.items, { messageId, onHint, role: "worker" });
  const body = composeAgentText(head, prepared.notes);
  const failNote = prepared.failures.length
    ? `（有 ${prepared.failures.length} 个附件没能下载：${prepared.failures.join("、")}。请重新发一次。）`
    : "";
  // 全部附件都下载失败、又没有正文时，不要再说「用户发来图片」——那会让 agent 以为图在。
  const fallback = !prepared.failures.length && !body ? mediaInstructionFallback(prepared) : "";
  const text = [body || fallback, failNote].filter(Boolean).join("\n\n");
  // 这条路径覆盖「换收件人 / 回到大脑 / 超时清扫 / 收件人提交」四个入口，日志必须留下痕迹，否则真机只能靠猜。
  log.info(
    `media-route: deliver to #${taskId} attachments=${batch.items.length} images=${prepared.images.length} failures=${prepared.failures.length}`,
  );
  let delivered = true;
  let note = injectTask(from, text, taskId, undefined, {
    images: prepared.images.length ? prepared.images : undefined,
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
      const cleared = mediaRoute.clearPointingTo(from, taskId);
      if (mediaRoute.pendingOwner(from) === taskId) mediaRoute.clearPending(from);
      if (cleared.temp || cleared.sticky) {
        const left = mediaRoute.stickyRecipient(from);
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
  mediaRoute.touch(from);
  // 续跑这类回执要告诉用户，但它不是失败。
  if (note) log.info(`media-route: deliver to #${taskId} note:`, note.replace(/\n/g, " | "));
  return [failNote ? `⚠️ ${failNote}` : "", note].filter(Boolean).join("\n");
}

/**
 * 设置收件人；若还有指向旧任务的暂存附件，先提交给旧任务再切换（绝不静默错投/丢弃）。
 * `sticky = true` 是常驻档（`默认收件人 #N`），否则是 `#N` 的临时档。
 */
export function armAndFlush(
  from: string,
  taskId: number,
  notify: (text: string) => void | Promise<void>,
  sticky = false,
): void {
  const displaced = mediaRoute.swapRecipient(from, taskId, taskKeyOf(taskId, from), sticky);
  if (!displaced) return;
  const { oldTaskId, batch } = displaced;
  log.info(
    `media-route: swap recipient -> #${taskId}，先把 ${batch.items.length} 个暂存附件交给 #${oldTaskId}（${from}）`,
  );
  void deliverPending({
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

/** 快车道的单条处理：控制指令 + 任务指令。它们不经过大脑，因此不必排在长回合后面。 */

/** 快车道循环：与大脑回合并发，命令之间保持入队顺序。 */
