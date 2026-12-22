/** 记忆系统的公共类型。字段与设计文档 §3 一致；不包含 user_id。 */

export const MEMORY_KINDS = [
  "preference",
  "rule",
  "fact",
  "profile",
  "reference",
  "procedure",
  "episode",
] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const MEMORY_STATUSES = ["candidate", "active", "superseded", "archived"] as const;
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export const MEMORY_ORIGINS = ["user", "agent", "inferred"] as const;
export type MemoryOrigin = (typeof MEMORY_ORIGINS)[number];

export const MEMORY_OPS = [
  "create",
  "update",
  "supersede",
  "archive",
  "merge",
  "promote",
  "forget",
  "rollback",
] as const;
export type MemoryOpName = (typeof MEMORY_OPS)[number];

export type EvidenceInput = {
  session_id?: string | null;
  turn_id?: number | null;
  quote: string;
  source_at?: number | null;
  verified?: boolean | number;
};

export type EvidenceRecord = {
  id?: number;
  session_id?: string | null;
  turn_id?: number | null;
  quote: string;
  source_at?: number | null;
  verified: number;
  created_at?: number;
};

export type MemoryRecord = {
  id: string;
  text: string;
  kind: MemoryKind;
  scope: string;
  status: MemoryStatus;
  origin: MemoryOrigin;
  why: string;
  superseded_by?: string | null;
  version: number;
  created_at: number;
  updated_at: number;
  evidence: EvidenceRecord[];
};

export type MemorySnapshot = {
  text: string;
  kind: MemoryKind;
  scope: string;
  status: MemoryStatus;
  origin: MemoryOrigin;
  why: string;
  superseded_by?: string | null;
  evidence: Array<{
    session_id?: string | null;
    turn_id?: number | null;
    quote: string;
    source_at?: number | null;
    verified?: number;
  }>;
};

export type MemoryVersionRecord = {
  memory_id: string;
  version: number;
  op: MemoryOpName;
  before_json?: string | null;
  after_json: string;
  actor: string;
  job_id?: string | null;
  job_seq?: number | null;
  reason?: string | null;
  created_at: number;
};

export type MemoryJobRecord = {
  id: string;
  type: "daily" | "weekly";
  status: "running" | "done" | "failed" | "skipped" | "rolled_back";
  started_at: number;
  finished_at?: number | null;
  turn_count: number;
  agent?: string | null;
  model?: string | null;
  counts_json?: string | null;
  error?: string | null;
};

export type MemoryActor = {
  actor: string;
  jobId?: string;
  jobSeq?: number;
  reason?: string;
};

export type MemoryCreateInput = {
  text: string;
  kind: MemoryKind;
  scope: string;
  status: MemoryStatus;
  origin: MemoryOrigin;
  why: string;
  evidence: EvidenceInput[];
  superseded_by?: string | null;
};

export type MemoryUpdateInput = {
  text?: string;
  kind?: MemoryKind;
  scope?: string;
  status?: MemoryStatus;
  origin?: MemoryOrigin;
  why?: string;
  superseded_by?: string | null;
  evidence?: EvidenceInput[];
};

export type MemoryScopeFilter =
  | { kind: "all" }
  | { kind: "one"; scope: string }
  | { kind: "set"; scopes: string[] };
