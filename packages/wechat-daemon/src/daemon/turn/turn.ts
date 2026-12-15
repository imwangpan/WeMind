import { randomUUID } from "node:crypto";
import {
  createLogger,
  MessageItemType,
  MessageState,
  DATA_DIR,
  type AccountData,
} from "@wemind/wechat-ilink-core";
import { askBrainTurn, BRAIN_ALARM_MS, supportsImages, heartbeatMs } from "../../acp/acp-brain.js";
import { beginTurn, type TurnRecorder } from "../../history/recorder.js";
import { getAgent } from "../../agents/agent-slot.js";
import { readWechatSettings, replyStyleHint } from "../../agents/config/wechat-settings.js";
import { planImageTurn } from "../messaging/image-reply.js";
import { setTyping } from "./turn-reply.js";
import { sendReplyMedia } from "./reply-media.js";
import { prepareInboundMedia } from "../messaging/inbound-media.js";
import { planProgressEmission, shouldSendToolEnd } from "./turn-policy.js";
import { taskDigest } from "../../tasks/task-manager.js";
import type { TaskDelegation } from "../task-delegation.js";
import type { SendPipeline } from "../messaging/send-pipeline.js";
import {
  brainErrorMessage,
  brainFailurePlan,
  PROGRESS_ACK_DELAY_MS,
  PROGRESS_SECOND_NOTICE_MS,
  secondNoticeText,
  shouldShowAck,
  shouldShowSecondNotice,
  toolIcon,
  toolSummary,
  type InboundAttachment,
  type QuoteContext,
} from "../daemon-routing.js";

const log = createLogger("wechat-daemon");
let warnedWechatSettingsProblem = "";

/** 附件只记元数据（种类/文件名/大小），不存二进制：记录库要比媒体目录小两个数量级。 */
function attachmentMeta(list: InboundAttachment[], messageId: string): unknown[] | undefined {
  if (!list.length) return undefined;
  return list.map((a) => {
    if (a.kind === "file") {
      return {
        kind: "file",
        messageId,
        name: a.item.file_name,
        bytes: Number(a.item.len) || undefined,
      };
    }
    if (a.kind === "voice") return { kind: "voice", messageId, playtimeMs: a.item.playtime };
    if (a.kind === "video") return { kind: "video", messageId, bytes: a.item.video_size };
    return { kind: "image", messageId };
  });
}

export type TurnState = {
  activeTurn: { from: string; token: string | undefined; runId: string } | null;
};

/**
 * 处理一条发给大脑的消息。返回**是否真的答成了**（`brainErrorMessage` 兜底算没答成）——
 * 交接摘要的清除就靠这个返回值：只有答成了才把摘要删掉（失败留着，下次还能用）。
 */
export async function handleMessage(
  state: TurnState,
  account: AccountData,
  sends: SendPipeline,
  ctx: string | undefined,
  to: string,
  text: string,
  attachments: InboundAttachment[],
  messageId: string,
  createTimeMs?: number,
  latestToken?: () => string | undefined,
  limits: {
    consecLimit: number;
    toolProgressItems: boolean;
    heartbeatDefaultMs: number;
    /** 某个用户此刻正在跑的任务数：每个都要留一条额度给它迟早会来的结果（默认 0）。 */
    reservingTasks?: (to: string) => number;
  } = {
    consecLimit: 10,
    toolProgressItems: false,
    heartbeatDefaultMs: 15_000,
  },
  delegation?: TaskDelegation,
  /** 被引用消息的上下文（可选）：只记服务端下发的摘要，不存整条引用消息。 */
  quote?: QuoteContext,
): Promise<boolean> {
  // 工具进度发送熔断：同一回合连续 3 次进度发送失败就不再发后续进度（答案照发不误）。
  // 服务端持续报错时每步都重试只会白白占用连发额度、刷日志，还会把留给最终答案的条数吃掉。
  // 计数器重置条件：任何进度 item 发送成功（包括工具进度、心跳、附件提示等）后清零。
  const MAX_CONSECUTIVE_PROGRESS_FAILURES = 3;
  let consecutiveProgressFailures = 0;
  let progressDisabled = false;
  const noteProgressFailure = () => {
    consecutiveProgressFailures += 1;
    if (consecutiveProgressFailures >= MAX_CONSECUTIVE_PROGRESS_FAILURES && !progressDisabled) {
      progressDisabled = true;
      log.warn(
        `progress disabled for this turn after ${consecutiveProgressFailures} consecutive failures`,
      );
    }
  };
  const noteProgressSuccess = () => {
    consecutiveProgressFailures = 0;
  };
  const msgAge = () => (createTimeMs ? `${Math.round((Date.now() - createTimeMs) / 1000)}s` : "?"); // 这条消息已存在多久（诊断用）
  // state.activeTurn 只存当前回合的 from/token；连续发送计数用按用户、跨回合的 budgetOf(to)（不在回合开始清零）。
  const turn = { from: to, token: ctx, runId: randomUUID() };
  const turnStartedAt = Date.now();
  state.activeTurn = turn;
  const cx = () => state.activeTurn?.token ?? ctx;
  // 定时器句柄和取消函数先声明在外面：回合任意一步抛错时，finally 都要能统一清掉。
  let ackTimer: NodeJS.Timeout | undefined;
  let secondTimer: NodeJS.Timeout | undefined;
  let keepAlive: NodeJS.Timeout | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  const cancelAck = () => {
    if (ackTimer) {
      clearTimeout(ackTimer);
      ackTimer = undefined;
    }
  };
  const cancelSecond = () => {
    if (secondTimer) {
      clearTimeout(secondTimer);
      secondTimer = undefined;
    }
  };
  // 聊天记录：回合一进门就落一条 running 行（先写后跑），崩了也能查到「你发了什么、我们没答完」。
  // 放在下载附件/调用大脑之前：那两步最耗时，也是用户最想看到「还在处理」的地方。
  const rec: TurnRecorder = beginTurn({
    userId: to,
    kind: "brain",
    agent: getAgent("brain").name,
    inputText: text,
    attachments: attachmentMeta(attachments, messageId),
    quote,
    messageId,
    startedAt: turnStartedAt,
  });
  try {
    await setTyping(account, to, cx(), 1);
    // 处理期间每 5s 续发"正在输入"（sendtyping 不计入连续消息上限），避免长任务时指示消失、用户以为卡了。
    // 客户端自动过期约 5–8s；发消息本身会顶掉 typing，送达后由 sendWithTyping 立刻补一次，这条瞬时闪烁靠补发缓解。
    keepAlive = setInterval(() => {
      void setTyping(account, to, cx(), 1).catch(() => {});
    }, 5000);

    const t0 = Date.now();
    let lastProgressAt = t0; // 心跳基线：任意帧（含思考/工具活动）都会刷新
    let lastNonAckProgressAt = t0; // 上一条除 5s 确认以外的可见进度
    let visibleProgressSent = false;
    let finalStarted = false;
    let answerStarted = false;
    let secondNoticeSent = false;
    // 三档进度：<5s 只发最终答案；5–15s 第 5s 发确认；≥15s 第 15s 再发第二条。
    // 固定提示让位于已有进度（工具/心跳/图片/重试），避免叠加；「正在输入」由 keepAlive 每 5s 续发。
    // 心跳间隔**每回合**取一次：热切换大脑后新 agent 的心跳覆盖要立刻生效（改造前是 import 期定死的常量，
    // 切到 DSH（heartbeatMs=60s）却还按旧大脑的 15s 发心跳，白占微信连发额度）。
    const heartbeatMsValue =
      Number(process.env.WECHAT_BRAIN_HEARTBEAT_MS) || heartbeatMs() || limits.heartbeatDefaultMs;
    // iLink 限制 bot 在用户回复前连续发送的消息数（实测约 10，超出被 ret=-2 拒）。计数按用户跨回合维护(budgetOf)。
    // 当已发到「上限-2」(默认第8条)后，下一条进度改为「即将达上限」提示并进入等待，把最后一条额度留给最终答案；用户回复「继续」(或发任何消息)会重置计数恢复发送（见 poller）。
    /**
     * 发任意进度：统一处理待发确认、额度、接近上限的暂停提示与 typing 续命。
     * `countBudget: false` + `visible: false` 用于结构化工具 item：它们不占「用户可见消息」的连发额度（真机客户端不渲染时尤其不能白占），也不该顶替 5s 确认/15s 第二条；item 发送失败回退成文本时，由 `accountForFallback` 在文本确实发出后按可见进度补记账。
     */
    const emitProgress = (
      send: () => Promise<unknown>,
      opts?: { ackOnly?: boolean; countBudget?: boolean; visible?: boolean },
    ): boolean => {
      if (progressDisabled) return false; // 工具进度连续失败熔断后不再发任何进度
      const visible = opts?.visible !== false;
      if (visible) cancelAck(); // 可见进度顶替待发的即时确认；不可见 item 不能取消它
      lastProgressAt = Date.now(); // 任意帧（含不渲染的 item）都刷新心跳基线
      const b = sends.budgetOf(to);
      const plan = planProgressEmission(
        b,
        limits.consecLimit,
        opts,
        limits.reservingTasks?.(to) ?? 0,
      );
      if (plan.kind === "skip") return false; // 等待「继续」期间、或 item 额度吃紧：不发任何进度
      if (visible) {
        visibleProgressSent = true;
        if (!opts?.ackOnly) lastNonAckProgressAt = Date.now(); // 5s 确认不能挡住 15s 的第二条
      }
      // 发出一条进度会把客户端刚显示的「正在输入」顶掉 → 消息送达后立刻补发一次 typing，否则接下来的等待窗口看不到指示。
      const sendWithTyping = (run: () => Promise<unknown>) => {
        void run()
          .then(() => {
            noteProgressSuccess();
            return setTyping(account, to, cx(), 1);
          })
          .catch((e) => {
            noteProgressFailure();
            log.warn("progress send failed:", String(e));
          });
      };
      if (plan.kind === "pause") {
        b.count += 1;
        b.awaiting = true;
        sendWithTyping(() =>
          sends.sendOrdered(
            to,
            cx(),
            "⚠️ 接近微信连续消息上限，我先暂停进度提示、继续在后台处理；完成后会把结果直接发给你。想立刻恢复进度可回复「继续」（只对这一轮有效，回合结束后就不算了）。",
            MessageState.GENERATING,
            undefined,
            undefined,
            turn.runId,
          ),
        );
        return false;
      }
      if (plan.countsBudget) b.count += 1;
      sendWithTyping(send);
      return true;
    };
    /** 结构化 item 失败回退成可见文本后补记账：占一条额度，并顶替 5s 确认/15s 第二条。 */
    const accountForFallback = () => {
      cancelAck();
      visibleProgressSent = true;
      lastNonAckProgressAt = Date.now();
      sends.budgetOf(to).count += 1;
    };
    const sendProgress = (msg: string, opts?: { ackOnly?: boolean }) =>
      emitProgress(
        () =>
          sends.sendOrdered(
            to,
            cx(),
            msg,
            MessageState.GENERATING,
            undefined,
            undefined,
            turn.runId,
          ),
        opts,
      );
    // 第 5s 的即时确认：只在之前没有任何可见进度时发（工具/心跳/图片/附件提示都会顶替它）。
    if (attachments.length === 0) {
      const t = cx();
      log.info(`turn start to=${to} msgAge=${msgAge()} usingCtx=…${t ? t.slice(-12) : "NONE"}`);
      ackTimer = setTimeout(() => {
        ackTimer = undefined;
        if (finalStarted || !shouldShowAck(visibleProgressSent)) return;
        sendProgress("🤖 收到，正在处理…", { ackOnly: true });
      }, PROGRESS_ACK_DELAY_MS);
      ackTimer.unref?.();
    }
    // 第 15s 的第二条：正文已开始→「整理回复」，否则→「还在处理中」；距上一条非确认进度不足 5s 就跳过（工具/心跳刚提示过）。
    secondTimer = setTimeout(() => {
      secondTimer = undefined;
      const now = Date.now();
      if (secondNoticeSent || finalStarted) return;
      if (!shouldShowSecondNotice(now - t0, finalStarted, now - lastNonAckProgressAt)) {
        return;
      }
      secondNoticeSent = true;
      sendProgress(secondNoticeText(answerStarted));
    }, PROGRESS_SECOND_NOTICE_MS);
    secondTimer.unref?.();
    // 心跳：仅当 brain 真正静默(无任何帧)超过心跳间隔才提示——首条用友好措辞，后续才带计时
    let hbCount = 0;
    heartbeat = setInterval(() => {
      if (Date.now() - lastProgressAt >= heartbeatMsValue) {
        hbCount += 1;
        sendProgress(
          hbCount === 1
            ? "🤔 还在思考/检索中…"
            : `⏳ 仍在处理中…（已 ${Math.round((Date.now() - t0) / 1000)} 秒）`,
        );
      }
    }, heartbeatMsValue);

    // 下载入站媒体：图片走 ACP image block；文件/视频/无转写语音落盘，把绝对路径交给大脑。brain 与 worker 共用同一实现。
    let prepared: Awaited<ReturnType<typeof prepareInboundMedia>>;
    try {
      prepared = await prepareInboundMedia(attachments, {
        messageId,
        onHint: (t) => sendProgress(t),
      });
    } catch (e) {
      // 下载/落盘抛错时，上面的 typing/心跳/5s/15s 定时器不能继续跑。
      if (keepAlive) clearInterval(keepAlive);
      if (heartbeat) clearInterval(heartbeat);
      cancelAck();
      cancelSecond();
      state.activeTurn = null;
      throw e;
    }
    const images = prepared.images;
    const incomingNotes = prepared.notes;
    const incomingFailures = prepared.failures;

    const rejectWith = async (msg: string, logMsg: string): Promise<boolean> => {
      if (keepAlive) clearInterval(keepAlive);
      if (heartbeat) clearInterval(heartbeat);
      finalStarted = true;
      // 被挡下的回合也要收尾：不然后面列记录时它永远晃在「进行中」。
      rec.finalize({ status: "failed", error: logMsg, sentText: msg, endedAt: Date.now() });
      cancelAck();
      cancelSecond();
      await setTyping(account, to, cx(), 2);
      sends.budgetOf(to).count += 1;
      let sendFailed = false;
      try {
        await sends.sendOrdered(
          to,
          cx(),
          msg,
          MessageState.FINISH,
          undefined,
          (e) => {
            sendFailed = true;
            sends.holdUndelivered(to, msg, e, true);
          },
          turn.runId,
        );
        log.info(logMsg);
      } finally {
        sends.flushDeferredTaskPushes(to, latestToken ? latestToken() : cx(), sendFailed);
        state.activeTurn = null;
      }
      return false; // 没有答成：交接摘要不能被清除
    };

    // 收图后怎么走：全部下载失败/大脑不支持时，有文字（或其它附件）就只按文字答，没内容就直接拒绝。
    const hasTextOrOther = !!text.trim() || incomingNotes.length > 0;
    const plan = planImageTurn(
      prepared.imageCount,
      images.length,
      supportsImages(),
      hasTextOrOther,
    );
    if (plan.kind === "reject")
      return rejectWith(plan.text, "image unusable and no text; rejected gracefully");
    const imageNote = plan.kind === "text-only" ? plan.note : "";
    if (imageNote)
      log.warn(`image ignored (${images.length}/${prepared.imageCount} usable): ${imageNote}`);
    if (!hasTextOrOther && images.length === 0) {
      const reason = incomingFailures.length
        ? `📎 附件没能下载下来（${incomingFailures.join("、")}），请重新发一次。`
        : "这条消息里没有可处理的内容，请换一种形式再发一次。";
      return rejectWith(reason, "attachments unusable and no text; rejected gracefully");
    }

    // 一次尝试：带进度（步骤编号每次尝试重置）。进度消息节流：避免一回合刷十几条触发 iLink 发送限流（疑似 ret=-2 主因）
    const attempt = (
      promptText: string,
      imgs: typeof images,
    ): Promise<Awaited<ReturnType<typeof askBrainTurn>>> => {
      answerStarted = false; // 每次重试重新判断本轮正文是否开始，避免上一轮失败尝试的残留
      let step = 0;
      let lastToolStartAt = 0;
      const toolSteps = new Map<string, { step: number; startedAt: number }>();
      const toolName = (ev: { title?: string; kind?: string }) =>
        ev.title?.trim() || ev.kind?.trim() || "tool";
      const toolStatus = (status?: string) =>
        status === "completed" || status === "failed" || status === "blocked" ? status : "unknown";
      // 这一轮跑了多久：满阈值在对话里提醒一句，**不杀进程**（2026-12-08 与任务侧同一口径）。
      // 跟任务侧的区别只在措辞：对话里没有「任务列表」可挂，只能靠这条消息自己说清「还在跑、没卡住」。
      const alarmFrom = Date.now();
      let alarmLevel = 0;
      const alarmTimer = setInterval(() => {
        const ran = Date.now() - alarmFrom;
        const alarmMs = Number(process.env.WECHAT_BRAIN_CAP_MS) || BRAIN_ALARM_MS; // 现读，便于热调与单测
        const level = ran >= alarmMs * 2 ? 2 : ran >= alarmMs ? 1 : 0;
        if (level <= alarmLevel) return;
        alarmLevel = level;
        const mins = Math.round((alarmMs * level) / 60_000);
        const span =
          mins >= 60 ? `${(mins / 60).toFixed(mins % 60 === 0 ? 0 : 1)} 小时` : `${mins} 分钟`;
        sendProgress(`⏳ 这一轮已经跑了 ${span}，结果还没出来，还在跑（不是卡住）。`);
      }, 5000);
      return askBrainTurn(
        to,
        promptText,
        (ev) => {
          // 先记一笔再走原有的发送/节流逻辑：进度可能被节流或丢弃，记录不该跟着丢。
          if (ev.type === "tool") {
            rec.event({
              type: "tool",
              at: Date.now(),
              phase: ev.phase,
              toolId: ev.toolCallId,
              status: ev.status,
              kind: ev.kind,
              purpose: ev.purpose,
              title: ev.title,
              detail: ev.detail,
            });
          } else if (ev.type === "answer" || ev.type === "thinking") {
            rec.event({ type: ev.type, at: Date.now(), text: ev.text });
          } else if (ev.type === "activity") {
            // 大脑在跑但没吐工具/正文（检索、思考停顿）：留一个时间点，事后能看出「这几秒在干什么」。
            rec.event({ type: "activity", at: Date.now() });
          }
          if (ev.type === "tool") {
            lastProgressAt = Date.now(); // 工具活动刷新心跳基线
            const isEnd = ev.phase === "end";
            const key = ev.toolCallId ?? ev.title ?? "tool";
            if (isEnd) {
              // 只给「已发过 start」的工具发结果：start 被节流时不能空降一个编号不对的 ✅。
              const entry = toolSteps.get(key);
              if (entry === undefined) return;
              toolSteps.delete(key);
              // 短工具只留开始那一条；只有 ≥10s 的工具才值得再发完成提示，避免刷屏与占用连发额度。
              if (!shouldSendToolEnd(entry.startedAt, Date.now())) return;
              const desc = toolSummary(ev.kind, ev.title, ev.purpose, ev.detail);
              const text = `✅ 步骤 ${entry.step} 完成：${desc}`;
              if (limits.toolProgressItems) {
                emitProgress(
                  () =>
                    sends.sendItemOrdered(
                      to,
                      cx(),
                      {
                        type: MessageItemType.TOOL_CALL_RESULT,
                        create_time_ms: Date.now(),
                        is_completed: true,
                        tool_call_result_item: {
                          tool_name: toolName(ev),
                          tool_call_id: ev.toolCallId,
                          status: toolStatus(ev.status),
                        },
                      },
                      text,
                      accountForFallback,
                      turn.runId,
                    ),
                  { countBudget: false, visible: false },
                );
              } else {
                sendProgress(text);
              }
              return;
            }
            // start 每 15s 最多一条防刷屏；end 不参与这个间隔（它与自己的 start 成对）。
            if (Date.now() - lastToolStartAt < 15000) return;
            const toolStartedAt = Date.now();
            const nextStep = step + 1;
            const desc = toolSummary(ev.kind, ev.title, ev.purpose, ev.detail);
            const text = `${toolIcon(ev.kind)} 步骤 ${nextStep} 开始：${desc}`;
            const emitted = limits.toolProgressItems
              ? emitProgress(
                  () =>
                    sends.sendItemOrdered(
                      to,
                      cx(),
                      {
                        type: MessageItemType.TOOL_CALL_START,
                        create_time_ms: Date.now(),
                        is_completed: false,
                        tool_call_start_item: {
                          tool_name: toolName(ev),
                          tool_call_id: ev.toolCallId,
                        },
                      },
                      text,
                      accountForFallback,
                      turn.runId,
                    ),
                  { countBudget: false, visible: false },
                )
              : sendProgress(text);
            // 额度用尽/等待「继续」时 emitProgress 没真正发出：不占步骤号，也不记 start，
            // 否则用户恢复后 end 会补一个从未出现过的编号。
            if (!emitted) return;
            lastToolStartAt = Date.now();
            step = nextStep; // 只在真正发出时递增，保证步骤号连续（不因节流跳号）
            toolSteps.set(key, { step: nextStep, startedAt: toolStartedAt });
          } else if (ev.type === "thinking") {
            lastProgressAt = Date.now();
          } else if (ev.type === "answer") {
            answerStarted = true; // 只用于第 15s 第二条选词；不再额外补发「整理回复」
          } else {
            // activity：brain 产出任意帧 → 静默刷新心跳基线，避免流式输出期间误报"仍在处理"
            lastProgressAt = Date.now();
          }
        },
        imgs,
      ).finally(() => clearInterval(alarmTimer));
    };

    // 带分类的重试：provider 侧永久错误只试 1 次；backend(模型后端瞬时错误 -32603 等)最多 3 次；timeout/other 最多 2 次
    const runWithRetry = async (
      promptText: string,
      imgs: typeof images,
    ): Promise<Awaited<ReturnType<typeof askBrainTurn>>> => {
      let n = 0;
      while (true) {
        n++;
        try {
          return await attempt(promptText, imgs);
        } catch (e) {
          const plan = brainFailurePlan(e);
          log.warn(`brain error (try ${n}, ${plan.category}): ${String(e)}`);
          rec.event({ type: "error", at: Date.now(), text: `${plan.category}: ${String(e)}` });
          if (n < plan.attemptLimit) {
            sendProgress(
              plan.category === "backend"
                ? "⚠️ 模型后端临时出错，正在重试…"
                : "⏳ 响应中断了，正在自动重试…",
            );
            continue;
          }
          throw e;
        }
      }
    };

    const imagesForBrain = plan.kind === "text-only" ? [] : images; // 大脑不支持看图时别再塞图片（会 -32602）
    // 微信侧回复风格：每轮现读一次 `<账号>/wechat-settings.json`，改完下一条消息即生效（不需要 reload / 新会话）。
    const wxSettings = readWechatSettings(DATA_DIR);
    if (wxSettings.problem) {
      if (wxSettings.problem !== warnedWechatSettingsProblem) {
        warnedWechatSettingsProblem = wxSettings.problem;
        log.warn(`wechat-settings: ${wxSettings.problem}`);
      }
    } else {
      // 坏→好时清掉去重串：之后再坏成同一种问题要重新告警，不能被上一次的去重吞掉。
      warnedWechatSettingsProblem = "";
    }
    const promptText = [
      text.trim(),
      incomingNotes.join("\n"),
      replyStyleHint(wxSettings.settings.replyStyle),
      taskDigest(to),
    ]
      .filter(Boolean)
      .join("\n\n");
    let answer: string;
    let ok = true;
    let failedWith: string | undefined;
    let answeredBy = getAgent("brain").name;
    let endedSessionId: string | undefined;
    let turnUsage: { used: number; size: number } | undefined;
    try {
      const r = await runWithRetry(promptText, imagesForBrain);
      answer = r.text;
      answeredBy = r.agent;
      endedSessionId = r.sessionId;
      if (r.usage) turnUsage = { used: r.usage.used, size: r.usage.size };
    } catch (e2) {
      ok = false; // 重试也失败 → 只是把错误提示当回复发出去，不算「答成」（交接摘要据此决定留不留）
      failedWith = e2 instanceof Error ? (e2.stack ?? e2.message) : String(e2);
      answer = brainErrorMessage(e2, getAgent("brain").name);
    } finally {
      if (keepAlive) clearInterval(keepAlive);
      if (heartbeat) clearInterval(heartbeat);
      finalStarted = true;
      cancelAck();
      cancelSecond();
    }
    await setTyping(account, to, cx(), 2);
    // 本回合派过后台任务：daemon 不再单独发通知，brain 的最终回复就是唯一出口。
    // 如果 brain 没把任务编号带上，补一次兜底文案；只带了编号但漏了拒绝提示，也补一句。
    const delegationDispatched = delegation?.dispatchedSince(turnStartedAt) === true;
    if (delegationDispatched && delegation && ok) {
      const id = delegation.pendingTaskId(to);
      const note = delegation.pendingText(to);
      if (note && id !== undefined) {
        if (!answer.includes(`#${id}`)) {
          answer = [answer, note].filter(Boolean).join("\n\n");
        } else if (!answer.includes("拒绝")) {
          answer = [answer, delegation.rejectHint()].filter(Boolean).join("\n\n");
        }
      }
    }
    // 发图 / 发文件：先各自作为独立消息发出，余下正文再发（与 worker 任务推送共用同一套口子）
    const { text: cleanedText, mediaCount } = await sendReplyMedia(
      to,
      answer || "",
      sends,
      cx,
      limits.consecLimit,
    );
    let finalText = cleanedText;
    if (imageNote) finalText = finalText ? `${imageNote}\n${finalText}` : imageNote;
    const inboundNote = incomingFailures.length
      ? `（有 ${incomingFailures.length} 个入站附件没能下载：${incomingFailures.join("、")}）`
      : "";
    if (inboundNote) finalText = [finalText, inboundNote].filter(Boolean).join("\n\n");
    if (!finalText && mediaCount === 0) finalText = "（没有内容）";
    let finalSendFailed = false;
    if (finalText) {
      sends.budgetOf(to).count += 1; // 最终答案占一条额度（等待段预留的最后一条）
      log.info(
        `final send: msgAge=${msgAge()} sent=${sends.budgetOf(to).count} len=${finalText.length}`,
      );
      const ft = latestToken ? latestToken() : undefined;
      const onError = (e: unknown) => {
        finalSendFailed = true;
        sends.holdUndelivered(to, finalText, e, true);
      };
      await sends.sendOrdered(
        to,
        cx(),
        finalText,
        MessageState.FINISH,
        ft,
        onError,
        turn.runId,
        (id, sent) => rec.recordOutbound(id, sent),
      );
    }
    log.info(`replied to ${to} (msgAge=${msgAge()}): ${(answer || "").slice(0, 60)}`);
    // 聊天记录收尾：把真正发出去的文字也存一份（清洗/去尾后的版本），并归位到可 resume 的会话。
    rec.finalize({
      status: ok ? "ok" : failedWith && /用户停止|停止生成/.test(failedWith) ? "stopped" : "failed",
      sessionId: endedSessionId,
      agent: answeredBy,
      error: ok ? undefined : failedWith,
      injected: incomingNotes.join("\n"),
      sentText: finalText,
      outMedia: mediaCount,
      usage: turnUsage,
      endedAt: Date.now(),
    });
    sends.flushDeferredTaskPushes(to, latestToken ? latestToken() : cx(), finalSendFailed);
    if (delegationDispatched && delegation) {
      if (!ok || finalSendFailed) delegation.cancelAllPending(to);
      else delegation.armAfterReply(to);
    }
    return ok; // 回合结束（计数 budgetOf 不清零，留待用户下条消息重置）
  } finally {
    // 任何一步抛错（读设置 / 规划图片 / 发媒体 / 最终发送）都不能留下定时器和 activeTurn，
    // 否则下一条消息会看到「上一回合还在跑」，心跳/确认也会继续发。
    if (keepAlive) clearInterval(keepAlive);
    if (heartbeat) clearInterval(heartbeat);
    cancelAck();
    cancelSecond();
    // 正常路径上面已收尾；这里兜底任何中途抛错（发媒体/读设置/发送）：running 行不会永远挂着。幂等。
    rec.finalize({ status: "failed", error: "回合异常中断，未走到收尾", endedAt: Date.now() });
    state.activeTurn = null;
  }
}
