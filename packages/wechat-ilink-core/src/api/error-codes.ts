/**
 * iLink Bot API 错误码定义与分类。
 *
 * 权威来源：逆向自官方 Tencent/openclaw-weixin 的「iLink Bot API 协议参考」（corespeed-io/wechatbot `docs/protocol.md` 的 Error Codes 表，社区逆向、目前最权威的公开文档）。
 *
 * 两个字段，语义不同：
 *  - `ret`    ：发送/上传等 RPC 的返回码（sendmessage / getuploadurl 等响应体）。
 *  - `errcode`：长轮询/会话类接口的错误码（getupdates 等）。
 *
 * 已知错误码（文档 + 2026-12-05 真机实测，实测记录见
 * docs/审查与质量记录/实测-iLink服务端行为-2026-12-05.md）：
 *  | 码            | 字段     | 含义                         | 处理                                   |
 *  |---------------|----------|------------------------------|----------------------------------------|
 *  | 0             | ret      | 成功                          | —                                      |
 *  | -1            | ret      | 游标无效（getupdates）        | 清空 get_updates_buf 重新同步，别原样重试 |
 *  | -2            | ret      | 参数错误 (Parameter error)    | 换 token 才重试；等时间无用              |
 *  | -14           | errcode  | 会话鉴权失败 (session timeout)| 重新登录（本项目对该账号冷却 1 小时）   |
 *
 * ⚠️ 重要澄清（避免重蹈覆辙）：
 *  - `ret = -2` 官方定义是**参数错误**，**不是**"context_token 按时间过期"。
 *    实测里日常遇到它有三种原因：**连续发送超限**（每回合第 11 条起，errmsg 固定
 *    `prepare failed`）、**单条文本超过 16384 字节**（2026-12-09 实测，同样 `prepare failed`），
 *    或 context_token 完全是伪造/不认识的。三者返回**一字不差**，客户端分不开。
 *  - 超限**不会随时间恢复**：实测被拒后等 5 分钟仍是 -2，只有对方发来新消息（新回合）才恢复。
 *    所以 `-2` 只值得「换一个更新的 token 重试一次」，不值得原地等。
 *  - context_token 官方说明：按 `(accountId, userId)` **缓存、持久化、重用**。实测每条入站消息都会换新值，
 *    但**旧值仍可发送成功**（会话级有效，不是「只认最新」）——所以 -2 不是「token 过期」的信号。
 *  - `errcode = -14` 的 errmsg 是 `session timeout`，实测**缺/错 Authorization 头也返回它**，
 *    覆盖「没带 token」到「token 失效」，不专指会话过期。
 */

/** 发送/上传 RPC 的 `ret` 码。 */
export const ILINK_RET = {
  OK: 0,
  /** 游标无效：`getupdates` 传了服务端不认识（或已作废）的 `get_updates_buf`。原样重试永远是 -1，必须清空游标重新同步。 */
  INVALID_CURSOR: -1,
  /** 参数错误：实际见到的只有「连续发送超限」与「context_token 不认识」，两者返回相同（见文件头注释）。 */
  PARAM_ERROR: -2,
} as const;

/** 长轮询/会话类接口的 `errcode` 码。 */
export const ILINK_ERRCODE = {
  /** 会话过期，需重新登录。 */
  SESSION_EXPIRED: -14,
} as const;

export type ILinkErrorKind =
  | "ok"
  | "invalid_cursor"
  | "param_error"
  | "session_expired"
  | "unknown";

/** 把一个 ret/errcode 数值分类。 */
export function classifyILinkCode(code: number | undefined | null): ILinkErrorKind {
  if (code === undefined || code === null || code === 0) return "ok";
  if (code === ILINK_ERRCODE.SESSION_EXPIRED) return "session_expired";
  if (code === ILINK_RET.INVALID_CURSOR) return "invalid_cursor";
  if (code === ILINK_RET.PARAM_ERROR) return "param_error";
  return "unknown";
}

/** 返回可读标签 + 处理建议，用于日志与提示。 */
export function describeILinkCode(code: number | undefined | null): {
  kind: ILinkErrorKind;
  label: string;
  hint: string;
} {
  switch (classifyILinkCode(code)) {
    case "ok":
      return { kind: "ok", label: `ok(${code ?? 0})`, hint: "" };
    case "session_expired":
      return { kind: "session_expired", label: "会话过期(-14)", hint: "需重新登录" };
    case "invalid_cursor":
      return {
        kind: "invalid_cursor",
        label: "游标无效(-1)",
        hint: "清空 get_updates_buf 重新同步（原样重试只会一直 -1）",
      };
    case "param_error":
      return {
        kind: "param_error",
        label: "参数错误(-2)",
        hint: "常见于连续发送超限（每回合约 10 条，等时间不恢复）或 context_token 不认识；只有换新 token 才值得重试",
      };
    default:
      return { kind: "unknown", label: `未知错误码(${code})`, hint: "对照 iLink 协议文档排查" };
  }
}

/** iLink 接口返回非 0 ret/errcode 时抛出的结构化错误，携带原始码与分类，便于上层按类型处理。 */
export class ILinkError extends Error {
  readonly code: number;
  readonly kind: ILinkErrorKind;
  constructor(op: string, code: number, errmsg?: string) {
    const { kind, label, hint } = describeILinkCode(code);
    super(`${op} 调用失败：${label}${hint ? ` — ${hint}` : ""}${errmsg ? `（${errmsg}）` : ""}`);
    this.name = "ILinkError";
    this.code = code;
    this.kind = kind;
  }
}
