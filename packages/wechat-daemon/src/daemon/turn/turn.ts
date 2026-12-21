import { getHistoryWriter } from "../../history/recorder.js";
import { randomUUID } from "node:crypto";

import { createLogger } from "@wemind/wechat-ilink-core";

import { createHistoryPort } from "./history-port.js";
import { brainSessionCwd } from "../../acp/brain-acp.js";
import { DeliveryService } from "./delivery.js";
import { BrainTurnAdapter, createBrainTurnPolicy } from "./brain-adapter.js";
import { normalizeInbound } from "./inbound.js";
import { ProgressService } from "./progress.js";
import { runTurn } from "./kernel.js";
import { defaultActiveTurns } from "./active-registry.js";
import type { TurnSpec } from "./contracts.js";
import type { DaemonContext, QueuedMsg } from "../daemon-context.js";
import type { TaskDelegation } from "../task-delegation.js";

const log = createLogger("wechat-daemon");

export type { TurnState } from "../daemon-context.js";

export type HandleMessageOptions = {
  /** 交接摘要：只作为拼给大脑的上下文，不写进入站用户原话。 */
  handoff?: { fromAgent: string; text: string };
  /** 兼容兼容测试/调用方指定 runId，否则生成新的。 */
  runId?: string;
};

/**
 * 处理一条发给大脑的消息：翻译层只负责把微信入站包转成归一消息，
 * 回合生命周期（记录/进度/重试/出站）全部走通用内核。
 */
export async function handleMessage(
  ctx: DaemonContext,
  item: QueuedMsg,
  delegation?: TaskDelegation,
  opts?: HandleMessageOptions,
): Promise<boolean> {
  const { account, sends, state, config, turn: turnState } = ctx;
  const to = item.from;
  const ctxToken = item.contextToken;
  const runId = opts?.runId ?? randomUUID();
  const now = Date.now();
  const latestToken = () => state.contextTokens[`${account.botId}:${to}`];
  const quote = item.quote ? { messageId: item.quote.svrId, body: item.quote.body } : undefined;
  const rawItem = {
    from: to,
    text: item.text ?? "",
    attachments: item.attachments,
    quote,
    unsupportedTypes: item.unsupportedTypes,
    messageId: item.messageId,
    createTimeMs: item.createTimeMs,
    contextToken: ctxToken,
  };
  // 兼容旧上下文：控制面/「继续」仍通过 ctx.turn.active 感知当前回合。
  const turn = { from: to, token: ctxToken, runId };
  turnState.active = turn;

  let store: import("../../history/store.js").HistoryStore | undefined;
  let writer: import("../../history/writer.js").HistoryWriter | undefined;
  try {
    // 兼容测试对 recorder 的部分 mock：拿不到单例写入器时退化为无历史（旁路能力）。
    writer = getHistoryWriter?.();
    store = writer?.storeOrUndefined();
  } catch {
    writer = undefined;
    store = undefined;
  }
  const delivery = new DeliveryService({
    pipeline: sends,
    refs: store,
    sensitiveAllow: ctx.sensitiveAllow,
    consecLimit: config.consecLimit,
  });
  const adapter = new BrainTurnAdapter({ ctx, delegation, fallbackToken: latestToken() });
  const inbound = normalizeInbound(
    {
      text: rawItem.text,
      quote,
      attachments: rawItem.attachments,
      messageId: rawItem.messageId,
      source: "wechat",
      receivedAt: item.createTimeMs ?? now,
    },
    to,
  );
  const spec: TurnSpec = {
    kind: "brain",
    userId: to,
    to,
    agent: "brain",
    inbound: [inbound],
    ctxToken,
    runId,
    fallbackToken: latestToken(),
    handoff: opts?.handoff,
    startedAt: now,
    cwd: brainSessionCwd(to),
  };
  // 历史端口默认走单例 writer；测试可通过 resetHistoryForTest 替换。
  const progress =
    ctx.progress ??
    new ProgressService({
      budgetOf: (userId) => sends.budgetOf(userId),
      consecLimit: config.consecLimit,
    });
  const history = createHistoryPort(store, writer);
  let outcome;
  try {
    outcome = await runTurn(spec, {
      adapter,
      policy: createBrainTurnPolicy(ctx),
      delivery,
      progress,
      history,
      activeTurns: defaultActiveTurns,
      rethrow: true,
    });
  } finally {
    if (turnState.active === turn) turnState.active = null;
  }
  const ok = outcome.status === "ok";
  const failedDelivery = outcome.receipts.some((r) => !r.ok && r.kind === "text");
  sends.flushDeferredTaskPushes(to, latestToken(), failedDelivery);
  if (delegation) {
    if (!ok || failedDelivery) delegation.cancelAllPending(to);
    else delegation.armAfterReply(to);
  }
  if (!ok) {
    log.info(`brain turn not ok to=${to} status=${outcome.status}`);
  }
  return ok;
}
