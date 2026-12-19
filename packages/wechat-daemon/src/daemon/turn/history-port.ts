import { getHistoryWriter, historyOptions } from "../../history/recorder.js";
import { labelForSession } from "../../history/session-label.js";
import { redactSecrets, segmentText } from "../../history/segment.js";
import type {
  EventRow,
  HistoryStore,
  TurnFinalize,
  TurnRow,
  TurnStatus,
} from "../../history/store.js";
import type { HistoryWriter } from "../../history/writer.js";
import type {
  HistoryPort,
  MessageRefInput,
  TurnEvent,
  TurnFinalizePatch,
  TurnHandleRecord,
  TurnRecordInput,
} from "./contracts.js";

const MAX_TEXT = 64_000;
const MAX_EVENT_TEXT = 4000;
const MAX_EVENTS_PER_TURN = 300;
const CLIP_MARK = "\n…（已截断）";

function clip(s: string | undefined): string | undefined {
  if (s === undefined) return undefined;
  return s.length <= MAX_TEXT ? s : `${s.slice(0, MAX_TEXT)}${CLIP_MARK}`;
}

function clipEvent(s: string | undefined): string | undefined {
  if (!s) return undefined;
  return s.length <= MAX_EVENT_TEXT ? s : `${s.slice(0, MAX_EVENT_TEXT)}…`;
}

function redact(s: string | undefined): string | undefined {
  if (s === undefined) return undefined;
  return redactSecrets(clip(s) ?? "");
}

function redactJson(value: unknown): unknown {
  if (value === undefined) return undefined;
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  const sanitized = redactSecrets(clip(raw) ?? "");
  // 关键：store 会对字段再做 JSON.stringify，因此这里返回解析后的结构（或纯文本），避免双重编码。
  try {
    return JSON.parse(sanitized);
  } catch {
    return sanitized;
  }
}

/**
 * HistoryPort 的 store 适配：回合开始建行、过程事件合并/截断/批量写、收尾补齐；记录失败吞掉，不阻断对话。
 * 有 HistoryWriter 时事件走批量缓冲；只有 store 时（单测）直接落库但保留同样的合并与上限语义。
 */
export function createHistoryPort(store?: HistoryStore, writer?: HistoryWriter): HistoryPort {
  const db = store ?? writer?.storeOrUndefined();

  return {
    beginTurn(input: TurnRecordInput): TurnHandleRecord {
      const now = input.startedAt ?? Date.now();
      let turnId: number | undefined;
      let seq = -1;
      let events = 0;
      let finalized = false;
      let sessionIdAtBegin = "";
      let pendingText: { type: "answer" | "thinking"; at: number; text: string } | undefined;

      try {
        if (db) {
          const sessionId = db.ensureUnboundSession(input.userId, now);
          sessionIdAtBegin = sessionId;
          const row: TurnRow = {
            sessionId,
            userId: input.userId,
            kind: input.kind,
            origin: input.origin,
            agent: input.agent,
            model: input.model,
            sessionRef: input.sessionRef,
            taskId: input.taskId,
            status: "running",
            inputText: redact(input.inputText) ?? "",
            injected: redact(input.injected),
            attachments:
              input.attachments === undefined ? undefined : redactJson(input.attachments),
            quote: input.quote === undefined ? undefined : redactJson(input.quote),
            messageId: input.messageId,
            startedAt: now,
            promptChars: input.promptText?.length,
            inboundMsgs: input.inboundMsgs,
          };
          turnId = writer ? writer.beginTurn(row) : db.insertTurn(row);
          for (const ref of input.inboundRefs ?? []) {
            db.addMessageRef(turnId ?? null, {
              messageId: ref.messageId,
              direction: ref.direction,
              userId: ref.userId,
              body: redact(ref.body),
              quote: ref.quote === undefined ? undefined : redactJson(ref.quote),
              media: ref.media,
              createdAt: ref.createdAt,
            });
          }
        }
      } catch {
        turnId = undefined;
      }

      const pushEvents = (rows: EventRow[]): void => {
        if (turnId === undefined) return;
        if (writer) writer.pushEvents(turnId, rows);
        else db?.insertEvents(turnId, rows);
      };

      const flushText = (): void => {
        const p = pendingText;
        if (!p || turnId === undefined) return;
        pendingText = undefined;
        if (events >= MAX_EVENTS_PER_TURN) return;
        events += 1;
        seq += 1;
        pushEvents([
          {
            seq,
            at: p.at,
            type: p.type,
            text: redactSecrets(clipEvent(p.text) ?? ""),
          },
        ]);
      };

      const writeEvent = (ev: TurnEvent): void => {
        if (ev.type === "answer" || ev.type === "thinking") {
          const text = ev.text ?? "";
          if (!text) return;
          if (pendingText && pendingText.type === ev.type) {
            const merged = pendingText.text + text;
            if (merged.length <= MAX_EVENT_TEXT) {
              pendingText.text = merged;
              return;
            }
            pendingText.text = `${merged.slice(0, MAX_EVENT_TEXT)}…`;
            flushText();
            pendingText = { type: ev.type, at: ev.at, text: "" };
            return;
          }
          flushText();
          pendingText = { type: ev.type, at: ev.at, text: text.slice(0, MAX_EVENT_TEXT) };
          return;
        }
        flushText();
        if (events >= MAX_EVENTS_PER_TURN) return;
        events += 1;
        seq += 1;
        const row: EventRow = { seq, at: ev.at, type: ev.type };
        if (ev.type === "tool") {
          if (ev.toolId) row.toolId = ev.toolId;
          const bits = [ev.phase, ev.status, ev.kind, ev.purpose].filter(Boolean).join(" ");
          if (ev.title) row.text = redactSecrets(clipEvent(ev.title) ?? "");
          if (ev.detail) {
            row.detail = redactSecrets(
              clipEvent(bits ? `${bits} · ${ev.detail}` : ev.detail) ?? "",
            );
          } else if (bits) {
            row.detail = bits;
          }
        } else if (ev.text) {
          row.text = redactSecrets(clipEvent(ev.text) ?? "");
        }
        pushEvents([row]);
      };

      return {
        turnId,
        event(ev) {
          if (turnId === undefined || finalized) return;
          try {
            writeEvent(ev);
          } catch {
            /* history is best-effort */
          }
        },
        recordMessageRef(ref: MessageRefInput) {
          if (turnId === undefined || !db || finalized) return;
          try {
            const existed = db.hasMessageRef(ref.messageId, ref.direction, ref.userId);
            db.addMessageRef(turnId, {
              messageId: ref.messageId,
              direction: ref.direction,
              userId: ref.userId,
              body: redact(ref.body),
              quote: ref.quote === undefined ? undefined : redactJson(ref.quote),
              media: ref.media,
              createdAt: ref.createdAt,
            });
            if (ref.direction === "in" && !existed) db.bumpInboundMsgs(turnId);
          } catch {
            /* history is best-effort */
          }
        },
        finalize(patch: TurnFinalizePatch) {
          if (turnId === undefined || !db || finalized) return;
          finalized = true;
          try {
            flushText();
            const endedAt = patch.endedAt ?? Date.now();
            const sentText = redact(patch.sentText) ?? "";
            let sessionId = sessionIdAtBegin;
            if (patch.sessionId) {
              sessionId = patch.sessionId;
              const meta = labelForSession(sessionId, input.userId);
              db.upsertSession({
                sessionId,
                label: meta.label,
                userId: input.userId,
                agent: patch.agent ?? input.agent,
                title:
                  meta.title ?? (redact(input.inputText) ?? "").replace(/\s+/g, " ").slice(0, 60),
                createdAt: endedAt,
                lastUsedAt: endedAt,
              });
            }
            const finalPatch: TurnFinalize = {
              status: patch.status as TurnStatus,
              sessionId,
              sessionRef: patch.sessionRef ?? input.sessionRef,
              injected: redact(patch.injected),
              agent: patch.agent ?? input.agent,
              model: patch.model ?? input.model,
              error: patch.error
                ? redactSecrets(clipEvent(patch.error) ?? "") || undefined
                : undefined,
              sentText,
              outMedia: patch.outMedia,
              usageUsed: patch.usage?.used,
              usageSize: patch.usage?.size,
              attempts: patch.attempts,
              endedAt,
              durationMs: Math.max(0, endedAt - now),
              answerChars: sentText.length,
            };
            const searchText = segmentText(
              `${redact(input.inputText) ?? ""}\n${redact(input.injected ?? patch.injected) ?? ""}\n${sentText}`,
            );
            if (writer) {
              writer.finalize(turnId, finalPatch, searchText);
              try {
                writer.maybePrune(historyOptions());
              } catch {
                /* 清理失败不影响本轮 */
              }
            } else {
              db.finalizeTurn(turnId, finalPatch);
              db.insertSearchRow(turnId, sessionId, searchText);
            }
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
  return createHistoryPort(writer.storeOrUndefined(), writer);
}
