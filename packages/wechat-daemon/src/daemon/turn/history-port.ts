import { getHistoryWriter } from "../../history/recorder.js";
import { labelForSession } from "../../history/session-label.js";
import { redactSecrets, segmentText } from "../../history/segment.js";
import type { HistoryStore, TurnStatus } from "../../history/store.js";
import type {
  HistoryPort,
  MessageRefInput,
  TurnEvent,
  TurnFinalizePatch,
  TurnHandleRecord,
  TurnRecordInput,
} from "./contracts.js";

const MAX_TEXT = 64_000;

function clip(s: string): string {
  return s.length <= MAX_TEXT ? s : `${s.slice(0, MAX_TEXT)}\n…（已截断）`;
}

function redact(s: string | undefined): string | undefined {
  if (s === undefined) return undefined;
  return redactSecrets(clip(s));
}

function eventToRow(ev: TurnEvent, seq: number) {
  if (ev.type === "tool") {
    const bits = [ev.phase, ev.status, ev.kind, ev.purpose].filter(Boolean).join(" ");
    return {
      seq,
      at: ev.at,
      type: "tool",
      toolId: ev.toolId,
      text: ev.title ? redact(ev.title) : undefined,
      detail: ev.detail ? redact(bits ? `${bits} · ${ev.detail}` : ev.detail) : bits || undefined,
    };
  }
  return {
    seq,
    at: ev.at,
    type: ev.type,
    text: ev.text ? redact(ev.text) : undefined,
  };
}

/**
 * HistoryPort 的 store 适配：回合开始建行、过程事件按序写、收尾补齐；记录失败吞掉，不阻断对话。
 * 记录库关闭/不可用时同样返回空句柄，调用方无需分支。
 */
export function createHistoryPort(store?: HistoryStore): HistoryPort {
  return {
    beginTurn(input: TurnRecordInput): TurnHandleRecord {
      const now = input.startedAt ?? Date.now();
      let turnId: number | undefined;
      let seq = -1;
      let finalized = false;
      let sessionIdAtBegin = "";
      try {
        if (store) {
          const sessionId = store.ensureUnboundSession(input.userId, now);
          sessionIdAtBegin = sessionId;
          turnId = store.insertTurn({
            sessionId,
            userId: input.userId,
            kind: input.kind,
            origin: input.origin,
            agent: input.agent,
            model: input.model,
            sessionRef: input.sessionRef,
            taskId: input.taskId,
            status: "running",
            inputText: redactSecrets(clip(input.inputText)),
            injected: redact(input.injected),
            attachments: input.attachments,
            quote: input.quote,
            messageId: input.messageId,
            startedAt: now,
            promptChars: input.promptText?.length,
            inboundMsgs: input.inboundMsgs,
          });
          for (const ref of input.inboundRefs ?? []) {
            store.addMessageRef(turnId, {
              messageId: ref.messageId,
              direction: ref.direction,
              userId: ref.userId,
              body: redact(ref.body),
              quote: ref.quote,
              media: ref.media,
              createdAt: ref.createdAt,
            });
          }
        }
      } catch {
        turnId = undefined;
      }

      return {
        turnId,
        event(ev) {
          if (turnId === undefined || finalized) return;
          try {
            seq += 1;
            store?.insertEvents(turnId, [eventToRow(ev, seq)]);
          } catch {
            /* history is best-effort */
          }
        },
        recordMessageRef(ref: MessageRefInput) {
          if (turnId === undefined || !store) return;
          try {
            const existed = store.hasMessageRef(ref.messageId, ref.direction);
            store.addMessageRef(turnId, {
              messageId: ref.messageId,
              direction: ref.direction,
              userId: ref.userId,
              body: redact(ref.body),
              quote: ref.quote,
              media: ref.media,
              createdAt: ref.createdAt,
            });
            if (ref.direction === "in" && !existed) store.bumpInboundMsgs(turnId);
          } catch {
            /* history is best-effort */
          }
        },
        finalize(patch: TurnFinalizePatch) {
          if (turnId === undefined || !store || finalized) return;
          finalized = true;
          try {
            const endedAt = patch.endedAt ?? Date.now();
            const sentText = redact(patch.sentText);
            let sessionId = sessionIdAtBegin;
            if (patch.sessionId) {
              sessionId = patch.sessionId;
              const meta = labelForSession(sessionId, input.userId);
              store.upsertSession({
                sessionId,
                label: meta.label,
                userId: input.userId,
                agent: patch.agent ?? input.agent,
                title: meta.title ?? redact(input.inputText)?.replace(/\s+/g, " ").slice(0, 60),
                createdAt: endedAt,
                lastUsedAt: endedAt,
              });
            }
            store.finalizeTurn(turnId, {
              status: patch.status as TurnStatus,
              sessionId,
              sessionRef: patch.sessionRef,
              injected: redact(patch.injected),
              agent: patch.agent,
              model: patch.model,
              error: patch.error,
              sentText,
              outMedia: patch.outMedia,
              usageUsed: patch.usage?.used,
              usageSize: patch.usage?.size,
              attempts: patch.attempts,
              endedAt,
              durationMs: Math.max(0, endedAt - now),
              answerChars: sentText?.length,
            });
            store.insertSearchRow(
              turnId,
              sessionId,
              segmentText(
                `${redact(input.inputText) ?? ""}\n${redact(patch.injected) ?? ""}\n${sentText ?? ""}`,
              ),
            );
          } catch {
            /* history is best-effort */
          }
        },
      };
    },
  };
}

/** 默认从 DATA_DIR 打开写入器；保留给组合根/测试替换。 */
export function createDefaultHistoryPort(): HistoryPort {
  const writer = getHistoryWriter();
  return createHistoryPort(writer.storeOrUndefined());
}
