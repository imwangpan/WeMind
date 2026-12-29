/** 本地 UI API 的 DTO。TUI/Web 只依赖这些字段，不直接碰 daemon 内部类型。 */
import type { StoredTaskStatus, TaskOrigin } from "../tasks/task-store.js";

export const UI_API_VERSION = 1;

export type UiTaskRow = {
  id: number;
  agent: string;
  status: StoredTaskStatus;
  statusLabel: string;
  turns: number;
  startedAt: number;
  durationMs: number;
  /** 最近一条输出的一行摘要；没有就是空串。 */
  summary: string;
  cwd?: string;
  origin?: TaskOrigin;
};

export type UiTaskDetail = UiTaskRow & {
  key: string;
  lastOutput?: string;
};

export type UiOverview = {
  version: string;
  generatedAt: string;
  dataDir: string;
  account: { key: string; owner: string };
  daemon: { pid: number; uptimeMs: number; startedAt: string };
  brain: { agent: string | null; source: string | null; model: string | null };
  tasks: {
    total: number;
    pending: number;
    running: number;
    waiting: number;
    interrupted: number;
    on_computer: number;
  };
};

export type UiLogView = {
  path: string;
  total: number;
  hits: number;
  shown: string[];
  rotated: string[];
};

export type UiConfigSummary = {
  dataDir: string;
  homeMode: "direct" | "managed";
  agents: string[];
  brain: {
    agent: string | null;
    model: string | null;
    workerAgent: string | null;
    workerModel: string | null;
  };
  wechat: {
    replyStyle: "concise" | null;
    delegation: "auto" | "off";
  };
  controlMcp: {
    running: boolean;
    port: number | null;
  };
  files: {
    brain: string;
    wechat: string;
    homeMode: string;
  };
};

export type UiAction = { message: string };

export type UiRuntime = {
  version: 1;
  pid: number;
  port: number;
  token: string;
  startedAt: string;
};

export type UiConfigPatch = {
  agent?: string;
  model?: string | null;
  workerAgent?: string | null;
  replyStyle?: "concise" | null;
  delegation?: "auto" | "off";
  homeMode?: "direct" | "managed";
};

export type UiConfigUpdate = {
  config: UiConfigSummary;
  restartRequired: boolean;
};
