import { loadRegistry } from "../sessions/registry-store.js";

/** 会话标签：优先用用户起的名字，其次用登记表里的标题摘要；都没有就空着，由展示层退成短编号。 */
export function labelForSession(
  sessionId: string,
  userId: string,
): { label?: string; title?: string; agent?: string } {
  try {
    const entry = loadRegistry().entries.find(
      (e) => e.sessionId === sessionId && e.userId === userId,
    );
    if (!entry) return {};
    const out: { label?: string; title?: string; agent?: string } = {
      agent: entry.agent,
    };
    if (entry.name) out.label = entry.name;
    else if (entry.title) out.label = entry.title.slice(0, 24);
    if (entry.title) out.title = entry.title;
    return out;
  } catch {
    return {};
  }
}
