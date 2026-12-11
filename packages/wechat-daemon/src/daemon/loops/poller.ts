import {
  adoptSuggestedLongpoll,
  createLogger,
  describeError,
  saveState,
  compareMessageIds,
  getUpdates,
  isSessionPaused,
  getRemainingPauseMs,
  ILinkError,
  MessageType,
  SESSION_EXPIRED_ERRCODE,
  pauseSession,
  maxMessageId,
  rememberMessageId,
  MessageItemType,
  DEFAULT_LONGPOLL_MS,
  type AccountData,
  type ServerState,
} from "@wemind/wechat-ilink-core";
import { createRepeatLog } from "../../shared/io/repeat-log.js";
import {
  parseControl,
  parseTaskControl,
  isFastLane,
  parseBrainEscape,
  passMcpToggleToBrain,
} from "../daemon-routing.js";
import { extractInbound } from "../daemon-routing.js";
import { finishPollBatch } from "../messaging/poller-batch.js";
import { formatIdleBeat, idleBeatMsFromEnv } from "../messaging/idle-beat.js";
import { isAuthorizedSender } from "../access.js";
import { findRecipientTask } from "../../tasks/task-manager.js";
import { decideInboundRoute, type MediaRoute, type PendingBatch } from "../media-route.js";
import type { QueuedMsg } from "../daemon-context.js";
import type { WorkQueue } from "../queues.js";
import type { SendPipeline } from "../messaging/send-pipeline.js";
import type { TurnState } from "../turn/turn.js";

const log = createLogger("wechat-daemon/poll");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type PollerDeps = {
  account: AccountData;
  owner: string;
  state: ServerState;
  sends: SendPipeline;
  mainQueue: WorkQueue<QueuedMsg>;
  fastQueue: WorkQueue<QueuedMsg>;
  deliverPending: (params: {
    from: string;
    taskId: number;
    batch: PendingBatch;
    head: string;
    messageId: string;
    onHint?: (text: string) => void;
    onOutcome?: (ok: boolean) => void;
  }) => Promise<string>;
  mediaRoute: MediaRoute;
  isAllowed: (from: string) => boolean;
  getHomeMode: () => string;
  turnState: TurnState;
  /**
   * 回合进行中来了新消息：先试着插进**正在跑的那个回合**（返回 true = 已插，不用再入队）。
   * 只有 agent 自报支持插话时才会真的发；不支持/失败一律返回 false，照旧排队。
   */
  trySteer?: (from: string, text: string) => Promise<boolean>;
};

/**
 * 这条消息能不能试插话：只限纯文字（带附件的走媒体路径，不半路拆成纯文字），
 * 并且注入了 `trySteer`（没注入就当不支持，照样入队）。
 */
export function canSteer(queued: QueuedMsg, hasSteer: boolean): boolean {
  return hasSteer && queued.attachments.length === 0 && queued.text.trim().length > 0;
}

/**
 * `getupdates` 返回 `ret=-1`（游标无效）时自愈：清空游标重新同步。
 *
 * 实测：服务端不认识 `get_updates_buf` 就回 -1，而且**原样重试永远是 -1**。
 * 当成普通网络错误处理的话，每 2 秒拿同一个坏游标重试——state.json 一旦被改坏，
 * 这个账号就再也收不到消息，只能重新登录。清空游标是服务端给的出路（空游标 = 首次拉取）。
 *
 * **`lastMessageId` 必须一起清**：清空游标后服务端会从这个账号的起点重放历史，
 * 而下面 `news` 的过滤是 `message_id > lastMessageId`——留着旧高水位，重放出来的那批会被整体筛掉，
 * 用户看到的是「日志一行 warn，消息全没了」。去重改由 `seenMessageIds` 兜（它是防重放的主防线），
 * 已处理过的 ID 照样跳过，没处理过的才进队列。
 */
export function recoverInvalidCursor(state: ServerState, e: unknown): boolean {
  if (!(e instanceof ILinkError) || e.kind !== "invalid_cursor") return false;
  log.warn(
    `getUpdates 游标无效(-1) → 清空游标与高水位重新同步（原游标：${state.updatesBuf.slice(0, 12) || "空"}…，原高水位：${state.lastMessageId || "空"}）`,
  );
  state.updatesBuf = "";
  // 高水位归零：否则重放的历史会被 `compareMessageIds(...) > state.lastMessageId` 整批过滤掉。
  state.lastMessageId = "";
  saveState(state);
  return true;
}

export async function pollerLoop(deps: PollerDeps): Promise<void> {
  const {
    account,
    owner,
    state,
    sends,
    mainQueue,
    fastQueue,
    deliverPending,
    mediaRoute,
    isAllowed,
    getHomeMode,
    turnState,
    trySteer,
  } = deps;
  // 网络断开时 getUpdates 每 2s 失败一次；不节流会把同一行刷满 10MB 日志，把之前的线索顶进轮转文件。
  const pollErrors = createRepeatLog((line, kind) =>
    kind === "recovery" ? log.info(line) : log.error("getUpdates error:", line),
  );
  /** 本轮连续清游标的次数：只给一次立即恢复，第二次起退避，避免 -1 变成请求+写盘热循环。 */
  let cursorRecoveries = 0;
  // 空闲心跳：长时间没有消息时周期性打一行，证明轮询循环还活着（排查「消息没到」时用来区分空转与卡死）。
  const beatMs = idleBeatMsFromEnv();
  let idleSince = Date.now();
  /** 本轮长轮询的等待上限：默认 35s；服务端哪天返回 `longpolling_timeout_ms` 就改用它。 */
  let waitMs = DEFAULT_LONGPOLL_MS;
  let lastBeat = idleSince;
  let polls = 0;
  let recvCount = 0;
  log.info(
    `poll start: buf=${state.updatesBuf ? `${state.updatesBuf.slice(0, 12)}…` : "空"} last=${state.lastMessageId} wait=${Math.round(waitMs / 1000)}s`,
  );
  while (true) {
    if (isSessionPaused(account.botId)) {
      await sleep(Math.min(getRemainingPauseMs(account.botId), 60_000) || 60_000);
      continue;
    }
    let resp;
    try {
      resp = await getUpdates({
        baseUrl: account.baseUrl,
        token: account.botToken,
        updatesBuf: state.updatesBuf,
        timeoutMs: waitMs,
      });
    } catch (e) {
      // 游标无效（-1）不算网络错误：清空游标立刻重拉一次；还回 -1 就退避，
      // 否则服务端不认空游标时会变成「每 2s 一个请求 + 一次写盘」的热循环。
      if (recoverInvalidCursor(state, e)) {
        cursorRecoveries += 1;
        if (cursorRecoveries > 1) {
          pollErrors.error("清空游标后服务端仍返回 -1，退避 10s 再试");
          await sleep(10_000);
        }
        continue;
      }
      pollErrors.error(String(e));
      await sleep(2000);
      continue;
    }
    const nextWait = adoptSuggestedLongpoll(waitMs, resp.longpolling_timeout_ms);
    if (nextWait !== waitMs) {
      log.info(`服务端建议长轮询超时 ${resp.longpolling_timeout_ms}ms → 下一轮改为 ${nextWait}ms`);
      waitMs = nextWait;
    }
    try {
      if (resp.errcode === SESSION_EXPIRED_ERRCODE) {
        log.info(
          "session expired (-14); pausing 1h. Send a WeChat message to revive after re-login.",
        );
        pauseSession(account.botId);
        continue;
      }
      if (resp.errcode) {
        pollErrors.error(`server error: ${resp.errcode} ${resp.errmsg ?? ""}`);
        await sleep(2000);
        continue;
      }
      pollErrors.success();
      if (resp.get_updates_buf) state.updatesBuf = resp.get_updates_buf;

      const news = (resp.msgs ?? []).filter(
        (m) =>
          m.message_type === MessageType.USER &&
          m.message_id &&
          compareMessageIds(m.message_id, state.lastMessageId) > 0,
      );
      polls += 1;
      if (news.length === 0) {
        const now = Date.now();
        if (beatMs > 0 && now - lastBeat >= beatMs) {
          log.info(
            formatIdleBeat({
              idleMs: now - idleSince,
              polls,
              recv: recvCount,
              buf: state.updatesBuf,
              lastMessageId: state.lastMessageId,
              waitMs,
            }),
          );
          lastBeat = now;
        }
      } else {
        idleSince = lastBeat = Date.now();
        recvCount += news.length;
        // 真收到新消息才算「游标恢复健康」：长轮询超时被 getUpdates 伪装成空结果（`ret: 0, msgs: []`），
        // 那种「成功轮」也归零的话，连续的 -1 永远进不了上面的 10s 退避，变成「请求 + 写盘」热循环。
        cursorRecoveries = 0;
      }
      const seenBefore = new Set(state.seenMessageIds ?? []);
      // 先登记本批所有最新 token（发送时取最新的那个）
      for (const m of news) {
        const f = m.from_user_id ?? "";
        if (isAuthorizedSender(f, owner, isAllowed))
          log.info(
            `recv msg id=${m.message_id} ctx=…${m.context_token ? m.context_token.slice(-12) : "NONE"} age=${m.create_time_ms ? Math.round((Date.now() - m.create_time_ms) / 1000) + "s" : "?"}`,
          );
        if (m.context_token) {
          state.contextTokens[`${account.botId}:${f}`] = m.context_token;
          sends.markFresh(f); // 本进程拿到的 token——此后该用户的 -2 不再当「旧 token」挂起
        }
      }
      let enq = false;
      for (const msg of news) {
        const messageId = msg.message_id ?? "0";
        state.lastMessageId = maxMessageId(state.lastMessageId, messageId);
        // 本批/本进程已处理过的 ID 直接跳过。服务端游标 updatesBuf 才是防重放的主防线；
        // 旧版 number 游标刚迁移时 seenMessageIds 可能是空的，不能依赖它补历史。
        if (seenBefore.has(messageId)) {
          log.info(`skip duplicate message id=${messageId}`);
          continue;
        }
        seenBefore.add(messageId);
        state.seenMessageIds = rememberMessageId(state.seenMessageIds ?? [], messageId);
        const from = msg.from_user_id ?? "";
        if (!isAuthorizedSender(from, owner, isAllowed)) {
          log.info("ignore unauthorized sender:", from);
          continue;
        }
        const parts = extractInbound(msg);
        const text = parts.text;
        const voiceItem = (msg.item_list ?? []).find(
          (it) => it.type === MessageItemType.VOICE,
        )?.voice_item;
        if (voiceItem)
          log.info(
            `recv voice: text=${voiceItem.text ? `"${voiceItem.text.slice(0, 30)}"` : "(空,无微信转写)"} playtime=${voiceItem.playtime ?? "?"}`,
          );
        // 只引用、不输入正文的消息也要入队（由 mainLoop 明确提示），不能静默丢。
        if (
          !text &&
          parts.attachments.length === 0 &&
          parts.unsupportedTypes.length === 0 &&
          !parts.quote
        ) {
          log.info("skip empty/unsupported message");
          continue;
        }
        if (parts.unsupportedTypes.length)
          log.info(`recv unsupported item types: [${parts.unsupportedTypes.join(",")}]`);
        // 服务端按「距用户上一条消息」计连续发送数 → 任何来自 owner 的消息都重置该用户计数 + 退出等待段。但已经进了 replyChain、会在本条消息之后才上线路的发送（补发、上一回合没发完的）仍占新窗口的额度，所以不能直接清零，而是把它们算进来。
        const b = sends.budgetOf(from);
        const wasAwaiting = b.awaiting;
        b.count = sends.inflightCount(from);
        b.awaiting = false;
        // 「继续」且当前回合正处于「等待继续」段：换用本消息新 token 恢复，且仅作恢复信号、不入队
        if (
          text.trim() === "继续" &&
          turnState.activeTurn &&
          turnState.activeTurn.from === from &&
          wasAwaiting
        ) {
          turnState.activeTurn.token = msg.context_token ?? turnState.activeTurn.token;
          log.info("收到「继续」(等待中) → 恢复进度、重置计数、换新 token");
          continue;
        }
        const queued: QueuedMsg = {
          from,
          text,
          attachments: parts.attachments,
          quote: parts.quote,
          unsupportedTypes: parts.unsupportedTypes,
          messageId,
          createTimeMs: msg.create_time_ms,
          contextToken: msg.context_token,
        };
        // 收件人模式：非文本消息进待投递队列；无前缀文字标记为交给收件人，与已攒附件一起提交。
        // 命令优先——带附件的命令仍走原路径，不悄悄吞掉指令（见 decideInboundRoute）。
        const ctrl = parseControl(text);
        const tctrl = parseTaskControl(text);
        const brainEscape = text ? parseBrainEscape(text) : null;
        let recipient = mediaRoute.recipient(from);
        // 收件人指着一条已经不在表里的任务（被结束、记录被清）：别把消息投给幽灵。
        // 清掉指着它的档位、说明之后交给谁，然后照常往下走到大脑——不报错，也不丢这条消息。
        if (recipient && !findRecipientTask(from, recipient.taskId)) {
          const gone = recipient.taskId;
          mediaRoute.clearPointingTo(from, gone);
          const left = mediaRoute.stickyRecipient(from);
          void sends
            .sendNotice(
              from,
              msg.context_token,
              left
                ? `📭 #${gone} 已经不在了，收件人回退到常驻 #${left.taskId}。`
                : `📭 #${gone} 已经不在了，收件人回到大脑。`,
              state.contextTokens[`${account.botId}:${from}`],
            )
            .catch(() => {});
          recipient = mediaRoute.recipient(from);
        }
        const route = decideInboundRoute({
          recipientTaskId: recipient?.taskId ?? null,
          attachmentCount: parts.attachments.length,
          hasText: !!text.trim(),
          hasCommand: !!(ctrl || tctrl || brainEscape),
          fastLane: isFastLane(text, parts.attachments.length),
          mcpToBrain: passMcpToggleToBrain(ctrl, getHomeMode() === "direct"),
        });
        if (route.kind === "buffer") {
          const { first, count, displaced } = mediaRoute.buffer(
            from,
            parts.attachments,
            messageId,
            route.recipientTaskId,
          );
          // 队列里原来攒的是另一条任务的附件（指针换过人）：先交回原任务，绝不改归属。
          if (displaced)
            void deliverPending({
              from,
              taskId: displaced.taskId,
              batch: displaced.batch,
              head: "",
              messageId,
            })
              .then((note) => {
                const text = note
                  ? `📎 先把你之前给 #${displaced.taskId} 的附件交回去了：${note}`
                  : `📎 你之前给 #${displaced.taskId} 的 ${displaced.batch.items.length} 个附件已先提交给它。`;
                return sends
                  .sendNotice(
                    from,
                    msg.context_token,
                    text,
                    state.contextTokens[`${account.botId}:${from}`],
                  )
                  .catch(() => {});
              })
              .catch((e) =>
                log.warn("media-route: displaced flush failed:", describeError(e, import.meta.url)),
              );
          if (first)
            void sends
              .sendNotice(
                from,
                msg.context_token,
                `📎 已把收到的附件交给 #${route.recipientTaskId}（再发一句文字，或发「好了」，就一起提交）。`,
                state.contextTokens[`${account.botId}:${from}`],
              )
              .catch(() => {});
          log.info(
            `media-route: buffered ${parts.attachments.length} attachment(s) for #${route.recipientTaskId} (total ${count})`,
          );
          // 极端情况下同一条消息既有附件又有说明文字：文字入快车道，出队时与这批附件合并提交。
          // 附件已归待投递队列，`queued` 里的副本必须清掉，否则队列先到期补交时会重复提交。
          if (text.trim()) {
            queued.attachments = [];
            queued.toRecipientTaskId = route.recipientTaskId;
            fastQueue.push(queued);
            enq = true;
          }
          continue;
        }
        if (route.kind === "recipient") {
          queued.toRecipientTaskId = route.recipientTaskId;
          fastQueue.push(queued);
          enq = true;
          continue;
        }
        // 带附件的消息不走快车道：控制/任务指令不处理附件，进快车道会静默丢文件。
        if (route.kind === "fast") {
          fastQueue.push(queued);
        } else {
          // 回合进行中：先试着插进正在跑的回合（agent 自报支持才发），没插进去才入队。
          // 附件与插话不混：带附件的消息走后面的媒体/排队路径，别半路拆成纯文字。
          const steered =
            canSteer(queued, !!trySteer) && trySteer
              ? await trySteer(from, queued.text).catch(() => false)
              : false;
          if (steered) {
            log.info(`message steered into running turn (from=${from})`);
            enq = true;
            continue;
          }
          mainQueue.push(queued);
        }
        enq = true;
      }
      // 新 token 已到 → 补发旧 token 期间挂起的推送。等本批所有消息的计数重置都做完再补发（否则同一批里后一条消息的 reset 会把补发的计数抹掉）；每个发件人一次，用 state 里该用户最新的 token。
      // 顺序：分拣本身不 await，所以本批入队 + 补发登记在同一个同步段内完成，mainLoop/fastLoop 来不及在本批中途插进来。**唯一例外**是上面 brain 分支的 `await trySteer`：它让出控制权期间，本批已进 fastQueue 的指令可能先跑完并回执，补发就会排在那条回执之后。改这里要先把这个例外想清楚。
      const flushTo = new Set<string>();
      for (const msg of news) {
        const from = msg.from_user_id ?? "";
        if (!msg.context_token || flushTo.has(from) || !isAuthorizedSender(from, owner, isAllowed))
          continue;
        flushTo.add(from);
        const fresh = state.contextTokens[`${account.botId}:${from}`];
        if (fresh) sends.flushHeldPushes(from, fresh);
      }
      const saveErr = finishPollBatch(
        enq,
        () => saveState(state),
        () => {},
      );
      if (saveErr) log.error("save state failed:", describeError(saveErr, import.meta.url));
    } catch (e) {
      log.error("poller error:", describeError(e, import.meta.url));
    }
  }
}
