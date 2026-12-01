import type { AccountData, ServerState } from "@wemind/wechat-ilink-core";
import type { HomeMode } from "../agents/config/home-mode.js";
import type { SendPipeline } from "./messaging/send-pipeline.js";
import type { MediaRoute } from "./media-route.js";
import type { InboundAttachment, QuoteContext } from "./daemon-routing.js";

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

/** 当前回合的共享状态：worker 串行，只有一个；token 可被「继续」更新。 */
export type TurnState = {
  active: { from: string; token: string | undefined; runId: string } | null;
  /** 微信设置的坏文件告警去重：每轮都会读一次设置，坏一次不能每轮刷一行日志。 */
  warnedSettingsProblem: string;
};

/**
 * 启动时读一次的环境配置。运行期改环境变量不属于受支持的用法；只有
 * `WECHAT_BRAIN_HEARTBEAT_MS` 仍按回合读，属于明确例外。
 */
export type RuntimeConfig = {
  consecLimit: number;
  toolProgressItems: boolean;
  sendGapMs: number;
  mediaRecipientTtlMs: number;
  mediaFlushDebounceMs: number;
  taskScanMs: number;
};

/** 运行期共享的引用与状态；由 boot.ts 组装，传给各个循环。 */
export type DaemonContext = {
  account: AccountData;
  owner: string;
  sends: SendPipeline;
  state: ServerState;
  config: RuntimeConfig;
  /** homeMode 在启动时定一次：运行期改 runtime.json 不该让同一批消息一半按 direct、一半按 managed 处理。 */
  homeModeAtBoot: HomeMode;
  mediaRoute: MediaRoute;
  turn: TurnState;
};
