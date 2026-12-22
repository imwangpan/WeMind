/**
 * 后台 Agent 输出的 ops.json 解析、确定性校验与事务内应用。
 * 原则：模型只提建议；作用域、证据子串、状态转换、重复和长度全部由这里的代码判断。
 */

import {
  MEMORY_KINDS,
  MEMORY_ORIGINS,
  MEMORY_STATUSES,
  type EvidenceInput,
  type MemoryCreateInput,
  type MemoryKind,
  type MemoryOrigin,
  type MemoryRecord,
  type MemoryStatus,
  type MemoryUpdateInput,
} from "./types.js";
import { normalizeMemoryText } from "./store.js";
import type { MemoryStore } from "./store.js";
import { GLOBAL_SCOPE, normalizeScope } from "./scope.js";

export type TurnContext = {
  turnId: number;
  sessionId: string;
  agent: string;
  inputText: string;
  sentText: string;
  eventsText: string;
  startedAt: number;
  projectScope?: string;
};

export type OpsContext = {
  mode: "daily" | "weekly";
  jobId: string;
  actor: string;
  /** daily：本批回合；weekly：空 map（证据从已有记忆取）。 */
  turns: Map<number, TurnContext>;
  /** daily：global + 本批项目；weekly：当前唯一作用域。 */
  allowedScopes: Set<string>;
  allowedOps: Set<string>;
  /** weekly 当前作用域内已有记录（用于证据回查）。 */
  existing?: MemoryRecord[];
};

export class OpsValidationError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`记忆操作校验失败：\n- ${issues.join("\n- ")}`);
    this.name = "OpsValidationError";
    this.issues = issues;
  }
}

export type PreparedOp =
  | { op: "create"; input: MemoryCreateInput; why: string }
  | { op: "update"; id: string; patch: MemoryUpdateInput; why: string }
  | { op: "supersede"; oldId: string; input: MemoryCreateInput; why: string }
  | {
      op: "merge";
      keeperId: string;
      others: string[];
      patch: MemoryUpdateInput;
      why: string;
    }
  | { op: "archive" | "forget"; id: string; why: string }
  | { op: "promote"; id: string; why: string };

export type OpsCounts = {
  create: number;
  update: number;
  supersede: number;
  merge: number;
  archive: number;
  forget: number;
  promote: number;
  duplicate: number;
};

export function emptyCounts(): OpsCounts {
  return {
    create: 0,
    update: 0,
    supersede: 0,
    merge: 0,
    archive: 0,
    forget: 0,
    promote: 0,
    duplicate: 0,
  };
}

function normQuote(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 从 Agent 回复里提取 JSON（允许 Markdown 代码围栏；只取第一个完整对象）。 */
export function parseAgentJson(reply: string): Record<string, unknown> {
  let text = reply.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced) text = fenced[1].trim();
  try {
    const v: unknown = JSON.parse(text);
    if (isPlainObject(v)) return v;
  } catch {
    /* 尝试提取第一个平衡的大括号对象 */
  }
  const start = text.indexOf("{");
  if (start >= 0) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          try {
            const v: unknown = JSON.parse(text.slice(start, i + 1));
            if (isPlainObject(v)) return v;
          } catch {
            /* fallthrough */
          }
          break;
        }
      }
    }
  }
  throw new OpsValidationError(["回复里没有合法 JSON 对象"]);
}

function strField(rec: Record<string, unknown>, key: string): string {
  const v = rec[key];
  return typeof v === "string" ? v.trim() : "";
}

function checkLen(
  issues: string[],
  label: string,
  value: string,
  min: number,
  max: number,
): boolean {
  if (value.length < min) {
    issues.push(`${label} 太短（需 ${min}–${max} 字，实际 ${value.length}）`);
    return false;
  }
  if (value.length > max) {
    issues.push(`${label} 太长（需 ${min}–${max} 字，实际 ${value.length}）`);
    return false;
  }
  return true;
}

function checkTextWhy(
  issues: string[],
  text: string | undefined,
  why: string | undefined,
  requireText: boolean,
): void {
  if (text !== undefined || requireText) {
    if (!text) issues.push("缺少 text");
    else checkLen(issues, "text", text, 4, 500);
  }
  if (!why) issues.push("缺少 why");
  else checkLen(issues, "why", why, 1, 300);
}

function parseKind(raw: unknown, issues: string[], label = "kind"): MemoryKind {
  if (typeof raw !== "string" || !(MEMORY_KINDS as readonly string[]).includes(raw)) {
    issues.push(`${label} 不在白名单：${String(raw)}`);
    return "fact";
  }
  return raw as MemoryKind;
}

function parseOrigin(raw: unknown, issues: string[]): MemoryOrigin {
  if (raw === undefined || raw === null || raw === "") return "inferred";
  if (typeof raw !== "string" || !(MEMORY_ORIGINS as readonly string[]).includes(raw)) {
    issues.push(`origin 不在白名单：${String(raw)}`);
    return "inferred";
  }
  return raw as MemoryOrigin;
}

function parseStatus(raw: unknown, issues: string[]): MemoryStatus | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" || !(MEMORY_STATUSES as readonly string[]).includes(raw)) {
    issues.push(`status 不在白名单：${String(raw)}`);
    return undefined;
  }
  return raw as MemoryStatus;
}

function existingEvidence(rec: MemoryRecord): EvidenceInput[] {
  return rec.evidence.map((e) => ({
    session_id: e.session_id ?? null,
    turn_id: e.turn_id ?? null,
    quote: e.quote,
    source_at: e.source_at ?? null,
    verified: e.verified ? 1 : 0,
  }));
}

function validateDailyEvidence(
  raw: unknown,
  ctx: OpsContext,
  label: string,
  issues: string[],
  requireInputForUser: boolean,
): { evidence: EvidenceInput[]; hasInputQuote: boolean } {
  if (!Array.isArray(raw) || raw.length === 0) {
    issues.push(`${label} 缺少 evidence（至少一条）`);
    return { evidence: [], hasInputQuote: false };
  }
  const out: EvidenceInput[] = [];
  let hasInputQuote = false;
  for (let i = 0; i < raw.length; i++) {
    const e = raw[i];
    const at = `${label}.evidence[${i}]`;
    if (!isPlainObject(e)) {
      issues.push(`${at} 不是对象`);
      continue;
    }
    const rawTurnId = e.turn_id;
    const turnId =
      typeof rawTurnId === "number"
        ? rawTurnId
        : typeof rawTurnId === "string" && /^\d+$/.test(rawTurnId.trim())
          ? Number(rawTurnId.trim())
          : Number.NaN;
    const quote = strField(e, "quote");
    if (!Number.isInteger(turnId) || turnId <= 0) {
      issues.push(`${at}.turn_id 不合法`);
      continue;
    }
    if (!quote) {
      issues.push(`${at}.quote 不能为空`);
      continue;
    }
    if (quote.length > 2000) {
      issues.push(`${at}.quote 过长`);
      continue;
    }
    const turn = ctx.turns.get(turnId);
    if (!turn) {
      issues.push(`${at} 引用的 turn_id=${turnId} 不在本批范围内`);
      continue;
    }
    // turn_id 在本账号聊天库中唯一；session_id 由 turn 记录推导，不信任模型重复填写。
    const q = normQuote(quote);
    const inInput = normQuote(turn.inputText).includes(q);
    const inSent = normQuote(turn.sentText).includes(q);
    const inEvents = normQuote(turn.eventsText).includes(q);
    if (!inInput && !inSent && !inEvents) {
      issues.push(`${at}.quote 不是 turn_id=${turnId} 原文的子串`);
      continue;
    }
    if (requireInputForUser && inInput) hasInputQuote = true;
    out.push({
      session_id: turn.sessionId,
      turn_id: turnId,
      quote,
      source_at: turn.startedAt,
      verified: 1,
    });
  }
  return { evidence: out, hasInputQuote };
}

function validateWeeklyEvidence(
  raw: unknown,
  ctx: OpsContext,
  source: MemoryRecord[],
  label: string,
  issues: string[],
): EvidenceInput[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    issues.push(`${label}.evidence 不是数组`);
    return [];
  }
  const pool: EvidenceInput[] = source.flatMap(existingEvidence);
  const out: EvidenceInput[] = [];
  for (let i = 0; i < raw.length; i++) {
    const e = raw[i];
    const at = `${label}.evidence[${i}]`;
    if (!isPlainObject(e)) {
      issues.push(`${at} 不是对象`);
      continue;
    }
    const quote = strField(e, "quote");
    if (!quote) {
      issues.push(`${at}.quote 不能为空`);
      continue;
    }
    const q = normQuote(quote);
    const hit = pool.find((x) => normQuote(x.quote).includes(q) || q.includes(normQuote(x.quote)));
    if (!hit) {
      issues.push(`${at}.quote 与当前作用域已有记忆的证据对不上`);
      continue;
    }
    out.push({ ...hit, quote: hit.quote, verified: 1 });
  }
  return out;
}

function weeklyEffectiveEvidence(
  ctx: OpsContext,
  source: MemoryRecord[],
  raw: unknown,
  label: string,
  issues: string[],
  required: boolean,
): EvidenceInput[] {
  if (raw === undefined && !required) return source.flatMap(existingEvidence);
  const supplied = validateWeeklyEvidence(raw, ctx, source, label, issues);
  if (required && supplied.length === 0) issues.push(`${label} 缺少有效 evidence`);
  const merged = [...source.flatMap(existingEvidence), ...supplied];
  const seen = new Set<string>();
  return merged.filter((e) => {
    const k = `${e.session_id ?? ""}|${e.turn_id ?? ""}|${e.quote}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function dailyScope(raw: unknown, issues: string[], label = "scope"): string | undefined {
  const scope = normalizeScope(raw ?? GLOBAL_SCOPE);
  if (!scope) {
    issues.push(`${label} 不合法：${String(raw)}`);
    return undefined;
  }
  return scope;
}

function checkScopeAllowed(
  scope: string,
  ctx: OpsContext,
  issues: string[],
  label = "scope",
): void {
  if (!ctx.allowedScopes.has(scope)) {
    issues.push(
      `${label}=${scope} 超出本次任务可写作用域（允许：${[...ctx.allowedScopes].join(", ")}）`,
    );
  }
}

function prepareCreate(
  rec: Record<string, unknown>,
  ctx: OpsContext,
  issues: string[],
  idx: number,
): PreparedOp | undefined {
  const label = `ops[${idx}]`;
  const text = strField(rec, "text");
  const why = strField(rec, "why");
  const scopeRaw =
    ctx.mode === "daily"
      ? dailyScope(rec.scope, issues, `${label}.scope`)
      : (normalizeScope(rec.scope) ?? undefined);
  if (ctx.mode === "weekly" && !scopeRaw)
    issues.push(`${label}.scope 不合法：${String(rec.scope)}`);
  if (scopeRaw) checkScopeAllowed(scopeRaw, ctx, issues, `${label}.scope`);
  checkTextWhy(issues, text, why, true);
  const kind = parseKind(rec.kind, issues, `${label}.kind`);
  const origin = parseOrigin(rec.origin, issues);
  const requestedStatus = parseStatus(rec.status, issues);
  if (!scopeRaw || issues.length) return undefined;

  if (ctx.mode === "daily") {
    const ev = validateDailyEvidence(rec.evidence, ctx, label, issues, true);
    if (issues.length) return undefined;
    if (origin === "user" && !ev.hasInputQuote) {
      issues.push(`${label}.origin=user 的 quote 必须来自用户输入 input_text`);
      return undefined;
    }
    const status: MemoryStatus =
      origin === "user" && requestedStatus === "active" && ev.hasInputQuote
        ? "active"
        : "candidate";
    return {
      op: "create",
      why,
      input: {
        text,
        kind,
        scope: scopeRaw,
        status,
        origin,
        why,
        evidence: ev.evidence,
      },
    };
  }
  const evidence = weeklyEffectiveEvidence(ctx, [], rec.evidence, label, issues, false);
  const status: MemoryStatus =
    requestedStatus && (requestedStatus === "active" || requestedStatus === "candidate")
      ? requestedStatus
      : "candidate";
  return {
    op: "create",
    why,
    input: { text, kind, scope: scopeRaw, status, origin, why, evidence },
  };
}

function requireExisting(
  store: MemoryStore,
  rawId: unknown,
  ctx: OpsContext,
  issues: string[],
  label: string,
  opts: { allowedStatuses?: MemoryStatus[]; sameScope?: string } = {},
): MemoryRecord | undefined {
  const id = typeof rawId === "string" ? rawId.trim() : "";
  if (!id) {
    issues.push(`${label}.id 不能为空`);
    return undefined;
  }
  const rec = store.getMemory(id);
  if (!rec) {
    issues.push(`${label}.id 不存在：${id}`);
    return undefined;
  }
  if (opts.sameScope && rec.scope !== opts.sameScope) {
    issues.push(`${label}.id 的作用域 ${rec.scope} 与本次 ${opts.sameScope} 不一致`);
    return undefined;
  }
  const allowed = opts.allowedStatuses ?? ["active", "candidate"];
  if (!allowed.includes(rec.status)) {
    issues.push(
      `${label}.id ${id} 当前状态为 ${rec.status}，不能执行此操作（需 ${allowed.join("/")}）`,
    );
    return undefined;
  }
  if (!ctx.allowedScopes.has(rec.scope)) {
    issues.push(`${label}.id ${id} 不在本次作用域 ${[...ctx.allowedScopes].join(",")}`);
    return undefined;
  }
  return rec;
}

function prepareUpdate(
  rec: Record<string, unknown>,
  ctx: OpsContext,
  store: MemoryStore,
  issues: string[],
  idx: number,
): PreparedOp | undefined {
  const label = `ops[${idx}]`;
  const existing = requireExisting(store, rec.id, ctx, issues, label);
  const why = strField(rec, "why");
  if (!why) issues.push(`${label} 缺少 why`);
  else checkLen(issues, `${label}.why`, why, 1, 300);
  if (!existing) return undefined;
  const text = rec.text === undefined ? undefined : strField(rec, "text");
  if (rec.text !== undefined) checkLen(issues, `${label}.text`, text ?? "", 4, 500);
  const kind = rec.kind === undefined ? undefined : parseKind(rec.kind, issues, `${label}.kind`);
  if (rec.scope !== undefined) {
    const scope = normalizeScope(rec.scope);
    if (!scope || scope !== existing.scope)
      issues.push(`${label}.scope 不能修改（update 不允许移动作用域，请新建或替代）`);
  }
  const origin = rec.origin === undefined ? undefined : parseOrigin(rec.origin, issues);
  const requestedStatus = parseStatus(rec.status, issues);
  if (requestedStatus && !["active", "candidate"].includes(requestedStatus)) {
    issues.push(`${label}.status 只能 active 或 candidate`);
  }
  let evidence: EvidenceInput[] | undefined;
  let hasInputQuote = false;
  if (ctx.mode === "daily") {
    if (rec.evidence !== undefined) {
      const ev = validateDailyEvidence(rec.evidence, ctx, label, issues, true);
      hasInputQuote = ev.hasInputQuote;
      evidence = [...existingEvidence(existing), ...ev.evidence];
    }
    const effectiveOriginForCheck = origin ?? existing.origin;
    if (
      effectiveOriginForCheck === "user" &&
      (origin === "user" || evidence !== undefined) &&
      !hasInputQuote
    ) {
      issues.push(`${label}.origin=user 的 quote 必须来自用户输入 input_text`);
      return undefined;
    }
  } else if (rec.evidence !== undefined) {
    evidence = weeklyEffectiveEvidence(ctx, [existing], rec.evidence, label, issues, false);
  }
  if (
    !text &&
    kind === undefined &&
    origin === undefined &&
    requestedStatus === undefined &&
    evidence === undefined
  ) {
    issues.push(`${label} 没有任何要更新的字段`);
  }
  if (issues.length) return undefined;
  const effectiveOrigin = origin ?? existing.origin;
  let status: MemoryStatus | undefined = requestedStatus;
  if (ctx.mode === "daily") {
    // 自动整理不能把非用户明确确认的内容改为 active。
    if (status === "active" && !(effectiveOrigin === "user" && hasInputQuote)) status = undefined;
    if (existing.status === "active" && status === undefined) status = "active";
  }
  const patch: MemoryUpdateInput = {
    ...(text !== undefined ? { text } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(origin !== undefined ? { origin } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(evidence !== undefined ? { evidence } : {}),
    why,
  };
  return { op: "update", id: existing.id, patch, why };
}

function prepareSupersede(
  rec: Record<string, unknown>,
  ctx: OpsContext,
  store: MemoryStore,
  issues: string[],
  idx: number,
): PreparedOp | undefined {
  const label = `ops[${idx}]`;
  const old = requireExisting(store, rec.id, ctx, issues, label);
  const text = strField(rec, "text");
  const why = strField(rec, "why");
  checkTextWhy(issues, text, why, true);
  const kind =
    rec.kind === undefined ? (old?.kind ?? "fact") : parseKind(rec.kind, issues, `${label}.kind`);
  const origin =
    rec.origin === undefined ? (old?.origin ?? "inferred") : parseOrigin(rec.origin, issues);
  const requestedStatus = parseStatus(rec.status, issues);
  if (rec.scope !== undefined) {
    const scope = normalizeScope(rec.scope);
    if (!scope) issues.push(`${label}.scope 不合法`);
    else if (old && scope !== old.scope)
      issues.push(`${label}.scope 必须与被替代记忆相同（${old.scope}）`);
  }
  if (!old) return undefined;

  if (ctx.mode === "daily") {
    const ev = validateDailyEvidence(rec.evidence, ctx, label, issues, true);
    if (issues.length) return undefined;
    if (origin === "user" && !ev.hasInputQuote) {
      issues.push(`${label}.origin=user 的 quote 必须来自用户输入 input_text`);
      return undefined;
    }
    const status: MemoryStatus =
      origin === "user" && requestedStatus === "active" && ev.hasInputQuote
        ? "active"
        : "candidate";
    return {
      op: "supersede",
      oldId: old.id,
      why,
      input: { text, kind, scope: old.scope, status, origin, why, evidence: ev.evidence },
    };
  }
  const evidence = weeklyEffectiveEvidence(ctx, [old], rec.evidence, label, issues, false);
  if (issues.length) return undefined;
  const status: MemoryStatus =
    requestedStatus && (requestedStatus === "active" || requestedStatus === "candidate")
      ? requestedStatus
      : old.status === "active"
        ? "active"
        : "candidate";
  return {
    op: "supersede",
    oldId: old.id,
    why,
    input: { text, kind, scope: old.scope, status, origin, why, evidence },
  };
}

function prepareMerge(
  rec: Record<string, unknown>,
  ctx: OpsContext,
  store: MemoryStore,
  issues: string[],
  idx: number,
): PreparedOp | undefined {
  const label = `ops[${idx}]`;
  if (ctx.mode === "daily") {
    issues.push(`${label} daily 模式不允许 merge`);
    return undefined;
  }
  const idsRaw = rec.ids;
  if (!Array.isArray(idsRaw) || idsRaw.length < 2) {
    issues.push(`${label}.ids 至少需要两个记忆 id`);
    return undefined;
  }
  const ids: string[] = [];
  for (const idRaw of idsRaw) {
    if (typeof idRaw !== "string" || !idRaw.trim()) {
      issues.push(`${label}.ids 含空 id`);
      continue;
    }
    ids.push(idRaw.trim());
  }
  if (new Set(ids).size !== ids.length) issues.push(`${label}.ids 不能重复`);
  const recs: MemoryRecord[] = [];
  for (const id of ids) {
    const r = requireExisting(store, id, ctx, issues, `${label}.ids`);
    if (r) recs.push(r);
  }
  if (recs.length >= 2) {
    const scope = recs[0].scope;
    for (const r of recs.slice(1)) {
      if (r.scope !== scope) issues.push(`${label}.ids 必须同作用域（${r.id} 是 ${r.scope}）`);
    }
  }
  const text = strField(rec, "text");
  const why = strField(rec, "why");
  checkTextWhy(issues, text, why, true);
  const kind =
    rec.kind === undefined
      ? (recs[0]?.kind ?? "fact")
      : parseKind(rec.kind, issues, `${label}.kind`);
  const origin =
    rec.origin === undefined ? (recs[0]?.origin ?? "inferred") : parseOrigin(rec.origin, issues);
  const requestedStatus = parseStatus(rec.status, issues);
  if (requestedStatus && !["active", "candidate"].includes(requestedStatus)) {
    issues.push(`${label}.status 只能 active 或 candidate`);
  }
  if (issues.length || recs.length < 2 || !recs[0]) return undefined;
  const keeper = recs[0];
  const others = recs.slice(1);
  const evidence = weeklyEffectiveEvidence(ctx, recs, rec.evidence, label, issues, false);
  if (issues.length) return undefined;
  const anyActive = recs.some((r) => r.status === "active");
  const status: MemoryStatus = requestedStatus ?? (anyActive ? "active" : "candidate");
  const patch: MemoryUpdateInput = {
    text,
    kind,
    origin,
    status,
    why,
    evidence,
  };
  return { op: "merge", keeperId: keeper.id, others: others.map((r) => r.id), patch, why };
}

export function prepareOps(store: MemoryStore, rawOps: unknown, ctx: OpsContext): PreparedOp[] {
  const issues: string[] = [];
  if (!Array.isArray(rawOps)) throw new OpsValidationError(["ops 不是数组"]);
  if (rawOps.length > 50) issues.push(`ops 数量 ${rawOps.length} 超过上限 50`);
  const prepared: PreparedOp[] = [];
  for (let i = 0; i < rawOps.length; i++) {
    const rec = rawOps[i];
    const label = `ops[${i}]`;
    if (!isPlainObject(rec)) {
      issues.push(`${label} 不是对象`);
      continue;
    }
    const op = strField(rec, "op");
    if (!ctx.allowedOps.has(op)) {
      issues.push(
        `${label}.op=${op || "(空)"} 在本次任务中不允许（允许：${[...ctx.allowedOps].join("/")}）`,
      );
      continue;
    }
    const before = issues.length;
    let p: PreparedOp | undefined;
    if (op === "create") p = prepareCreate(rec, ctx, issues, i);
    else if (op === "update") p = prepareUpdate(rec, ctx, store, issues, i);
    else if (op === "supersede") p = prepareSupersede(rec, ctx, store, issues, i);
    else if (op === "merge") p = prepareMerge(rec, ctx, store, issues, i);
    else if (op === "archive" || op === "forget") {
      const existing = requireExisting(store, rec.id, ctx, issues, label);
      const why = strField(rec, "why") || strField(rec, "reason");
      if (!why) issues.push(`${label} 缺少 why`);
      else checkLen(issues, `${label}.why`, why, 1, 300);
      if (existing && issues.length === before) p = { op, id: existing.id, why };
    } else if (op === "promote") {
      const existing = requireExisting(store, rec.id, ctx, issues, label, {
        allowedStatuses: ["candidate", "active"],
      });
      const why = strField(rec, "why") || strField(rec, "reason");
      if (!why) issues.push(`${label} 缺少 why`);
      else checkLen(issues, `${label}.why`, why, 1, 300);
      if (existing && issues.length === before) p = { op, id: existing.id, why };
    }
    if (p && issues.length === before) prepared.push(p);
  }
  if (issues.length) throw new OpsValidationError(issues);
  return prepared;
}

/** 在调用方事务内执行；每条写操作分配一个 job_seq，供按任务回滚。 */
export function applyPreparedOps(
  store: MemoryStore,
  prepared: PreparedOp[],
  ctx: OpsContext,
  counts: OpsCounts = emptyCounts(),
): OpsCounts {
  let seq = 0;
  const meta = (reason: string) => ({
    actor: ctx.actor,
    jobId: ctx.jobId,
    jobSeq: ++seq,
    reason,
  });
  const requireLive = (
    id: string,
    allowed: MemoryStatus[] = ["active", "candidate"],
  ): MemoryRecord => {
    const cur = store.getMemory(id);
    if (!cur) throw new Error(`记忆不存在：${id}`);
    if (!allowed.includes(cur.status)) {
      throw new Error(`记忆 ${id} 当前状态为 ${cur.status}，不能执行该操作`);
    }
    if (!ctx.allowedScopes.has(cur.scope)) {
      throw new Error(`记忆 ${id} 的作用域 ${cur.scope} 超出本次任务范围`);
    }
    return cur;
  };
  for (const p of prepared) {
    if (p.op === "create") {
      if (!ctx.allowedScopes.has(p.input.scope)) {
        throw new Error(`创建作用域 ${p.input.scope} 超出本次任务范围`);
      }
      const r = store.createMemory(p.input, meta(p.why));
      if (r.duplicate) counts.duplicate += 1;
      else counts.create += 1;
    } else if (p.op === "update") {
      requireLive(p.id);
      store.updateMemory(p.id, p.patch, meta(p.why));
      counts.update += 1;
    } else if (p.op === "supersede") {
      requireLive(p.oldId);
      store.supersedeMemory(p.oldId, p.input, { ...meta(p.why), jobSeq: seq });
      // supersedeMemory 内部对旧项用 jobSeq+1；把本地序号推进两格保持全局递增。
      seq += 1;
      counts.supersede += 1;
    } else if (p.op === "merge") {
      const keeper = requireLive(p.keeperId);
      for (const oldId of p.others) {
        const old = requireLive(oldId);
        if (old.scope !== keeper.scope) throw new Error("合并记忆必须同作用域");
      }
      store.updateMemory(p.keeperId, p.patch, meta(p.why));
      for (const oldId of p.others) {
        store.markSuperseded(oldId, p.keeperId, meta(p.why));
      }
      counts.merge += 1;
    } else if (p.op === "archive" || p.op === "forget") {
      requireLive(p.id);
      store.archiveMemory(p.id, meta(p.why), p.op);
      counts[p.op] += 1;
    } else if (p.op === "promote") {
      requireLive(p.id, ["candidate", "active"]);
      store.promoteMemory(p.id, meta(p.why));
      counts.promote += 1;
    }
  }
  return counts;
}

/** 周复盘的无 Agent 确定性去重：同作用域规范化文本完全相同只保留一条，其余标记 superseded。 */
export function deterministicDedupe(
  store: MemoryStore,
  scope: string,
  ctx: OpsContext,
  counts: OpsCounts = emptyCounts(),
): { counts: OpsCounts; keeperByText: Map<string, string> } {
  const recs = store.listMemories({ scope, status: ["active", "candidate"], limit: 2000 });
  const groups = new Map<string, MemoryRecord[]>();
  for (const r of recs) {
    const key = normalizeMemoryText(r.text);
    const arr = groups.get(key) ?? [];
    arr.push(r);
    groups.set(key, arr);
  }
  const keeperByText = new Map<string, string>();
  let seq = 0;
  for (const [key, arr] of groups) {
    // 优先保留 active，其次更早创建的（id 字典序稳定）。
    const sorted = [...arr].sort((a, b) => {
      if (a.status !== b.status) return a.status === "active" ? -1 : 1;
      return a.created_at - b.created_at || a.id.localeCompare(b.id);
    });
    const keeper = sorted[0];
    keeperByText.set(key, keeper.id);
    for (const other of sorted.slice(1)) {
      store.markSuperseded(other.id, keeper.id, {
        actor: ctx.actor,
        jobId: ctx.jobId,
        jobSeq: ++seq,
        reason: "周复盘确定性去重",
      });
      counts.duplicate += 1;
    }
  }
  return { counts, keeperByText };
}
