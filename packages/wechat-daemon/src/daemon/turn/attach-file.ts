import path from "node:path";

import { classifyMediaByName, readBodyWithLimit, type MediaKind } from "@wemind/wechat-ilink-core";

import type { AttachFileResult, ControlSource } from "../../control-mcp/shared/protocol.js";
import { findRecipientTask } from "../../tasks/task-manager.js";
import {
  DEFAULT_MAX_BYTES,
  isSensitiveFileError,
  localFilePath,
  resolveAttachment,
} from "../messaging/attachments.js";
import {
  IMAGE_MAX_BYTES,
  MEDIA_USER_AGENT,
  REMOTE_IMAGE_MAX_BYTES,
  resolveImageBytes,
} from "../messaging/image-reply.js";
import { assertPublicHttpUrl } from "../messaging/image-url.js";
import type { SensitiveAllowStore } from "../messaging/sensitive-allow.js";
import type { StagedAttachment, StageAttachmentResult, TurnHandle } from "./contracts.js";

export type AttachFileContext = {
  source: ControlSource;
  owner: string;
  /** ACP worker 会话条目里的任务号（x-wemind-task-id）。 */
  headerTaskId?: number;
  /** 兼容字段；当前与 headerTaskId 等价。 */
  fromTaskId?: number;
};

export type AttachFileDeps = {
  activeTurns: { get(key: string): TurnHandle | undefined };
  findTask?: (owner: string, id: number) => { id: number; userId: string } | null;
  sensitiveAllow?: Pick<SensitiveAllowStore, "active" | "rememberPending">;
};

type ResolveResult =
  | { ok: true; item: StagedAttachment }
  | {
      ok: false;
      error: { code: string; message: string; hint?: string };
    };

const KIND_VALUES = new Set(["auto", "image", "file", "video"]);
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 3;
const DOWNLOAD_TIMEOUT_MS = 120_000;
export const REMOTE_MEDIA_MAX_BYTES =
  (Number(process.env.WECHAT_OUTBOUND_URL_MAX_MB) || 200) * 1024 * 1024;
const SUCCESS_NOTE = "已接收，将随本回合最终回复发出；未真正发送前请勿假设用户已收到";

function fail(code: string, message: string, hint?: string): AttachFileResult {
  return { ok: false, error: hint ? { code, message, hint } : { code, message } };
}

function failResolve(code: string, message: string, hint?: string): ResolveResult {
  return { ok: false, error: hint ? { code, message, hint } : { code, message } };
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function classifyLocalError(e: unknown, source: string): { code: string; message: string } {
  const msg = errorMessage(e);
  const rawCode = (e as { code?: unknown } | null)?.code;
  if (rawCode === "ENOENT" || /ENOENT|no such file/i.test(msg)) {
    return { code: "FILE_NOT_FOUND", message: `文件不存在：${source}` };
  }
  if (msg.startsWith("不是文件")) return { code: "NOT_A_FILE", message: `不是普通文件：${source}` };
  if (/过大/.test(msg)) return { code: "TOO_LARGE", message: msg };
  if (/只允许|网络路径|NTFS|绝对路径|无效的 file|不是本地/.test(msg)) {
    return { code: "UNSUPPORTED_PATH", message: msg };
  }
  return { code: "UNSUPPORTED_PATH", message: `无法读取文件：${msg}` };
}

function pendingKind(requested: string, name: string): MediaKind | undefined {
  if (requested !== "auto") return requested as MediaKind;
  return classifyMediaByName(name);
}

function resolveLocal(
  owner: string,
  source: string,
  cwd: string | undefined,
  requestedKind: "auto" | "image" | "file" | "video",
  deps: AttachFileDeps,
): ResolveResult {
  if (/^file:/i.test(source)) {
    let normalized: string;
    try {
      normalized = localFilePath(source);
    } catch (e) {
      return failResolve("UNSUPPORTED_PATH", errorMessage(e));
    }
    return resolveLocalPath(owner, normalized, source, requestedKind, deps);
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(source) && !/^[a-z]:[\\/]/i.test(source)) {
    return failResolve("UNSUPPORTED_URL", `不支持的路径或 URL：${source}`);
  }
  if (/^[a-z]:/i.test(source) && !/^[a-z]:[\\/]/i.test(source)) {
    return failResolve("UNSUPPORTED_PATH", `只允许本地绝对路径：${source}`);
  }
  if (path.isAbsolute(source)) {
    return resolveLocalPath(owner, source, source, requestedKind, deps);
  }
  if (!cwd || !path.isAbsolute(cwd)) {
    return failResolve(
      "RELATIVE_PATH",
      `相对路径需要当前回合工作目录才能解析：${source}`,
      "请改传绝对路径。",
    );
  }
  return resolveLocalPath(owner, path.resolve(cwd, source), source, requestedKind, deps);
}

function resolveLocalPath(
  owner: string,
  absolutePath: string,
  original: string,
  requestedKind: "auto" | "image" | "file" | "video",
  deps: AttachFileDeps,
): ResolveResult {
  const pKind = pendingKind(requestedKind, path.basename(absolutePath)) ?? "file";
  try {
    const resolved = resolveAttachment(
      {
        src: absolutePath,
        kind: requestedKind === "auto" ? undefined : requestedKind,
      },
      // 图片先按 25MB 校验，避免超大图片先整块读进内存再判超限。
      pKind === "image" ? IMAGE_MAX_BYTES : DEFAULT_MAX_BYTES,
      // 敏感放行只对 file/video 生效；图片通道始终拒绝敏感文件。
      { allowSensitive: pKind !== "image" && (deps.sensitiveAllow?.active() ?? false) },
    );
    const kind: "image" | "file" | "video" =
      requestedKind === "auto"
        ? resolved.kind === "image"
          ? "image"
          : resolved.kind === "video"
            ? "video"
            : "file"
        : requestedKind;
    if (kind === "image" && resolved.data.length > IMAGE_MAX_BYTES) {
      return failResolve("TOO_LARGE", `图片过大 ${resolved.data.length} > ${IMAGE_MAX_BYTES}`);
    }
    return {
      ok: true,
      item: {
        sourceKey: resolved.realPath,
        kind,
        name: resolved.fileName,
        size: resolved.data.length,
        data: resolved.data,
      },
    };
  } catch (e) {
    if (isSensitiveFileError(e)) {
      if (pKind === "image") {
        return failResolve("SENSITIVE_FILE", "该图片在敏感名单中，不能通过图片通道发送");
      }
      deps.sensitiveAllow?.rememberPending?.(owner, [{ src: absolutePath, kind: pKind }]);
      return failResolve(
        "SENSITIVE_FILE",
        "该文件在敏感名单中，当前未放行",
        "已记入待补发；请告知用户回复「允许敏感文件」后自动补发，不要在本回合重复重试。",
      );
    }
    const classified = classifyLocalError(e, original);
    return failResolve(classified.code, classified.message);
  }
}

function pathKindOf(url: URL): "image" | "file" | "video" {
  let base = url.pathname;
  try {
    base = decodeURIComponent(base);
  } catch {
    /* keep raw */
  }
  const k = classifyMediaByName(path.basename(base));
  return k === "image" ? "image" : k === "video" ? "video" : "file";
}

function sanitizeFileName(name: string | undefined): string | undefined {
  if (!name) return undefined;
  let base = name.replace(/[\\/]/g, "/").split("/").pop() ?? "";
  let clean = "";
  for (const ch of base) {
    const code = ch.charCodeAt(0);
    if (code >= 0x20 && code !== 0x7f) clean += ch;
  }
  base = clean.trim();
  base = base.replace(/^["']+|["']+$/g, "");
  if (!base || base === "." || base === "..") return undefined;
  return base.slice(0, 200);
}

function fileNameFromDisposition(header: string | null): string | undefined {
  if (!header) return undefined;
  const star = header.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')?([^;]+)/i);
  if (star) {
    let v = star[1].trim().replace(/^"|"$/g, "");
    try {
      v = decodeURIComponent(v);
    } catch {
      /* keep */
    }
    const safe = sanitizeFileName(v);
    if (safe) return safe;
  }
  const quoted = header.match(/filename\s*=\s*"([^"]+)"/i);
  if (quoted) {
    const safe = sanitizeFileName(quoted[1]);
    if (safe) return safe;
  }
  const plain = header.match(/filename\s*=\s*([^;]+)/i);
  return plain ? sanitizeFileName(plain[1].trim()) : undefined;
}

function defaultRemoteName(kind: "image" | "file" | "video"): string {
  return kind === "image"
    ? "remote-file.png"
    : kind === "video"
      ? "remote-file.mp4"
      : "remote-file.bin";
}

function urlFileName(url: URL): string | undefined {
  let base = url.pathname.split("/").pop() ?? "";
  try {
    base = decodeURIComponent(base);
  } catch {
    /* keep raw */
  }
  return sanitizeFileName(base);
}

async function resolveImageUrl(url: URL): Promise<ResolveResult> {
  try {
    const data = await resolveImageBytes(url.toString(), REMOTE_IMAGE_MAX_BYTES);
    if (data.length > REMOTE_IMAGE_MAX_BYTES) {
      return failResolve("TOO_LARGE", `图片过大 ${data.length} > ${REMOTE_IMAGE_MAX_BYTES}`);
    }
    const name = urlFileName(url) ?? defaultRemoteName("image");
    return {
      ok: true,
      item: {
        sourceKey: url.toString(),
        kind: "image",
        name,
        size: data.length,
        data,
      },
    };
  } catch (e) {
    const msg = errorMessage(e);
    if (/过大/.test(msg)) return failResolve("TOO_LARGE", msg);
    if (/非图片/.test(msg)) return failResolve("UNSUPPORTED_MEDIA", msg);
    if (/只允许 http|拒绝访问|只允许本地|不是合法 URL|缺少主机/.test(msg)) {
      return failResolve("UNSUPPORTED_URL", msg);
    }
    return failResolve("DOWNLOAD_FAILED", `下载图片失败：${msg}`);
  }
}

async function resolveRemote(
  source: string,
  requestedKind: "auto" | "image" | "file" | "video",
): Promise<ResolveResult> {
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    return failResolve("UNSUPPORTED_URL", `无效的 URL：${source}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return failResolve("UNSUPPORTED_URL", `只允许 http/https URL：${source}`);
  }
  const pathKind = pathKindOf(url);
  if (requestedKind === "image" || (requestedKind === "auto" && pathKind === "image")) {
    return resolveImageUrl(url);
  }

  const explicit = requestedKind === "auto" ? undefined : requestedKind;
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  let current = url;
  let res: Response | undefined;
  for (let hop = 0; ; hop++) {
    // 通用文件/视频下载与图片通道共用同一道 SSRF 闸：初始 URL 与每一跳重定向都要校验。
    try {
      await assertPublicHttpUrl(current.toString());
    } catch (e) {
      return failResolve("UNSUPPORTED_URL", errorMessage(e));
    }
    try {
      res = await fetch(current.toString(), {
        redirect: "manual",
        signal,
        headers: { "User-Agent": MEDIA_USER_AGENT },
      });
    } catch (e) {
      return failResolve("DOWNLOAD_FAILED", `下载失败：${errorMessage(e)}`);
    }
    if (!REDIRECT_STATUS.has(res.status)) break;
    const location = res.headers.get("location");
    if (!location) break;
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    if (hop >= MAX_REDIRECTS) {
      return failResolve("DOWNLOAD_FAILED", `下载失败：重定向次数超过 ${MAX_REDIRECTS} 次`);
    }
    try {
      current = new URL(location, current);
    } catch {
      return failResolve("DOWNLOAD_FAILED", "下载失败：重定向地址无效");
    }
  }

  if (!res) return failResolve("DOWNLOAD_FAILED", "下载失败：没有响应");
  if (!res.ok) {
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    return failResolve("DOWNLOAD_FAILED", `下载失败：HTTP ${res.status}`);
  }

  const contentType = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const kind: "image" | "file" | "video" =
    explicit ??
    (contentType.startsWith("image/")
      ? "image"
      : contentType.startsWith("video/")
        ? "video"
        : pathKind);
  const maxBytes = kind === "image" ? REMOTE_IMAGE_MAX_BYTES : REMOTE_MEDIA_MAX_BYTES;
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    return failResolve("TOO_LARGE", `文件过大 ${declared} > ${maxBytes}`);
  }

  let data: Buffer;
  try {
    data = await readBodyWithLimit(res.body, maxBytes);
  } catch (e) {
    const msg = errorMessage(e);
    if (/过大/.test(msg)) return failResolve("TOO_LARGE", msg);
    return failResolve("DOWNLOAD_FAILED", `下载失败：${msg}`);
  }

  const name =
    fileNameFromDisposition(res.headers.get("content-disposition")) ??
    urlFileName(current) ??
    defaultRemoteName(kind);
  return {
    ok: true,
    item: {
      sourceKey: url.toString(),
      kind,
      name,
      size: data.length,
      data,
    },
  };
}

function parseInput(
  input: unknown,
):
  | { ok: true; source: string; kind: "auto" | "image" | "file" | "video"; fromTaskId?: number }
  | { ok: false; result: AttachFileResult } {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, result: fail("INVALID_ARGUMENT", "参数必须是对象") };
  }
  const obj = input as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== "source" && key !== "kind" && key !== "from_task_id") {
      return { ok: false, result: fail("INVALID_ARGUMENT", `不支持的参数：${key}`) };
    }
  }
  if (typeof obj.source !== "string" || !obj.source.trim()) {
    return { ok: false, result: fail("INVALID_ARGUMENT", "source 必须是非空字符串") };
  }
  const kind = obj.kind === undefined ? "auto" : obj.kind;
  if (typeof kind !== "string" || !KIND_VALUES.has(kind)) {
    return { ok: false, result: fail("INVALID_ARGUMENT", "kind 只能是 auto/image/file/video") };
  }
  let fromTaskId: number | undefined;
  if (obj.from_task_id !== undefined) {
    if (
      typeof obj.from_task_id !== "number" ||
      !Number.isInteger(obj.from_task_id) ||
      obj.from_task_id < 1
    ) {
      return { ok: false, result: fail("INVALID_ARGUMENT", "from_task_id 必须是正整数") };
    }
    fromTaskId = obj.from_task_id;
  }
  return {
    ok: true,
    source: obj.source.trim(),
    kind: kind as "auto" | "image" | "file" | "video",
    fromTaskId,
  };
}

function resolveTargetTurn(
  ctx: AttachFileContext,
  fromTaskId: number | undefined,
  deps: AttachFileDeps,
):
  | { ok: true; owner: string; key: string; handle: TurnHandle }
  | { ok: false; result: AttachFileResult } {
  const owner = ctx.owner;
  const headerTaskId = ctx.headerTaskId ?? ctx.fromTaskId;
  if (ctx.source === "external") {
    return {
      ok: false,
      result: fail("EXTERNAL_SESSION_UNSUPPORTED", "外部 MCP 会话没有可绑定的微信回合"),
    };
  }
  let key: string;
  if (ctx.source === "brain") {
    if (fromTaskId !== undefined) {
      return {
        ok: false,
        result: fail("INVALID_ARGUMENT", "brain 会话不能传 from_task_id"),
      };
    }
    key = `brain:${owner}`;
  } else if (ctx.source === "worker") {
    if (headerTaskId !== undefined && fromTaskId !== undefined && headerTaskId !== fromTaskId) {
      return {
        ok: false,
        result: fail(
          "INVALID_ARGUMENT",
          `from_task_id（#${fromTaskId}）与当前 worker 会话任务（#${headerTaskId}）不一致`,
        ),
      };
    }
    const taskId = headerTaskId ?? fromTaskId;
    if (taskId === undefined) {
      return {
        ok: false,
        result: fail(
          "WORKER_IDENTITY_REQUIRED",
          "worker 会话缺少任务编号；请传 from_task_id（任务提示首行「你的任务编号是 #N」）",
        ),
      };
    }
    const findTask = deps.findTask ?? findRecipientTask;
    const task = findTask(owner, taskId);
    if (!task || task.userId !== owner) {
      return {
        ok: false,
        result: fail("TASK_NOT_FOUND", `没有 #${taskId} 号发送任务，或它不属于当前账号`),
      };
    }
    key = `task:${taskId}`;
  } else {
    return {
      ok: false,
      result: fail("EXTERNAL_SESSION_UNSUPPORTED", "外部 MCP 会话没有可绑定的微信回合"),
    };
  }
  const handle = deps.activeTurns.get(key);
  if (!handle || !handle.stageAttachment) {
    return {
      ok: false,
      result: fail("NO_ACTIVE_TURN", "当前没有正在运行的对应微信回合，附件没有接收"),
    };
  }
  return { ok: true, owner, key, handle };
}

/**
 * `wemind_attach_file` 的实现：校验、绑定当前活跃回合并暂存附件。
 * 不立即发送；由回合 finalize 统一发出。
 */
export async function onAttachFile(
  ctx: AttachFileContext,
  input: unknown,
  deps: AttachFileDeps,
): Promise<AttachFileResult> {
  const parsed = parseInput(input);
  if (!parsed.ok) return parsed.result;

  const target = resolveTargetTurn(ctx, parsed.fromTaskId, deps);
  if (!target.ok) return target.result;

  const { source, kind } = parsed;
  let resolved: ResolveResult;
  if (/^https?:\/\//i.test(source)) {
    resolved = await resolveRemote(source, kind);
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source) && !/^file:/i.test(source)) {
    resolved = failResolve("UNSUPPORTED_URL", `只允许 http/https URL：${source}`);
  } else {
    resolved = resolveLocal(target.owner, source, target.handle.cwd, kind, deps);
  }
  if (!resolved.ok) {
    return fail(resolved.error.code, resolved.error.message, resolved.error.hint);
  }

  const stage: StageAttachmentResult = target.handle.stageAttachment!(resolved.item);
  if (!stage.ok) {
    return fail(stage.code, stage.message, stage.hint);
  }
  return {
    ok: true,
    staged: true,
    kind: stage.kind,
    name: stage.name,
    size: stage.size,
    alreadyStaged: stage.alreadyStaged,
    note: SUCCESS_NOTE,
  };
}

export type { AttachFileResult };
