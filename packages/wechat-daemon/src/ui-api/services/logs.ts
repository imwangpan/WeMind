import { readLogTail } from "../../cli/subcommands/cli-log.js";
import { UiApiError } from "../errors.js";
import type { UiLogView } from "../types.js";

/** 读日志尾部；`lines` 与 CLI 的 `--lines` 上限一致（1..2000）。 */
export function tailLogs(
  dataDir: string,
  opts: { lines?: number; errorsOnly?: boolean } = {},
): UiLogView {
  const lines = opts.lines ?? 200;
  if (!Number.isInteger(lines) || lines < 1 || lines > 2000) {
    throw new UiApiError(400, "INVALID_LINES", "tail 必须是 1..2000 的整数。");
  }
  return readLogTail(dataDir, { lines, errorsOnly: opts.errorsOnly === true });
}
