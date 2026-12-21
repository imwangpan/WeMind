import type { AccountData, ServerState } from "@wemind/wechat-ilink-core";
import type { HomeMode } from "../agents/config/home-mode.js";
import type { InboundAttachment, QuoteContext } from "./daemon-routing.js";
import type { MediaRoute } from "./media-route.js";
import type { InboundMediaPruner } from "./messaging/media-store.js";
import type { SensitiveAllowStore } from "./messaging/sensitive-allow.js";
import type { SendPipeline } from "./messaging/send-pipeline.js";
import type { TypingTicketStore } from "./messaging/typing-ticket.js";
import type { DeliveryPort } from "./turn/contracts.js";
import type { ProgressPort } from "./turn/progress.js";

/** 等待大脑处理的一条消息；poller 入队，worker 出队。 */
export type QueuedMsg = {
  from: string;
  text: string;
  attachments: InboundAttachment[];
  quote?: QuoteContext;
  unsupportedTypes: number[];
  messageId: string;
  createTimeMs?: number;
  contextToken?: string;
  /** 收件人模式下，这条纯文本消息要交给的任务编号（与待投递队列一起提交）。 */
  toRecipientTaskId?: number;
};

/** 当前进行中的大脑回合（worker 串行，只有一个）：记录发往用户与所用 token（token 可被「继续」更新）。 */
export type ActiveTurn = { from: string; token: string | undefined; runId: string };

/** 回合运行期状态：共享的可变状态由 boot 创建一次，回合显式接收。 */
export type TurnState = {
  active: ActiveTurn | null;
  /** 上一次告警过的 wechat-settings 问题（同一问题不重复刷日志）。 */
  warnedSettingsProblem: string;
};

export function createTurnState(): TurnState {
  return { active: null, warnedSettingsProblem: "" };
}

/** 启动时从环境变量读一次、运行期只读的配置。 */
export type RuntimeConfig = {
  consecLimit: number;
  toolProgressItems: boolean;
  sendGapMs: number;
  mediaRecipientTtlMs: number;
  mediaFlushDebounceMs: number;
  mediaFlushDebounceMaxMs: number;
  taskScanMs: number;
  /** 启动时快照的空闲轮询心跳间隔（毫秒）；0 = 关闭。 */
  pollIdleBeatMs: number;
  /** 启动时快照的 WECHAT_BRAIN_HEARTBEAT_MS 覆盖值；无/非法为 undefined。 */
  heartbeatOverrideMs: number | undefined;
  heartbeatDefaultMs: number;
};

/** boot 组装一次、运行期共享的引用与状态。 */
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
  /** 回合外通知走统一出站口（boot 注入；测试/旧调用可不传）。 */
  delivery?: DeliveryPort;
  /** 用户级进度预算/暂停/熔断（boot 注入；测试/旧调用可不传，弱化为每回合临时服务）。 */
  progress?: ProgressPort;
};
