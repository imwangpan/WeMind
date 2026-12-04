import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { UiApiError } from "../errors.js";

export type UiTheme = "auto" | "dark" | "light";

export type UiThemeResult = {
  theme: UiTheme;
  path: string;
};

/** 主题是设备级偏好，和具体账号无关；账号目录的上一级就是 WEMIND_ROOT。 */
export function themePath(dataDir: string): string {
  return path.join(path.dirname(dataDir), "tui.json");
}

function normalize(value: unknown): UiTheme {
  if (value === "auto" || value === "dark" || value === "light") return value;
  throw new UiApiError(400, "INVALID_THEME", "theme 只能是 auto/dark/light。");
}

export function getTheme(dataDir: string): UiThemeResult {
  const file = themePath(dataDir);
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { theme?: unknown };
    return { theme: normalize(raw.theme), path: file };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { theme: "auto", path: file };
    }
    if (error instanceof UiApiError) throw error;
    // 坏文件不阻塞 TUI：按默认值返回，下一次保存会覆盖它。
    return { theme: "auto", path: file };
  }
}

export function updateTheme(dataDir: string, body: unknown): UiThemeResult {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new UiApiError(400, "INVALID_THEME", "请求体必须是 { theme }。");
  }
  const theme = normalize((body as { theme?: unknown }).theme);
  const file = themePath(dataDir);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
  writeFileSync(file, `${JSON.stringify({ version: 1, theme }, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return { theme, path: file };
}
