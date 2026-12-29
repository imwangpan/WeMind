import { readBrainState } from "../../agents/brain-state.js";
import { loadBrainConfig } from "../../agents/brain-config.js";
import { listTasks } from "../../tasks/task-manager.js";
import type { UiOverview } from "../types.js";

export function getOverview(input: {
  dataDir: string;
  accountKey: string;
  owner: string;
  version: string;
}): UiOverview {
  const tasks = listTasks(input.owner);
  const count = (status: string) => tasks.filter((t) => t.status === status).length;
  const runtime = readBrainState(input.dataDir);
  const cfg = loadBrainConfig(input.dataDir);
  const startedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();
  return {
    version: input.version,
    generatedAt: new Date().toISOString(),
    dataDir: input.dataDir,
    account: { key: input.accountKey, owner: input.owner },
    daemon: {
      pid: process.pid,
      uptimeMs: Math.round(process.uptime() * 1000),
      startedAt,
    },
    brain: {
      agent: runtime?.agent ?? cfg?.agent ?? null,
      source: runtime?.source ?? null,
      model: cfg?.model ?? null,
    },
    tasks: {
      total: tasks.length,
      pending: count("pending"),
      running: count("running"),
      waiting: count("waiting"),
      interrupted: count("interrupted"),
      on_computer: count("on_computer"),
    },
  };
}
